'use strict';

/* ============================================================
 * KeyPop 智慧鑰匙收納器 — 控制網頁
 * 階段 4：接上 Firebase（登入、即時狀態、送出指令、等待 ack）
 * 階段 5：最後確認位置（按下按鈕才定位一次＋Leaflet 地圖）
 * 改版：Map-first 版面（滿版地圖＋可拖曳的 Bottom Sheet；桌面為側邊面板）
 *
 * 兩種模式：
 *   正式模式（預設）：Firebase Auth 登入 → 即時讀 keypop/status、寫 keypop/command
 *   模擬模式（網址加 ?mock）：不連 Firebase，用模擬控制台測試各種情況
 *
 * 程式分層（由下往上）：
 *   MockStore／MockDevice／MockGeo：模擬模式用的假資料庫、假 ESP32、假定位
 *   FirebaseSource：正式模式的資料來源（Firebase JS SDK 模組化語法）
 *   DataSource    ：畫面「唯一」使用的資料入口 = 上面兩者之一
 *                   狀態機與畫面不知道資料來自哪裡，所以兩種模式共用同一套 UI 程式
 *   UI 層         ：智慧尋找的狀態機、地圖（MapView）、面板（Sheet）、各區塊渲染

 * ============================================================ */


/* ============================================================
 * 1. 設定常數
 * ============================================================ */
const CONFIG = Object.freeze({
  DEVICE_NAME: '我的 KeyPop',  // 頂部顯示的裝置名稱
  OFFLINE_AFTER_MS: 15000,     // 現在時間 − lastSeen > 15 秒 → 離線
  HEARTBEAT_MS: 5000,          // ESP32 每 5 秒更新 lastSeen
  ACK_TIMEOUT_MS: 5000,        // 送出指令後 5 秒內沒有 ack → 「裝置沒有回應」
  RUN_DURATION_MS: 10000,      // 聲音／燈光執行 10 秒
  END_GRACE_MS: 5000,          // 倒數結束後，再等裝置回報 done 的寬限時間
  COMMAND_MAX_AGE_MS: 15000,   // ESP32 只執行 15 秒內送出的指令（用 issuedAt 判斷）
  LOC_OK_MSG_MS: 4000,         // 「已紀錄位置」訊息顯示多久
  TICK_MS: 1000,               // 每秒更新「距今多久」與在線判斷
});

/* 模式：網址有 ?mock → 模擬模式 */
const MOCK = new URLSearchParams(location.search).has('mock');

/* Firebase 設定（不是祕密，安全靠資料庫規則與登入）
 * SDK 版本寫死，避免 CDN 更新後行為改變 */
const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/13.4.0';
const FIREBASE_CONFIG = Object.freeze({
  apiKey: 'AIzaSyAcQlm3UBbxqafuV-M7B4PNTBOc26Swua8',
  authDomain: 'keypop-3deb8.firebaseapp.com',
  databaseURL: 'https://keypop-3deb8-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'keypop-3deb8',
  storageBucket: 'keypop-3deb8.firebasestorage.app',
  messagingSenderId: '213011748877',
  appId: '1:213011748877:web:d847e63edde5b045f81d44',
});

const ACTION_LABEL = { sound: '播放聲音', light: '閃爍燈光' };
const ACTION_RUNNING_TITLE = { sound: '正在播放聲音', light: '燈光閃爍中' };
const ACTION_ICON = { sound: '#i-sound', light: '#i-light' };
const LED_LABEL = { off: '關閉', on: '常亮', blink: '閃爍中' };


/* ============================================================
 * 2. 時間工具
 * 所有時間判斷都用「伺服器時間」。正式模式讀 .info/serverTimeOffset
 * 校正手機時鐘（手機時間不準也不會誤判離線）；模擬模式偏移量固定為 0。
 * ============================================================ */
let serverTimeOffset = 0;
function serverNow() {
  return Date.now() + serverTimeOffset;
}

/** 把時間戳轉成「剛剛／3 分鐘前」 */
function formatAgo(ts) {
  const sec = Math.floor(Math.max(0, serverNow() - ts) / 1000);
  if (sec < 10) return '剛剛';
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分鐘前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小時前`;
  return `${Math.floor(hr / 24)} 天前`;
}

const clockFmt = new Intl.DateTimeFormat('zh-TW', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const dateTimeFmt = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const formatClock = (ts) => clockFmt.format(new Date(ts));
const formatDateTime = (ts) => dateTimeFmt.format(new Date(ts));


/* ============================================================
 * 3. MockStore：模擬 Firebase 的 keypop/ 節點
 *   keypop/command      { id, action, issuedAt }
 *   keypop/status       { lastSeen, keyExtended, led, buzzer, ackId, ackResult, ackAt }
 *   keypop/lastLocation { lat, lng, accuracy, timestamp }  ← 沒紀錄時「不存在」
 * ============================================================ */
const MockStore = (() => {
  let data = createInitialData();
  const listeners = new Set();

  function createInitialData() {
    const now = serverNow();
    return {
      // command 一開始不存在（還沒送過指令）
      status: {
        lastSeen: now,
        keyExtended: false,
        led: 'off',
        buzzer: false,
        network: '家中 Wi-Fi',
        ackId: 0,
        ackResult: 'done',
        ackAt: now,
      },
      // lastLocation 一開始不存在 → 畫面顯示「尚未紀錄」
    };
  }

  // 通知所有訂閱者（傳複本，避免外部直接改到內部資料）
  function emit() {
    const snapshot = structuredClone(data);
    listeners.forEach((fn) => fn(snapshot));
  }

  return {
    get: () => structuredClone(data),
    subscribe(fn) {
      listeners.add(fn);
      fn(structuredClone(data));
      return () => listeners.delete(fn);
    },
    updateStatus(patch) {
      Object.assign(data.status, patch);
      emit();
    },
    setCommand(cmd) {
      data.command = cmd;
      emit();
    },
    setLocation(loc) {
      if (loc) data.lastLocation = loc;
      else delete data.lastLocation; // 刪除節點 = 尚未紀錄
      emit();
    },
    reset() {
      data = createInitialData();
      emit();
    },
  };
})();


/* ============================================================
 * 4. MockDevice：模擬 ESP32 的行為
 * 真正的 ESP32 程式另外寫；這裡只是讓網頁有東西可以測試。
 * ============================================================ */
const MockDevice = (() => {
  // 裝置「本機」的狀態（離線時寫不進資料庫，資料庫會停在最後回報值）
  const dev = {
    online: true,
    keyExtended: false,
    led: 'off',
    buzzer: false,
    running: null,          // 目前執行中的指令 { id, action }
    lastHandledId: 0,       // 已處理過的最大指令 id
    responseMode: 'normal', // 模擬控制台選的反應方式
  };
  const t = { heartbeat: null, respond: null, run: null };

  const idleLed = () => (dev.keyExtended ? 'on' : 'off'); // 推出時燈常亮，收回時熄滅

  /** 把裝置狀態寫回 keypop/status（同時更新 lastSeen），離線時寫不進去 */
  function report(extra = {}) {
    if (!dev.online) return;
    MockStore.updateStatus({
      lastSeen: serverNow(),
      keyExtended: dev.keyExtended,
      led: dev.led,
      buzzer: dev.buzzer,
      network: '家中 Wi-Fi',
      ...extra,
    });
  }
  const ack = (id, result) => ({ ackId: id, ackResult: result, ackAt: serverNow() });

  function startHeartbeat() {
    clearInterval(t.heartbeat);
    report();
    t.heartbeat = setInterval(report, CONFIG.HEARTBEAT_MS);
  }

  /** 收到新指令（相當於 ESP32 監聽 keypop/command） */
  function handleCommand(cmd) {
    if (!dev.online || !cmd || cmd.id <= dev.lastHandledId) return;
    dev.lastHandledId = cmd.id;
    clearTimeout(t.respond);
    if (dev.responseMode === 'none') return; // 模擬：完全不回應
    const delay = dev.responseMode === 'slow' ? 3000 : 800;
    t.respond = setTimeout(() => execute(cmd), delay);
  }

  /** 執行指令並回報 ack */
  function execute(cmd) {
    if (!dev.online) return;
    // 指令過期（例如裝置斷線很久才收到）→ 不執行
    if (dev.responseMode === 'expired' || serverNow() - cmd.issuedAt > CONFIG.COMMAND_MAX_AGE_MS) {
      return report(ack(cmd.id, 'expired'));
    }
    if (dev.responseMode === 'error') {
      return report(ack(cmd.id, 'error'));
    }

    clearTimeout(t.run);

    if (cmd.action === 'stop') {
      dev.running = null;
      dev.buzzer = false;
      dev.led = idleLed();
      return report(ack(cmd.id, 'done'));
    }

    // sound / light：新指令覆蓋舊指令，執行 10 秒
    dev.running = { id: cmd.id, action: cmd.action };
    dev.buzzer = cmd.action === 'sound';
    // 裝置端保護：推出時燈保持常亮（網頁本來就不會在推出時送 light）
    dev.led = cmd.action === 'light' ? (dev.keyExtended ? 'on' : 'blink') : idleLed();
    report(ack(cmd.id, 'running'));

    t.run = setTimeout(() => {
      dev.running = null;
      dev.buzzer = false;
      dev.led = idleLed();
      report(ack(cmd.id, 'done'));
    }, CONFIG.RUN_DURATION_MS);
  }

  /* ---- 給模擬控制台用的操作 ---- */
  function setOnline(on) {
    dev.online = on;
    if (on) {
      startHeartbeat();
      // 重新上線時檢查有沒有錯過的指令（通常已過期 → 回報 expired）
      handleCommand(MockStore.get().command);
    } else {
      // 模擬斷電：實體輸出停止，但資料庫保留最後一次回報的值
      clearInterval(t.heartbeat);
      clearTimeout(t.respond);
      clearTimeout(t.run);
      dev.running = null;
      dev.buzzer = false;
      dev.led = idleLed();
    }
  }

  function setKeyExtended(extended) {
    dev.keyExtended = extended;
    if (extended) dev.led = 'on';                                         // 推出：常亮
    else if (dev.running && dev.running.action === 'light') dev.led = 'blink'; // 收回：繼續閃
    else dev.led = 'off';
    report();
  }

  function setResponseMode(mode) {
    dev.responseMode = mode;
  }

  /** 跳過 15 秒等待：把 lastSeen 往前推，讓畫面立刻判定離線 */
  function skipOfflineWait() {
    if (dev.online) return;
    MockStore.updateStatus({ lastSeen: serverNow() - CONFIG.OFFLINE_AFTER_MS - 1000 });
  }

  function reset() {
    clearInterval(t.heartbeat);
    clearTimeout(t.respond);
    clearTimeout(t.run);
    Object.assign(dev, {
      online: true, keyExtended: false, led: 'off', buzzer: false,
      running: null, lastHandledId: 0, responseMode: 'normal',
    });
    MockStore.reset();
    startHeartbeat();
  }

  function init() {
    // 監聽 command 節點的變化（跟 ESP32 監聽 Firebase 一樣）
    MockStore.subscribe((data) => handleCommand(data.command));
    startHeartbeat();
  }

  return { init, setOnline, setKeyExtended, setResponseMode, skipOfflineWait, reset };
})();


/* ============================================================
 * 5. MockGeo：模擬手機定位
 * 錯誤碼與瀏覽器 GeolocationPositionError 相同：
 *   1 = PERMISSION_DENIED、2 = POSITION_UNAVAILABLE、3 = TIMEOUT
 * 正式模式改用下方的 RealGeo（navigator.geolocation）
 * ============================================================ */
const MockGeo = {
  mode: 'success',
  getCurrentPosition() {
    return new Promise((resolve, reject) => {
      const wait = this.mode === 'timeout' ? 3000 : 1200;
      setTimeout(() => {
        switch (this.mode) {
          case 'denied':      return reject({ code: 1 });
          case 'unavailable': return reject({ code: 2 });
          case 'timeout':     return reject({ code: 3 });
          default:
            // 模擬座標：台北車站附近，加一點隨機偏移
            resolve({
              lat: 25.0478 + (Math.random() - 0.5) * 0.003,
              lng: 121.5170 + (Math.random() - 0.5) * 0.003,
              accuracy: Math.round(8 + Math.random() * 30),
            });
        }
      }, wait);
    });
  },
};


/* ============================================================
 * 6. 資料來源
 * 兩種來源提供相同的函式，畫面只透過 DataSource 使用：
 *   onStatus(cb, onError)   訂閱 keypop/status，回傳取消訂閱的函式
 *   onLocation(cb, onError) 訂閱 keypop/lastLocation（不存在時 cb(null)）
 *   sendCommand(action)     寫入 keypop/command，回傳這次的指令 id
 *   saveLocation(pos)       寫入 keypop/lastLocation
 * ============================================================ */

/* ---- 6a. 模擬模式 ---- */
const MockSource = {
  canSaveLocation: true,
  onStatus(cb) {
    return MockStore.subscribe((data) => cb(data.status || null));
  },
  onLocation(cb) {
    return MockStore.subscribe((data) => cb(data.lastLocation || null));
  },
  /** id = 上一筆 id + 1；格式與 ESP32 讀的完全相同 */
  async sendCommand(action) {
    const prev = MockStore.get().command;
    const id = (prev && Number.isInteger(prev.id) ? prev.id : 0) + 1;
    MockStore.setCommand({ id, action, issuedAt: serverNow() });
    return id;
  },
  async saveLocation({ lat, lng, accuracy }) {
    MockStore.setLocation({ lat, lng, accuracy, timestamp: serverNow() });
  },
};

/* ---- 6b. 正式模式：Firebase ---- */
const FirebaseSource = (() => {
  let fb = null; // { auth, db, A: auth 模組, D: database 模組 }

  /** 從 gstatic 載入 Firebase 模組化 SDK（一般 script 也能用 import()） */
  async function load() {
    const [appMod, authMod, dbMod] = await Promise.all([
      import(`${FIREBASE_SDK}/firebase-app.js`),
      import(`${FIREBASE_SDK}/firebase-auth.js`),
      import(`${FIREBASE_SDK}/firebase-database.js`),
    ]);
    const app = appMod.initializeApp(FIREBASE_CONFIG);
    fb = { auth: authMod.getAuth(app), db: dbMod.getDatabase(app), A: authMod, D: dbMod };
  }

  const ref = (path) => fb.D.ref(fb.db, path);
  const listen = (path, cb, onError) => fb.D.onValue(ref(path), (snap) => cb(snap.val()), onError);

  return {
    canSaveLocation: true,
    load,

    /* 登入：登入狀態預設保存在這支手機（IndexedDB），下次打開不用再登入 */
    onAuth: (cb) => fb.A.onAuthStateChanged(fb.auth, cb),
    signIn: (email, password) => fb.A.signInWithEmailAndPassword(fb.auth, email, password),
    signOut: () => fb.A.signOut(fb.auth),

    onStatus: (cb, onError) => listen('keypop/status', cb, onError),
    onLocation: (cb, onError) => listen('keypop/lastLocation', cb, onError),
    /** 手機與 Firebase 的連線狀態（.info 底下不受安全規則限制） */
    onConnected: (cb) => listen('.info/connected', (v) => cb(v === true)),
    /** 手機時鐘與伺服器的差距（毫秒） */
    onServerOffset: (cb) => listen('.info/serverTimeOffset', (v) => cb(Number(v) || 0)),

    /**
     * 送出指令：用 transaction 讀出目前的 id 再 +1，
     * 兩支手機同時按也不會拿到相同 id。issuedAt 用伺服器時間。
     */
    async sendCommand(action) {
      const result = await fb.D.runTransaction(ref('keypop/command'), (cur) => {
        const prevId = cur && Number.isInteger(cur.id) ? cur.id : 0;
        return { id: prevId + 1, action, issuedAt: fb.D.serverTimestamp() };
      });
      if (!result.committed) throw new Error('指令沒有寫入');
      return result.snapshot.val().id;
    },

    /** 寫入最後確認位置；timestamp 用伺服器時間 */
    async saveLocation({ lat, lng, accuracy }) {
      await fb.D.set(ref('keypop/lastLocation'), {
        lat, lng, accuracy, timestamp: fb.D.serverTimestamp(),
      });
    },
  };
})();

const DataSource = MOCK ? MockSource : FirebaseSource;

/* ---- 6c. 真實定位：只在使用者按下按鈕時呼叫一次，不持續追蹤 ---- */
const RealGeo = {
  getCurrentPosition() {
    return new Promise((resolve, reject) => {
      // 瀏覽器只在 HTTPS（或 localhost）允許定位；區網 http 網址會被拒絕
      if (!window.isSecureContext) return reject({ code: 'insecure' });
      if (!('geolocation' in navigator)) return reject({ code: 'unsupported' });
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
        (err) => reject(err),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
      );
    });
  },
};

const Geo = MOCK ? MockGeo : RealGeo;


/* ============================================================
 * 7. 畫面狀態
 * ============================================================ */
const ui = {
  status: null,     // 最新的 keypop/status
  location: null,   // 最新的 keypop/lastLocation（null = 尚未紀錄）

  // 智慧尋找的狀態機
  // phase：idle → waiting（等待回應）→ running（倒數）→ ending（等結束回報）→ stopped / failed
  //        執行中按停止：→ stopping → stopped / failed
  find: {
    phase: 'idle',
    action: null,   // 'sound' | 'light'
    cmdId: null,    // 送出的 sound/light 指令 id
    stopId: null,   // 送出的 stop 指令 id
    runEndsAt: 0,   // 倒數結束的伺服器時間
    result: null,   // { title, detail } 給 stopped / failed 顯示
  },

  locating: false,
  locMsg: null,     // { tone, title, body, steps[] }

  connected: true,  // 手機是否連得到 Firebase（模擬模式永遠 true）
};

/** 智慧尋找回到初始狀態 */
function resetFind() {
  ui.find = { phase: 'idle', action: null, cmdId: null, stopId: null, runEndsAt: 0, result: null, lateAckOk: false };
}

// 所有計時器集中管理，狀態改變時一定要清掉
const timers = {
  ack: null,        // 5 秒等待 ack
  countdown: null,  // 10 秒倒數（setInterval）
  grace: null,      // 倒數結束後等待 done
  locMsg: null,     // 定位成功訊息自動隱藏
};

function clearFindTimers() {
  clearTimeout(timers.ack);
  clearInterval(timers.countdown);
  clearTimeout(timers.grace);
  timers.ack = timers.countdown = timers.grace = null;
}

/** 裝置是否在線：現在時間 − lastSeen ≤ 15 秒 */
function isOnline(status) {
  return !!status && typeof status.lastSeen === 'number'
    && serverNow() - status.lastSeen <= CONFIG.OFFLINE_AFTER_MS;
}

/** 是否有指令正在進行（這時只允許按「停止」） */
function isBusy() {
  return ['waiting', 'running', 'ending', 'stopping'].includes(ui.find.phase);
}

/** 位置是否有效：必須是數字、在合理範圍，而且不是 (0, 0) */
function validLocation(loc) {
  if (!loc) return null;
  const { lat, lng, accuracy, timestamp } = loc;
  const ok = Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    && !(lat === 0 && lng === 0)
    && Number.isFinite(timestamp);
  return ok ? { lat, lng, accuracy: Number.isFinite(accuracy) ? accuracy : null, timestamp } : null;
}


/* ============================================================
 * 8. 智慧尋找：狀態機
 * ============================================================ */

/** 兩顆大按鈕共用的點擊處理 */
function onActionPress(action) {
  const f = ui.find;

  // 這顆按鈕目前是「停止」
  if (isBusy() && f.action === action) {
    if (f.phase !== 'stopping') sendStop();
    return;
  }
  if (isBusy() || !ui.connected || !isOnline(ui.status)) return; // 按鈕應已停用，這裡再保險一次

  // 鑰匙推出時照明優先：閃燈按鈕已停用（原因寫在按鈕下方），這裡再保險一次
  if (action === 'light' && ui.status.keyExtended) return;
  startCommand(action);
}

async function startCommand(action) {
  clearFindTimers();
  setFind({ phase: 'waiting', action, cmdId: null, stopId: null, result: null, lateAckOk: false });

  try {
    const id = await DataSource.sendCommand(action);
    if (ui.find.phase !== 'waiting' || ui.find.action !== action) return; // 期間狀態已改變
    ui.find.cmdId = id;
    // 超過 5 秒沒有 ack → 裝置沒有回應
    timers.ack = setTimeout(() => {
      fail('裝置沒有回應', '5 秒內沒有收到 KeyPop 的回應。如果它稍後開始執行，這裡會自動更新。');
      ui.find.lateAckOk = true; // 允許「遲到的開始執行」把畫面改回執行中
    }, CONFIG.ACK_TIMEOUT_MS);
    checkAck(ui.status); // ack 可能比 id 先到，補檢查一次
  } catch (err) {
    console.error(err);
    fail('指令送不出去', sendErrorDetail(err, '請確認手機有網路，再試一次。'));
  }
}

async function sendStop() {
  clearFindTimers();
  setFind({ phase: 'stopping', stopId: null });

  try {
    const id = await DataSource.sendCommand('stop');
    if (ui.find.phase !== 'stopping') return;
    ui.find.stopId = id;
    timers.ack = setTimeout(() => {
      fail('裝置沒有回應停止指令', 'KeyPop 原本就會在 10 秒後自動停止。若一直沒停，請拔掉電源。');
    }, CONFIG.ACK_TIMEOUT_MS);
    checkAck(ui.status);
  } catch (err) {
    console.error(err);
    fail('停止指令送不出去', sendErrorDetail(err, '請確認手機有網路。KeyPop 會在 10 秒後自動停止。'));
  }
}

/** 寫入被安全規則拒絕（例如用裝置帳號登入網頁）時，講清楚原因 */
function sendErrorDetail(err, fallback) {
  return /permission/i.test(String(err && (err.code || err.message)))
    ? '這個帳號沒有送出指令的權限。請登出，改用網頁帳號登入。'
    : fallback;
}

/** 收到新的 status 時，比對 ackId 判斷裝置有沒有執行我們送的指令 */
function checkAck(s) {
  const f = ui.find;
  if (!s) return;

  // 逾時後才收到「開始執行」（例如 ESP32 剛開機）→ 改回執行中，讓畫面和實物一致
  if (f.phase === 'failed' && f.lateAckOk && f.cmdId !== null
      && s.ackId === f.cmdId && s.ackResult === 'running') {
    f.lateAckOk = false;
    return startRunning(s.ackAt);
  }

  if (f.phase === 'waiting' && f.cmdId !== null && s.ackId === f.cmdId) {
    if (s.ackResult === 'running') return startRunning(s.ackAt);
    if (s.ackResult === 'done') return finish('已停止', `${ACTION_LABEL[f.action]}已結束。`);
    if (s.ackResult === 'expired') return fail('指令已過期', 'KeyPop 太晚收到指令（超過 15 秒），所以沒有執行。請再按一次。');
    if (s.ackResult === 'error') return fail('裝置執行失敗', 'KeyPop 回報錯誤。請再試一次；若持續發生，請重新插電。');
  }

  if ((f.phase === 'running' || f.phase === 'ending') && s.ackId === f.cmdId) {
    if (s.ackResult === 'done') return finish('已停止', `${ACTION_LABEL[f.action]} 10 秒已結束。`);
    if (s.ackResult === 'error') return fail('裝置執行失敗', 'KeyPop 在執行途中回報錯誤。');
  }

  if (f.phase === 'stopping') {
    if (f.stopId !== null && s.ackId === f.stopId) {
      if (s.ackResult === 'done' || s.ackResult === 'running') return finish('已停止', '你已手動停止。');
      return fail('停止失敗', 'KeyPop 沒有接受停止指令，會在 10 秒後自動停止。');
    }
    // 停止指令還沒處理前，原本的指令剛好跑完
    if (s.ackId === f.cmdId && s.ackResult === 'done') return finish('已停止', `${ACTION_LABEL[f.action]}已結束。`);
  }
}

/** 裝置開始執行 → 倒數 10 秒 */
function startRunning(ackAt) {
  clearFindTimers();
  // 用裝置開始執行的時間（ackAt）計算結束時間，網路延遲不會讓倒數變長
  const start = Number.isFinite(ackAt) ? ackAt : serverNow();
  setFind({ phase: 'running', runEndsAt: start + CONFIG.RUN_DURATION_MS });
  timers.countdown = setInterval(onCountdownTick, 250);
}

function onCountdownTick() {
  if (ui.find.phase !== 'running') return;
  if (ui.find.runEndsAt - serverNow() <= 0) {
    // 倒數結束，等裝置回報 done
    clearInterval(timers.countdown);
    timers.countdown = null;
    setFind({ phase: 'ending' });
    timers.grace = setTimeout(() => {
      fail('裝置沒有回報結束', '倒數已結束，但 KeyPop 沒有回報。請看下方「裝置資訊」的蜂鳴器與 LED 狀態。');
    }, CONFIG.END_GRACE_MS);
    return;
  }
  renderCountdown();
}

function finish(title, detail) {
  clearFindTimers();
  setFind({ phase: 'stopped', result: { title, detail } });
}

function fail(title, detail) {
  clearFindTimers();
  setFind({ phase: 'failed', result: { title, detail } });
}

/** 指令進行中裝置離線 → 直接判定失敗 */
function checkOfflineDuringCommand() {
  if (isBusy() && ui.status && !isOnline(ui.status)) {
    fail('裝置已離線', '指令進行中 KeyPop 失去連線。請確認 ESP32 有電、有 Wi-Fi。');
  }
}

function setFind(patch) {
  Object.assign(ui.find, patch);
  renderFind();
}

/* ============================================================
 * 9. 最後確認位置
 * 只有使用者按下按鈕才定位一次，不會自動或持續定位
 * ============================================================ */
async function onLocatePress() {
  if (ui.locating) return;
  clearTimeout(timers.locMsg);
  ui.locating = true;
  ui.locMsg = { tone: 'pending', title: '正在取得位置…', body: '只會定位這一次，不會持續追蹤。' };
  renderLocation();

  try {
    const pos = await Geo.getCurrentPosition();
    // 不寫入無效座標（例如 0,0）
    if (!validLocation({ ...pos, timestamp: 0 })) throw { code: 2 };
    try {
      await DataSource.saveLocation(pos);
      ui.locMsg = { tone: 'ok', title: '已紀錄位置', body: `精度約 ±${Math.round(pos.accuracy)} 公尺。`, accuracy: Math.round(pos.accuracy) };
      timers.locMsg = setTimeout(() => { ui.locMsg = null; renderLocation(); }, CONFIG.LOC_OK_MSG_MS);
    } catch (err) {
      console.error(err);
      ui.locMsg = {
        tone: 'error',
        title: '位置已取得，但儲存失敗',
        body: /permission/i.test(String(err && (err.code || err.message)))
          ? '這個帳號沒有儲存位置的權限。請登出，改用網頁帳號登入。'
          : '請確認手機有網路，再按一次。',
      };
    }
  } catch (err) {
    ui.locMsg = geoErrorMessage(err);
  } finally {
    ui.locating = false;
    renderLocation();
  }
}

/** 定位錯誤 → 原因＋iPhone 上的解決步驟 */
/** 目前是哪一種裝置（定位權限的設定位置不同） */
function devicePlatform() {
  const ua = navigator.userAgent;
  // iPadOS 的 Safari 會自稱是 Mac，用觸控點數區分
  if (/iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Macintosh/.test(ua)) return 'mac';
  return 'desktop';
}

/** 電腦上定位失敗時的共同提醒：不需要在電腦上定位，手機紀錄後會自動同步 */
const DESKTOP_SYNC_HINT = '展示時不需要在電腦上定位：用手機按「確認攜帶並紀錄位置」，位置會自動同步到這裡。';

function geoErrorMessage(err) {
  const platform = devicePlatform();
  const onComputer = platform === 'mac' || platform === 'desktop';
  switch (err && err.code) {
    case 1:
      if (platform === 'ios') {
        return {
          tone: 'error',
          title: '沒有定位權限',
          body: 'KeyPop 需要你同意才能紀錄位置。請在 iPhone 上：',
          steps: [
            '開啟「設定」→「隱私權與安全性」→「定位服務」，確認已開啟，並把「Safari 網站」設為「使用 App 期間」。',
            '開啟「設定」→「App」→「Safari」→「位置」，改成「詢問」或「允許」（較舊的 iOS 在「設定」→「Safari」）。',
            '回到這個頁面重新整理，再按一次「確認攜帶並紀錄位置」。',
          ],
        };
      }
      if (platform === 'mac') {
        return {
          tone: 'error',
          title: '這台 Mac 沒有允許定位',
          body: DESKTOP_SYNC_HINT + '若要在這台 Mac 上紀錄：',
          steps: [
            '開啟「系統設定」→「隱私權與安全性」→「定位服務」，打開你正在用的瀏覽器（Safari 或 Google Chrome）。',
            '點網址列左邊的圖示，把這個網站的「位置」改成「允許」。',
            '完全結束瀏覽器（⌘Q）再打開，重新按一次。',
          ],
        };
      }
      return {
        tone: 'error',
        title: '沒有定位權限',
        body: onComputer
          ? DESKTOP_SYNC_HINT + '若要在這台電腦上紀錄，請點網址列左邊的圖示，把「位置」改成「允許」後重新整理。'
          : '請在瀏覽器的網站設定裡，把這個網站的「位置」改成「允許」，再重新整理。',
      };
    case 2:
      return {
        tone: 'error',
        title: '目前無法取得位置',
        body: onComputer
          ? '這台電腦無法判斷位置（電腦通常沒有 GPS，也可能被系統關閉定位）。' + DESKTOP_SYNC_HINT
          : '手機收不到定位訊號。請確認「定位服務」已開啟，移到靠窗或室外，再試一次。',
      };
    case 3:
      return {
        tone: 'error',
        title: '定位逾時',
        body: onComputer
          ? '等太久還沒取得位置。' + DESKTOP_SYNC_HINT
          : '等太久還沒取得位置。請到訊號較好的地方再試一次。',
      };
    case 'insecure':
      return {
        tone: 'error',
        title: '這個網址不能定位',
        body: '瀏覽器只允許 https:// 開頭的網址使用定位。請改用 https://en47.github.io/keypop/ 開啟。',
      };
    case 'unsupported':
      return { tone: 'error', title: '這個瀏覽器不支援定位', body: '請改用手機的 Safari 開啟。' };
    default:
      return { tone: 'error', title: '定位失敗', body: '發生未知錯誤，請再試一次。' };
  }
}


/* ============================================================
 * 9b. 地圖（Leaflet＋OpenFreeMap 向量底圖，資料來自 OpenStreetMap）
 * - 底圖是向量圖磚（MapLibre GL 繪製）：iPhone 高解析度螢幕上文字與道路也清晰
 * - 標籤改成優先顯示繁體中文
 * - 向量底圖載入失敗時，退回 OpenStreetMap 一般圖磚
 * - 沒有紀錄時不放任何標記（不製造假的位置）
 * - 標記被面板擋住時，用 fitBounds 的 padding 把可視中心移到面板外
 * ============================================================ */
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const MapView = (() => {
  const DEFAULT_VIEW = { center: [23.7, 120.96], zoom: 7 }; // 台灣全島
  // OpenFreeMap：免費、不需要金鑰；淺色用低彩度的 Positron，深色模式用 Dark
  const STYLES = {
    light: 'https://tiles.openfreemap.org/styles/positron',
    dark: 'https://tiles.openfreemap.org/styles/dark',
  };
  const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者';
  const darkMq = matchMedia('(prefers-color-scheme: dark)');

  let map = null, tiles = null, marker = null, ring = null;
  let loc = null;
  let follow = true; // 使用者自己拖曳地圖後就不再自動移動，按「回到位置」再恢復

  function init() {
    if (!window.L) { // Leaflet 沒載入（例如沒網路）
      $('map-fallback').hidden = false;
      return;
    }
    map = L.map('map', { zoomControl: false, zoomSnap: 0.5, minZoom: 3, worldCopyJump: true });
    map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
    map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom);
    setTiles();
    darkMq.addEventListener('change', setTiles);
    map.on('dragstart', () => { follow = false; });
  }

  /** 向量底圖需要 WebGL；舊手機或關掉硬體加速時沒有 */
  function webglOk() {
    try {
      const c = document.createElement('canvas');
      return !!(c.getContext('webgl2') || c.getContext('webgl'));
    } catch (e) {
      return false;
    }
  }

  function setTiles() {
    if (tiles) map.removeLayer(tiles);
    tiles = null;
    if (window.maplibregl && L.maplibreGL && webglOk()) {
      try {
        tiles = L.maplibreGL({
          style: darkMq.matches ? STYLES.dark : STYLES.light,
          // 中文字由手機本身的字型繪製，不用下載字型檔
          localIdeographFontFamily: '"PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif',
        }).addTo(map);
        // 來源標示：樣式載入後外掛會自動加到 Leaflet 右下角
        const gl = tiles.getMaplibreMap();
        gl.on('style.load', () => {
          localizeLabels(gl);
          if (!darkMq.matches) tunePalette(gl);
        });
        gl.on('error', (e) => console.warn('底圖載入問題', e && e.error));
        return;
      } catch (err) {
        console.warn('向量底圖無法使用，改用一般圖磚', err);
        if (tiles) map.removeLayer(tiles);
      }
    }
    // 向量底圖不能用：退回 OpenStreetMap 一般圖磚
    tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: OSM_ATTRIBUTION, className: 'kp-raster',
    }).addTo(map);
  }

  /** 淺色底圖微調：公園帶一點綠、水域帶一點藍，其餘維持低彩度 */
  function tunePalette(gl) {
    const paint = {
      background: ['background-color', '#F3F4F0'],
      park: ['fill-color', '#DDE8D6'],
      landcover_wood: ['fill-color', '#D7E4D0'],
      water: ['fill-color', '#CADDE6'],
      landuse_residential: ['fill-color', '#EDEEE9'],
      building: ['fill-color', '#E5E7E1'],
    };
    for (const [id, [prop, value]] of Object.entries(paint)) {
      if (gl.getLayer(id)) gl.setPaintProperty(id, prop, value);
    }
  }

  /** 地名、路名優先顯示繁體中文（沒有就用當地名稱） */
  function localizeLabels(gl) {
    const field = ['coalesce', ['get', 'name:zh-Hant'], ['get', 'name']];
    for (const layer of gl.getStyle().layers) {
      if (layer.type !== 'symbol') continue;
      const tf = gl.getLayoutProperty(layer.id, 'text-field');
      if (tf && JSON.stringify(tf).includes('name')) gl.setLayoutProperty(layer.id, 'text-field', field);
    }
  }

  // 小圖拿不到時（例如瀏覽器還在用舊檔案）也要畫得出標記，只是改成簡單的圓點
  const pinGlyph = () => {
    try {
      return window.KeyPopDevice.glyph();
    } catch (e) {
      return '<span class="kp-pin-dot"></span>';
    }
  };
  const markerIcon = () => L.divIcon({
    className: 'kp-pin-icon',
    html: `<div class="kp-pin"><div class="kp-pin-badge">${pinGlyph()}</div>`
      + '<span class="kp-pin-label">最後確認位置</span></div>',
    iconSize: [52, 52],
    iconAnchor: [26, 26],
  });

  /** 位置資料更新（null＝沒有紀錄） */
  function update(newLoc) {
    if (!map) return;
    const first = !loc;
    loc = newLoc;
    $('btn-recenter').disabled = !loc;
    $('btn-recenter').setAttribute('aria-label', loc ? '回到最後確認位置' : '回到最後確認位置（尚未紀錄）');

    if (!loc) {
      if (marker) { map.removeLayer(marker); map.removeLayer(ring); marker = ring = null; }
      return;
    }
    const ll = [loc.lat, loc.lng];
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--brand').trim() || '#40594B';
    if (!marker) {
      ring = L.circle(ll, {
        radius: loc.accuracy || 0, color: accent, weight: 1, opacity: 0.5,
        fillColor: accent, fillOpacity: 0.1, interactive: false,
      }).addTo(map);
      marker = L.marker(ll, {
        icon: markerIcon(), keyboard: true, title: 'KeyPop 最後確認位置', alt: 'KeyPop 最後確認位置',
      }).addTo(map);
      // 點標記：面板升到半展開，並把標記移到看得到的地方
      marker.on('click', () => {
        Sheet.setDetent('half');
        focus(true);
      });
    } else {
      ring.setLatLng(ll).setRadius(loc.accuracy || 0);
      marker.setLatLng(ll);
    }
    if (first || follow) focus(!first);
  }

  /** 把最後確認位置（含精度範圍）放在面板以外的可視區域中間 */
  function focus(animate = true) {
    if (!map || !loc || !ring) return;
    follow = true;
    const cover = Sheet.coverage();
    const topbar = document.querySelector('.topbar').getBoundingClientRect().bottom;
    // 完整展開時地圖幾乎被蓋住，改用半展開的高度計算，收回面板時位置剛好
    map.fitBounds(ring.getBounds(), {
      paddingTopLeft: [cover.left + 32, topbar + 24],
      paddingBottomRight: [32, cover.bottom + 56], // 56：留給標記下方的文字
      maxZoom: 17,
      animate: animate && !reducedMotion(),
    });
  }

  return {
    init,
    update,
    focus,
    follow: () => { follow = true; },
    zoomIn: () => map && map.zoomIn(),
    zoomOut: () => map && map.zoomOut(),
    /** 面板高度改變：標記可能被擋住，重新對準 */
    onSheetChange: () => { if (loc && follow) focus(true); },
  };
})();


/* ============================================================
 * 9c. Bottom Sheet：三段停靠高度＋拖曳
 * - peek（收合）：剛好露出標題列（約 20%）
 * - half（半展開，預設）：露出到「紀錄位置」按鈕（約 50%）
 * - full（完整展開）：最多 90%，而且不蓋住右上角的地圖控制
 * 手機用 touch 事件判斷：完整展開且內容已捲動時交給原生捲動，其餘拖曳面板
 * 桌面（≥ 900px）改成側邊面板，CSS 會關掉位移，這裡也不處理拖曳
 * ============================================================ */
const Sheet = (() => {
  const ORDER = ['peek', 'half', 'full'];
  const desktopMq = matchMedia('(min-width: 900px)');
  const LABEL = { peek: '收合', half: '半展開', full: '完整展開' };

  let detents = { peek: 170, half: 420, full: 700 };
  let current = 'half';
  let height = 0;           // 目前露出的高度（px）
  let safeBottom = 0;
  let drag = null;
  let suppressClickUntil = 0;
  const listeners = [];

  const sheet = () => $('sheet');
  const body = () => $('sheet-body');
  const isDesktop = () => desktopMq.matches;

  /** 讀出 iPhone Home 條的安全區高度 */
  function readSafeBottom() {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;bottom:0;height:0;padding-bottom:env(safe-area-inset-bottom);visibility:hidden';
    document.body.append(probe);
    safeBottom = parseFloat(getComputedStyle(probe).paddingBottom) || 0;
    probe.remove();
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /** 依畫面大小與內容，計算三個停靠高度 */
  function measure() {
    if (sheet().hidden) return;
    readSafeBottom();
    const H = window.innerHeight;
    const topLimit = document.querySelector('.topbar').getBoundingClientRect().bottom + 10;
    const full = Math.round(Math.min(H * 0.9, H - topLimit));
    const peekEl = $('sheet-peek');
    const primaryEl = $('btn-locate');
    const peek = clamp(peekEl.offsetTop + peekEl.offsetHeight + safeBottom, H * 0.16, H * 0.32);
    const half = clamp(primaryEl.offsetTop + primaryEl.offsetHeight + 22 + safeBottom, Math.max(H * 0.42, peek + 120), full);
    detents = { peek: Math.round(peek), half: Math.round(half), full };
    sheet().style.setProperty('--sheet-full', `${full}px`);
    apply(detents[current], false);
    updateCoverage();
  }

  /** 讓面板露出 h 像素（手機） */
  function apply(h, animate) {
    height = h;
    const el = sheet();
    if (isDesktop()) { el.style.transform = ''; el.dataset.show = 'all'; return; }
    el.classList.toggle('is-animating', !!animate);
    el.style.transform = `translateY(${detents.full - h}px)`;
    // 露出多少內容：收合只顯示標題列，半展開不顯示詳細資訊
    // （iPhone 底部 Home 條區域不會透出下一段內容；拖曳時即時淡入）
    const show = h > detents.half + 24 ? 'all' : h > detents.peek + 24 ? 'primary' : 'head';
    if (el.dataset.show !== show) el.dataset.show = show;
  }

  function setDetent(name, { animate = true } = {}) {
    if (!ORDER.includes(name)) return;
    const changed = name !== current;
    current = name;
    sheet().dataset.detent = name;
    if (name !== 'full') body().scrollTop = 0;
    apply(detents[name], animate && !reducedMotion());
    $('sheet-grabber').setAttribute('aria-label', `面板：${LABEL[name]}。點一下切換高度`);
    updateCoverage();
    if (changed) listeners.forEach((fn) => fn(name));
  }

  /** 面板蓋住地圖的範圍（給地圖計算可視中心） */
  function coverage() {
    if (sheet().hidden) return { bottom: 0, left: 0 };
    if (isDesktop()) return { bottom: 0, left: sheet().getBoundingClientRect().right };
    // 完整展開時幾乎看不到地圖，用半展開的高度計算，收回面板時位置剛好
    return { bottom: current === 'full' ? detents.half : detents[current], left: 0 };
  }

  function updateCoverage() {
    const root = document.documentElement.style;
    const showing = !sheet().hidden;
    root.setProperty('--map-inset-bottom', `${showing && !isDesktop() ? detents[current] : 0}px`);
    root.setProperty('--map-inset-left', `${showing && isDesktop() ? coverage().left : 0}px`);
    // 完整展開時地圖下方幾乎被蓋住：來源標示改看面板底部的文字
    document.documentElement.dataset.sheet = showing && !isDesktop() ? current : '';
  }

  /* ---- 拖曳：放開時依位置與速度吸附到最近的停靠高度 ---- */
  function snap(velocity) {
    const projected = height + velocity * 220; // 往上甩會多算一段距離
    let best = ORDER[0];
    for (const name of ORDER) {
      if (Math.abs(detents[name] - projected) < Math.abs(detents[best] - projected)) best = name;
    }
    setDetent(best);
    // 停靠高度沒變（例如拖一點又放回去）也要彈回原位
    if (best === current) apply(detents[best], !reducedMotion());
  }

  /** 超出範圍時加阻尼（往下拉過頭會變重） */
  function resist(h) {
    if (h < detents.peek) return detents.peek - (detents.peek - h) * 0.35;
    return Math.min(h, detents.full);
  }

  function startDrag(y, t) {
    drag = { startY: y, startH: height, lastY: y, lastT: t, v: 0, mode: null };
  }
  function moveDrag(y, t) {
    sheet().classList.remove('is-animating');
    apply(resist(drag.startH - (y - drag.startY)), false);
    const dt = t - drag.lastT;
    if (dt > 0) drag.v = 0.7 * ((drag.lastY - y) / dt) + 0.3 * drag.v; // px/ms，往上為正
    drag.lastY = y;
    drag.lastT = t;
  }
  function endDrag() {
    const d = drag;
    drag = null;
    if (d && d.mode === 'drag') {
      suppressClickUntil = performance.now() + 400; // 拖曳結束不要觸發按鈕
      snap(d.v);
    }
  }

  function onTouchStart(e) {
    if (isDesktop() || e.touches.length !== 1) return;
    startDrag(e.touches[0].clientY, e.timeStamp);
  }
  function onTouchMove(e) {
    if (!drag) return;
    const y = e.touches[0].clientY;
    const dy = y - drag.startY;
    if (!drag.mode) {
      if (Math.abs(dy) < 6) return; // 移動太少：還不確定是點擊還是拖曳
      const inBody = body().contains(e.target);
      // 完整展開時：內容已捲動、或往上滑 → 交給原生捲動
      drag.mode = current === 'full' && inBody && (body().scrollTop > 0 || dy < 0) ? 'scroll' : 'drag';
      if (drag.mode === 'drag') { drag.startY = y; drag.lastY = y; drag.startH = height; }
    }
    if (drag.mode !== 'drag') return;
    e.preventDefault();
    moveDrag(y, e.timeStamp);
  }

  /* 滑鼠（窄視窗的桌面瀏覽器）：從把手或標題列拖曳 */
  function onPointerDown(e) {
    if (e.pointerType === 'touch' || isDesktop() || e.button !== 0) return;
    if (!e.target.closest('.sheet-grip, #sheet-peek')) return;
    startDrag(e.clientY, e.timeStamp);
    drag.pointerId = e.pointerId;
  }
  function onPointerMove(e) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (!drag.mode) {
      if (Math.abs(e.clientY - drag.startY) < 4) return;
      drag.mode = 'drag';
      sheet().setPointerCapture(e.pointerId);
    }
    moveDrag(e.clientY, e.timeStamp);
  }
  function onPointerUp(e) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    endDrag();
  }

  /** 點把手：收合 → 半展開 → 完整展開 → 半展開 */
  function cycle() {
    setDetent(current === 'peek' ? 'half' : current === 'half' ? 'full' : 'half');
  }

  /** 讓某個元素出現在畫面上（不夠高就展開） */
  function reveal(el) {
    if (isDesktop() || sheet().hidden || !el || el.hidden) return;
    const r = el.getBoundingClientRect();
    if (r.bottom > window.innerHeight - safeBottom - 8) {
      if (current !== 'full') setDetent('full');
      requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' }));
    }
  }

  function init() {
    const el = sheet();
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', endDrag);
    el.addEventListener('touchcancel', endDrag);
    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('pointermove', onPointerMove);
    el.addEventListener('pointerup', onPointerUp);
    el.addEventListener('pointercancel', onPointerUp);
    el.addEventListener('click', (e) => {
      if (performance.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);

    $('sheet-grabber').addEventListener('click', cycle);
    $('sheet-grabber').addEventListener('keydown', (e) => {
      const i = ORDER.indexOf(current);
      if (e.key === 'ArrowUp' && i < 2) { e.preventDefault(); setDetent(ORDER[i + 1]); }
      if (e.key === 'ArrowDown' && i > 0) { e.preventDefault(); setDetent(ORDER[i - 1]); }
    });
    // 鍵盤 Tab 移到面板下方看不到的地方 → 自動展開
    body().addEventListener('focusin', (e) => {
      if (isDesktop() || current === 'full') return;
      const r = e.target.getBoundingClientRect();
      if (r.bottom > window.innerHeight - safeBottom) setDetent('full');
    });

    window.addEventListener('resize', measure);
    desktopMq.addEventListener('change', () => { measure(); listeners.forEach((fn) => fn(current)); });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);
  }

  return {
    init,
    measure,
    setDetent,
    coverage,
    reveal,
    get detent() { return current; },
    onChange: (fn) => listeners.push(fn),
  };
})();


/* ============================================================
 * 10. 渲染
 * ============================================================ */
const $ = (id) => document.getElementById(id);

/** 只有內容真的改變才寫入。
 *  朗讀區（aria-live）如果每秒被重寫，VoiceOver 可能會一直重唸。 */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function setIcon(svgEl, href) {
  const use = svgEl.querySelector('use');
  if (use.getAttribute('href') !== href) use.setAttribute('href', href);
}

/** 「今天 19:20」「昨天 08:05」「12月1日 19:20」 */
const hmFmt = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const mdFmt = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric' });
function formatDayTime(ts) {
  const d = new Date(ts);
  const today = new Date(serverNow());
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(today) - startOf(d)) / 86400000);
  const day = days === 0 ? '今天' : days === 1 ? '昨天' : mdFmt.format(d);
  return `${day} ${hmFmt.format(d)}`;
}

/* ---- 標題列：名稱、連線狀態、產品圖 ---- */
function renderHero() {
  const s = ui.status;
  const online = isOnline(s);
  const tone = !ui.connected ? 'off' : !s ? 'unknown' : online ? 'ok' : 'off';

  const keyText = s && s.keyExtended ? '已推出' : '已收回';
  let text = '連線中…';
  if (!ui.connected) text = '手機沒有網路・無法確認狀態';
  else if (s && online) text = `在線・鑰匙${keyText}`;
  else if (s) text = `離線・最後回報鑰匙${keyText}`;
  $('hero-status').dataset.tone = tone;
  setText($('hero-status-text'), text);

  // 產品圖：只用「ESP32 回報的狀態」，不看使用者按了什麼
  window.KeyPopDevice.render(s ? {
    online: online && ui.connected,
    keyExtended: !!s.keyExtended,
    led: s.led,
    buzzer: !!s.buzzer,
  } : null);
}

/* ---- 智慧尋找：兩個大按鈕＋下方說明 ---- */
const ACTION_IDLE_SUB = { sound: '響 10 秒', light: '閃 10 秒' };

function renderFind() {
  const s = ui.status;
  const f = ui.find;
  const online = isOnline(s);
  const busy = isBusy();
  const label = ACTION_LABEL[f.action] || '';
  const keyOut = !!(s && s.keyExtended);

  // 1) 兩個按鈕
  for (const action of ['sound', 'light']) {
    const btn = $(action === 'sound' ? 'btn-sound' : 'btn-light');
    const mine = f.action === action;
    const isActive = busy && mine;

    let state = 'idle';
    let sub = ACTION_IDLE_SUB[action];
    let icon = ACTION_ICON[action];
    if (isActive) {
      state = f.phase; // waiting / running / ending / stopping
      if (f.phase === 'waiting') { sub = '等待回應…'; icon = '#i-loader'; }
      if (f.phase === 'running') { sub = `剩 ${Math.ceil(Math.max(0, f.runEndsAt - serverNow()) / 1000)} 秒`; icon = '#i-stop'; }
      if (f.phase === 'ending') { sub = '即將結束…'; icon = '#i-loader'; }
      if (f.phase === 'stopping') { sub = '正在停止…'; icon = '#i-loader'; }
    } else if (mine && f.phase === 'failed') {
      state = 'failed';
      sub = '未完成';
    } else if (mine && f.phase === 'stopped') {
      sub = '已結束';
    }
    if (!isActive && action === 'light' && keyOut) sub = '鑰匙推出中';

    btn.dataset.state = state;
    setText(btn.querySelector('.action-label'), isActive && f.phase !== 'waiting' ? '停止' : ACTION_LABEL[action]);
    setText(btn.querySelector('.action-sub'), sub);
    const iconEl = btn.querySelector('.action-icon');
    setIcon(iconEl, icon);
    iconEl.classList.toggle('spin', icon === '#i-loader');
    const aria = isActive ? `停止${ACTION_LABEL[action]}` : ACTION_LABEL[action];
    if (btn.getAttribute('aria-label') !== aria) btn.setAttribute('aria-label', aria);

    btn.disabled = !online
      || (!ui.connected && !isActive)
      || (busy && !isActive)
      || (isActive && f.phase === 'stopping')
      || (!isActive && action === 'light' && keyOut); // 鑰匙推出時照明優先，不能閃燈
  }
  renderCountdown();

  // 2) 下方說明：進度、結果、或按鈕停用的原因
  let note = 'KeyPop 會響或閃 10 秒，找到鑰匙後按「停止」。';
  let tone = 'neutral';
  if (!ui.connected && !busy) note = '手機沒有連上網路，暫時無法送出指令。';
  else if (s && !online && !busy) note = 'KeyPop 離線，無法尋找。請確認裝置有電、有連上 Wi-Fi。';
  else if (!s && !busy) note = '正在取得 KeyPop 的狀態…';
  else if (f.phase === 'waiting') note = `已送出「${label}」，等待 KeyPop 回應（最多 5 秒）。`;
  else if (f.phase === 'running') {
    note = f.action === 'light' && keyOut
      ? '鑰匙已推出，燈改為持續照明；收回後會繼續閃爍。'
      : `KeyPop 正在${f.action === 'sound' ? '響' : '閃燈'}。找到鑰匙後按「停止」。`;
  } else if (f.phase === 'ending') note = '時間到，等待 KeyPop 回報結束。';
  else if (f.phase === 'stopping') note = '正在停止，等待 KeyPop 回應。';
  else if (f.phase === 'stopped') { note = `${f.result.title}・${f.result.detail}`; tone = 'ok'; }
  else if (f.phase === 'failed') { note = `${f.result.title}・${f.result.detail}`; tone = 'error'; }
  else if (keyOut) note = '鑰匙推出時燈會保持常亮，收回後才能閃燈。';

  const el = $('find-note');
  el.hidden = false;
  el.dataset.tone = tone;
  setText(el, note);
}

/** 執行中的按鈕：剩餘秒數＋進度條（每 250 ms 由狀態機呼叫） */
function renderCountdown() {
  const f = ui.find;
  for (const action of ['sound', 'light']) {
    const btn = $(action === 'sound' ? 'btn-sound' : 'btn-light');
    const running = f.phase === 'running' && f.action === action;
    const remain = running ? Math.max(0, f.runEndsAt - serverNow()) : CONFIG.RUN_DURATION_MS;
    btn.style.setProperty('--progress', String(remain / CONFIG.RUN_DURATION_MS));
    if (running) setText(btn.querySelector('.action-sub'), `剩 ${Math.ceil(remain / 1000)} 秒`);
  }
}

/* ---- 最後確認位置 ---- */
let lastLocSig = null;

function renderLocation() {
  const loc = validLocation(ui.location);

  // 標題列的簡短資訊（收合時也看得到）
  setText($('peek-loc-text'), loc ? `最後確認：${formatDayTime(loc.timestamp)}` : '尚未紀錄位置');
  $('peek-loc').disabled = !loc;
  $('peek-loc').setAttribute('aria-label', loc
    ? `最後確認位置：${formatDayTime(loc.timestamp)}。在地圖上查看`
    : '尚未紀錄位置');

  // 詳細資訊
  $('loc-stats').hidden = !loc;
  $('loc-empty').hidden = !!loc;
  $('btn-maps').hidden = !loc;
  if (loc) {
    setText($('loc-time'), formatDayTime(loc.timestamp));
    setText($('loc-ago'), formatAgo(loc.timestamp));
    setText($('loc-acc'), loc.accuracy === null ? '未知' : `±${Math.round(loc.accuracy)} 公尺`);
    // Apple 地圖連結：在 iPhone 上會直接開啟「地圖」App
    $('btn-maps').href = `https://maps.apple.com/?ll=${loc.lat},${loc.lng}&q=${encodeURIComponent('KeyPop 最後確認位置')}`;
  }

  // 地圖：位置真的改變才更新
  const sig = loc ? `${loc.lat},${loc.lng},${loc.accuracy},${loc.timestamp}` : '';
  if (sig !== lastLocSig) {
    lastLocSig = sig;
    MapView.update(loc);
  }

  // 按鈕：定位中停用，避免重複觸發
  // 定位中／成功的回饋直接顯示在按鈕上（不會被半展開的面板底部切掉）
  const m = ui.locMsg;
  const btn = $('btn-locate');
  const okMsg = !ui.locating && m && m.tone === 'ok';
  btn.disabled = ui.locating;
  btn.dataset.state = ui.locating ? 'pending' : okMsg ? 'ok' : '';
  setIcon(btn.querySelector('.icon'), ui.locating ? '#i-loader' : okMsg ? '#i-check' : '#i-pin');
  btn.querySelector('.icon').classList.toggle('spin', !!ui.locating);
  setText(btn.querySelector('.btn-label'),
    ui.locating ? '定位中…' : okMsg ? `已紀錄・精度 ±${m.accuracy} 公尺` : '確認攜帶並紀錄位置');

  // 訊息（定位中／成功只給螢幕閱讀器朗讀，畫面上的說明只用於錯誤）
  const box = $('loc-msg');
  if (!m) {
    box.hidden = true;
    box.replaceChildren();
    box.dataset.sig = '';
    return;
  }
  const msgSig = `${m.tone}|${m.title}`;
  if (box.dataset.sig === msgSig) return;

  const iconHref = { pending: '#i-loader', ok: '#i-check', error: '#i-alert' }[m.tone];
  box.innerHTML = [
    `<p class="msg-title"><svg class="icon${m.tone === 'pending' ? ' spin' : ''}" aria-hidden="true"><use href="${iconHref}"/></svg><span></span></p>`,
    m.body ? '<p class="msg-body"></p>' : '',
    m.steps ? `<ol>${m.steps.map(() => '<li></li>').join('')}</ol>` : '',
  ].join('');
  // 文字一律用 textContent 填入，避免插入 HTML
  box.querySelector('.msg-title span').textContent = m.title;
  if (m.body) box.querySelector('.msg-body').textContent = m.body;
  if (m.steps) box.querySelectorAll('li').forEach((li, i) => { li.textContent = m.steps[i]; });
  box.dataset.sig = msgSig;
  box.dataset.tone = m.tone;
  box.classList.toggle('sr-only', m.tone !== 'error');
  box.hidden = false;
  // 錯誤說明比較長：面板不夠高就展開，讓使用者看得到解決步驟
  if (m.tone === 'error') Sheet.reveal(box);
}

/** 每秒只需要更新「距今多久」 */
function renderLocationAgo() {
  const loc = validLocation(ui.location);
  if (loc) setText($('loc-ago'), formatAgo(loc.timestamp));
}

/* ---- 裝置資訊（完整展開） ---- */
let wasOffline = false;

function renderDevice() {
  const s = ui.status;
  const online = isOnline(s);
  const stale = s && !online ? '（最後回報）' : '';

  const set = (id, text, toneClass = '') => {
    const el = $(id);
    setText(el, text);
    if (el.className !== toneClass) el.className = toneClass;
  };

  if (!s) {
    ['dev-online', 'dev-network', 'dev-lastseen', 'dev-key', 'dev-led', 'dev-buzzer'].forEach((id) => set(id, '—'));
  } else {
    set('dev-online', online ? '在線' : '離線', online ? 'tone-ok' : 'tone-off');
    // ESP32 目前用哪個網路（家中 Wi-Fi／手機熱點）；舊版程式沒有這個欄位就顯示 —
    set('dev-network', s.network ? s.network + stale : '—');

    const ls = $('dev-lastseen');
    if (Number.isFinite(s.lastSeen)) {
      const main = formatClock(s.lastSeen);
      const ago = formatAgo(s.lastSeen);
      if (ls.dataset.v !== main + ago) {
        ls.className = '';
        ls.textContent = main;
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = ago;
        ls.append(sub);
        ls.dataset.v = main + ago;
      }
    } else {
      set('dev-lastseen', '從未連線');
    }

    set('dev-key', (s.keyExtended ? '已推出' : '已收回') + stale);
    set('dev-led', (LED_LABEL[s.led] || '未知') + stale, s.led !== 'off' && online ? 'tone-accent' : '');
    set('dev-buzzer', (s.buzzer ? '響鈴中' : '安靜') + stale, s.buzzer && online ? 'tone-accent' : '');
  }

  const offline = !!(s && !online && ui.connected);
  $('dev-stale').hidden = !offline;
  $('phone-offline').hidden = ui.connected;
  // 剛變成離線時，自動打開「連線問題排除」（之後使用者可以自己收起來）
  if (offline && !wasOffline) $('troubleshoot').open = true;
  wasOffline = offline;
}

/* ---- 模擬控制台的資料檢視 ---- */
function renderSimJson(data) {
  $('sim-json').textContent = JSON.stringify({ keypop: data }, null, 2);
}

function renderAll() {
  renderHero();
  renderFind();
  renderLocation();
  renderDevice();
}


/* ============================================================
 * 11. 事件綁定與啟動
 * ============================================================ */
function bindUI() {
  setText($('device-name'), CONFIG.DEVICE_NAME);

  $('btn-sound').addEventListener('click', () => onActionPress('sound'));
  $('btn-light').addEventListener('click', () => onActionPress('light'));
  $('btn-locate').addEventListener('click', () => {
    MapView.follow(); // 紀錄後地圖自動移到新位置
    onLocatePress();
  });

  // 地圖控制
  $('btn-recenter').addEventListener('click', () => MapView.focus(true));
  $('btn-zoom-in').addEventListener('click', () => MapView.zoomIn());
  $('btn-zoom-out').addEventListener('click', () => MapView.zoomOut());

  // 標題列的位置資訊：收合面板，在地圖上查看
  $('peek-loc').addEventListener('click', () => {
    Sheet.setDetent('peek');
    MapView.focus(true);
  });

  Sheet.onChange(() => MapView.onSheetChange());

  // iOS Safari 需要有 touchstart 監聽，:active 按壓效果才會即時出現
  document.addEventListener('touchstart', () => {}, { passive: true });
}

/* ---- 模擬控制台 ---- */
function setSimOpen(open) {
  $('sim-panel').hidden = !open;
  $('btn-open-sim').setAttribute('aria-expanded', String(open));
  if (open) Sheet.setDetent('peek'); // 讓出畫面，看得到地圖與標題列的產品圖
}

function bindSimPanel() {
  $('btn-open-sim').addEventListener('click', () => setSimOpen($('sim-panel').hidden));
  $('btn-close-sim').addEventListener('click', () => setSimOpen(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('sim-panel').hidden) setSimOpen(false);
  });

  const onlineSw = $('sim-online');
  const skipBtn = $('sim-skip-wait');

  onlineSw.addEventListener('change', () => {
    MockDevice.setOnline(onlineSw.checked);
    skipBtn.disabled = onlineSw.checked;
  });
  skipBtn.addEventListener('click', () => MockDevice.skipOfflineWait());
  $('sim-key').addEventListener('change', (e) => MockDevice.setKeyExtended(e.target.checked));
  $('sim-response').addEventListener('change', (e) => MockDevice.setResponseMode(e.target.value));
  $('sim-geo').addEventListener('change', (e) => { MockGeo.mode = e.target.value; });
  $('sim-clear-loc').addEventListener('click', () => MockStore.setLocation(null));

  $('sim-reset').addEventListener('click', () => {
    clearFindTimers();
    clearTimeout(timers.locMsg);
    resetFind();
    ui.locMsg = null;
    onlineSw.checked = true;
    skipBtn.disabled = true;
    $('sim-key').checked = false;
    $('sim-response').value = 'normal';
    $('sim-geo').value = 'success';
    MockGeo.mode = 'success';
    MockDevice.reset();
    renderAll();
  });

  MockStore.subscribe(renderSimJson);
}

/* ---- 畫面切換：boot（載入中）／login／app ---- */
function showScreen(name, bootText) {
  $('boot').hidden = name !== 'boot';
  if (bootText) setText($('boot'), bootText);
  $('login').hidden = name !== 'login';
  $('sheet').hidden = name !== 'app';
  $('map-controls').hidden = name !== 'app';
  if (name === 'app') {
    Sheet.measure();
    Sheet.setDetent('half', { animate: false });
  }
}

/* ---- 登入後：訂閱資料 ---- */
let unsubscribers = [];

function startSession(user) {
  endSubscriptions();
  resetFind();
  ui.status = null;
  ui.location = null;

  if (user) {
    setText($('account-email'), user.email || '');
    $('account').hidden = false;
    $('account-title').hidden = false;
  }

  showScreen('app');

  unsubscribers.push(DataSource.onStatus((status) => {
    ui.status = status;
    checkAck(status);
    checkOfflineDuringCommand();
    renderHero();
    renderFind();
    renderDevice();
  }, onReadDenied));
  unsubscribers.push(DataSource.onLocation((loc) => {
    ui.location = loc;
    renderLocation();
  }, onReadDenied));

  renderAll();
}

function endSubscriptions() {
  unsubscribers.forEach((off) => off());
  unsubscribers = [];
}

/** 登出（或被登出）：停止訂閱、清掉計時器、回到登入畫面 */
function endSession() {
  endSubscriptions();
  clearFindTimers();
  resetFind();
  ui.status = null;
  ui.location = null;
  lastLocSig = null;
  MapView.update(null);
  $('account').hidden = true;
  $('account-title').hidden = true;
  showScreen('login');
}

/** 讀取被安全規則拒絕：這個帳號不在規則允許的名單裡 */
function onReadDenied(err) {
  console.error(err);
  showLoginError('這個帳號沒有使用 KeyPop 的權限，請改用網頁帳號登入。');
  FirebaseSource.signOut();
}

/* ---- 登入表單 ---- */
function showLoginError(text) {
  const el = $('login-error');
  setText(el, text || '');
  el.hidden = !text;
}

function loginErrorMessage(err) {
  switch (err && err.code) {
    case 'auth/invalid-credential':
    case 'auth/invalid-login-credentials':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return '電子郵件或密碼不正確。';
    case 'auth/invalid-email':
      return '電子郵件格式不正確。';
    case 'auth/too-many-requests':
      return '嘗試次數太多，請等幾分鐘再試。';
    case 'auth/network-request-failed':
      return '連不上網路，請確認手機有網路。';
    default:
      return `登入失敗（${(err && err.code) || '未知錯誤'}），請再試一次。`;
  }
}

function bindLogin() {
  const form = $('login-form');
  const btn = $('btn-login');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('login-email').value.trim();
    const password = $('login-password').value;
    if (!email || !password) {
      showLoginError('請輸入電子郵件和密碼。');
      return;
    }
    showLoginError('');
    btn.disabled = true;
    setText(btn, '登入中…');
    try {
      await FirebaseSource.signIn(email, password);
      $('login-password').value = ''; // 不把密碼留在畫面上
    } catch (err) {
      showLoginError(loginErrorMessage(err));
    } finally {
      btn.disabled = false;
      setText(btn, '登入');
    }
  });

  $('btn-signout').addEventListener('click', () => FirebaseSource.signOut());
}

/* ---- 啟動 ---- */
async function init() {
  // 產品圖：標題列的小圖＋完整展開的大圖（同一個模組，狀態同步）
  window.KeyPopDevice.mount($('device-mini'), { compact: true });
  window.KeyPopDevice.mount($('device-visual'));

  MapView.init();
  Sheet.init();
  bindUI();

  // 每秒更新：在線判斷、距今多久（離線不會有新資料進來，所以要靠計時器重新判斷）
  setInterval(() => {
    if ($('sheet').hidden) return;
    checkOfflineDuringCommand();
    renderHero();
    renderFind();
    renderDevice();
    renderLocationAgo();
  }, CONFIG.TICK_MS);

  if (MOCK) {
    // 模擬模式：不需要登入
    $('sim-note').hidden = false;
    $('btn-open-sim').hidden = false;
    setText($('footer-mode'), 'KeyPop・人機互動期末專題・模擬模式');
    MockDevice.init();
    bindSimPanel();
    startSession(null);
    return;
  }

  // 正式模式：載入 Firebase → 依登入狀態顯示畫面
  setText($('footer-mode'), 'KeyPop・人機互動期末專題');
  try {
    await FirebaseSource.load();
  } catch (err) {
    console.error(err);
    showScreen('boot', '無法載入 Firebase。請確認手機有網路，再重新整理頁面。');
    return;
  }
  bindLogin();

  FirebaseSource.onServerOffset((offset) => { serverTimeOffset = offset; });

  // 剛開啟時 .info/connected 會先是 false，所以要「連上過一次」之後才顯示手機離線
  let everConnected = false;
  FirebaseSource.onConnected((connected) => {
    if (connected) everConnected = true;
    if (!everConnected) return;
    ui.connected = connected;
    if (!$('sheet').hidden) renderAll();
  });

  FirebaseSource.onAuth((user) => (user ? startSession(user) : endSession()));
}

document.addEventListener('DOMContentLoaded', init);
