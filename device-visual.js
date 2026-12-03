'use strict';

/* ============================================================
 * KeyPop 產品示意圖模組（獨立檔案，可整組替換）
 *
 * 對外只有三個函式：
 *   KeyPopDevice.mount(container, { compact })  在 container 裡建立一張產品圖
 *                                               （可以建立多張，例如面板標題的小圖＋詳細資訊的大圖）
 *   KeyPopDevice.render(state)                  依「裝置回報的狀態」更新所有產品圖
 *   KeyPopDevice.glyph()                        地圖標記用的靜態小圖（SVG 字串）
 *
 * state 格式（全部來自 keypop/status，不是使用者按了什麼）：
 *   {
 *     online:      true | false        在線／離線（null＝尚未知道）
 *     keyExtended: true | false        鑰匙推出／收回
 *     led:         'off' | 'on' | 'blink'
 *     buzzer:      true | false        蜂鳴器是否在響
 *   }
 *
 * 之後換成實體照片或新外觀：寫一個同樣提供 mount / render / glyph 的檔案，
 * 在 index.html 換掉這支 script 與 device-visual.css 即可，
 * 不會影響 Firebase、ESP32 與其他網頁功能。
 * ============================================================ */
(function () {
  /* ---------- 外形 ----------
   * 正面輪廓：前端（上）較窄、腰部兩側微微內凹好握、後端（下）圓潤較寬
   * 座標單位：viewBox 20 -24 170 432 */
  const FACE =
    'M100 70 C121 70 131 76 132 92 C134 140 128 178 131 222 ' +
    'C134 262 146 292 146 324 C146 360 126 382 100 382 ' +
    'C74 382 54 360 54 324 C54 292 66 262 69 222 ' +
    'C72 178 66 140 68 92 C69 76 79 70 100 70 Z';

  // 鑰匙（尖端朝上、左側齒紋）；收回時整支藏在外殼後面
  const KEY =
    'M100 80 L107.5 88 L107.5 198 L92.5 198 L92.5 174 L88 170 L92.5 166 ' +
    'L92.5 152 L88 148 L92.5 144 L92.5 126 L88 122 L92.5 118 L92.5 88 Z';

  const KEY_TRAVEL = 86;    // 鑰匙推出的距離（CSS 也用同樣的數字）
  const THUMB_TRAVEL = 96;  // 滑鈕往前的距離

  // 滑鈕上的防滑凸紋
  const RIDGES = [0, 1, 2, 3, 4, 5]
    .map((i) => `<line x1="94" x2="106" y1="${271 + i * 5.4}" y2="${271 + i * 5.4}"/>`)
    .join('');

  // 聲波：右側三道弧線，左側鏡像
  const WAVES = [156, 168, 180]
    .map((x, i) => `<path class="kpd-wave" style="animation-delay:${i * 0.2}s" d="M${x} ${196 - i * 8} Q${x + 10 + i * 3} 232 ${x} ${268 + i * 8}"/>`)
    .join('');

  let seq = 0;
  const instances = [];
  let lastState;

  function markup(p, compact) {
    return `
<div class="kpd${compact ? ' kpd-compact' : ''}" data-online="unknown" data-key="in" data-led="off" data-sound="false">
  <svg class="kpd-svg" viewBox="20 -24 170 432" role="img" aria-label="KeyPop 裝置示意圖">
    <defs>
      <!-- 外殼正面：左右明暗做出弧面 -->
      <linearGradient id="${p}-face" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stop-color="#DFE3DC"/>
        <stop offset="0.14" stop-color="#F3F5F1"/>
        <stop offset="0.4" stop-color="#FFFFFF"/>
        <stop offset="0.72" stop-color="#F4F6F2"/>
        <stop offset="1" stop-color="#D6DAD2"/>
      </linearGradient>
      <!-- 外殼正面：上亮下暗 -->
      <linearGradient id="${p}-shade" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.6"/>
        <stop offset="0.5" stop-color="#FFFFFF" stop-opacity="0"/>
        <stop offset="1" stop-color="#1E2A22" stop-opacity="0.08"/>
      </linearGradient>
      <!-- 外殼側邊（厚度） -->
      <linearGradient id="${p}-wall" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stop-color="#D3D8D0"/>
        <stop offset="1" stop-color="#B4BAB1"/>
      </linearGradient>
      <!-- 鑰匙金屬：中間亮帶＋兩側暗 -->
      <linearGradient id="${p}-metal" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stop-color="#8E959C"/>
        <stop offset="0.3" stop-color="#C9CED3"/>
        <stop offset="0.5" stop-color="#F4F6F8"/>
        <stop offset="0.68" stop-color="#C2C7CC"/>
        <stop offset="1" stop-color="#868D94"/>
      </linearGradient>
      <!-- 滑軌凹槽 -->
      <linearGradient id="${p}-rail" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stop-color="#C9CFC6"/>
        <stop offset="0.5" stop-color="#E2E6DF"/>
        <stop offset="1" stop-color="#EEF1EC"/>
      </linearGradient>
      <!-- 滑鈕（品牌深綠） -->
      <linearGradient id="${p}-thumb" x1="0" x2="1" y1="0" y2="1">
        <stop offset="0" stop-color="#5A7363"/>
        <stop offset="1" stop-color="#344A3D"/>
      </linearGradient>
      <!-- LED 光暈：暖白色，白色外殼上才看得出來 -->
      <radialGradient id="${p}-glow">
        <stop offset="0" stop-color="#FFFFFF" stop-opacity="1"/>
        <stop offset="0.25" stop-color="#FFE7AE" stop-opacity="0.9"/>
        <stop offset="1" stop-color="#FFD98A" stop-opacity="0"/>
      </radialGradient>
      <!-- 往前照的光束 -->
      <radialGradient id="${p}-beam" cx="0.5" cy="1" r="1">
        <stop offset="0" stop-color="#FFE3A3" stop-opacity="0.75"/>
        <stop offset="1" stop-color="#FFE3A3" stop-opacity="0"/>
      </radialGradient>
      <!-- 霧面質感：極淡的雜訊 -->
      <filter id="${p}-grain" x="0" y="0" width="100%" height="100%">
        <feTurbulence type="fractalNoise" baseFrequency="1.1" numOctaves="2" stitchTiles="stitch"/>
        <feColorMatrix type="saturate" values="0"/>
        <feComponentTransfer><feFuncA type="table" tableValues="0 0.07"/></feComponentTransfer>
      </filter>
      <filter id="${p}-soft" x="-40%" y="-20%" width="180%" height="140%"><feGaussianBlur stdDeviation="6"/></filter>
      <filter id="${p}-tiny" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="1.4"/></filter>
      <filter id="${p}-ground" filterUnits="userSpaceOnUse" x="20" y="370" width="170" height="50"><feGaussianBlur stdDeviation="6"/></filter>
      <clipPath id="${p}-clip"><path d="${FACE}"/></clipPath>
    </defs>

    <!-- 地面陰影 -->
    <ellipse class="kpd-ground" cx="103" cy="394" rx="46" ry="6" filter="url(#${p}-ground)"/>

    <!-- 聲音尋找：兩側聲波 -->
    <g class="kpd-waves" aria-hidden="true">
      <g>${WAVES}</g>
      <g transform="translate(200 0) scale(-1 1)">${WAVES}</g>
    </g>

    <!-- 鑰匙＋外殼同一組：離線變淡時一起淡出，鑰匙不會透出來 -->
    <g class="kpd-unit">
      <!-- 鑰匙（在外殼後面，收回時被遮住） -->
      <g class="kpd-key">
        <path d="${KEY}" fill="url(#${p}-metal)" stroke="#6E757C" stroke-opacity="0.45" stroke-width="0.7" stroke-linejoin="round"/>
        <line x1="101.5" y1="94" x2="101.5" y2="194" stroke="#5F666D" stroke-opacity="0.35" stroke-width="1.4"/>
        <line x1="103" y1="94" x2="103" y2="194" stroke="#FFFFFF" stroke-opacity="0.6" stroke-width="0.6"/>
      </g>

      <!-- 外殼 -->
      <g class="kpd-body">
        <path d="${FACE}" transform="translate(2 14)" fill="#1E2A22" opacity="0.16" filter="url(#${p}-soft)"/>
        <!-- 側邊厚度 -->
        <path d="${FACE}" transform="translate(4 6)" fill="url(#${p}-wall)"/>
        <!-- 正面 -->
        <path d="${FACE}" fill="url(#${p}-face)"/>
        <path d="${FACE}" fill="url(#${p}-shade)"/>
        <rect x="50" y="66" width="100" height="320" filter="url(#${p}-grain)" clip-path="url(#${p}-clip)"/>
        <!-- 邊緣倒角的亮線 -->
        <path d="${FACE}" fill="none" stroke="#FFFFFF" stroke-opacity="0.9" stroke-width="1.6" clip-path="url(#${p}-clip)"/>
        <path d="${FACE}" fill="none" stroke="#1E2A22" stroke-opacity="0.1" stroke-width="0.8"/>
        <!-- 左側柔和高光 -->
        <path d="M76 110 C73 160 78 200 74 250" fill="none" stroke="#FFFFFF" stroke-width="4"
              stroke-linecap="round" opacity="0.85" filter="url(#${p}-tiny)" clip-path="url(#${p}-clip)"/>

        <!-- 前端鑰匙出口 -->
        <ellipse cx="100" cy="75" rx="10" ry="2.6" fill="#8F978E"/>
        <ellipse cx="100" cy="75.6" rx="7.6" ry="1.5" fill="#4C544D"/>

        <!-- LED 透鏡（鑰匙出口右下） -->
        <g class="kpd-led">
          <path class="kpd-led-glow kpd-beam" d="M117 86 C104 56 80 14 70 -6 Q117 -24 164 -6 C154 14 130 56 117 86 Z" fill="url(#${p}-beam)" filter="url(#${p}-tiny)"/>
          <circle class="kpd-led-glow" cx="117" cy="88" r="20" fill="url(#${p}-glow)"/>
          <circle cx="117" cy="88" r="4.4" fill="#B9C0B6"/>
          <circle class="kpd-led-core" cx="117" cy="88" r="3"/>
        </g>

        <!-- 縱向滑軌（凹槽） -->
        <rect x="93" y="146" width="14" height="170" rx="7" fill="url(#${p}-rail)"/>
        <rect x="93" y="146" width="14" height="170" rx="7" fill="none" stroke="#1E2A22" stroke-opacity="0.1" stroke-width="0.8"/>

        <!-- 拇指滑鈕：收回時在後方，推出時往前 -->
        <g class="kpd-thumb">
          <rect x="87" y="261" width="26" height="52" rx="13" fill="#1E2A22" opacity="0.28" filter="url(#${p}-tiny)" transform="translate(0.6 2)"/>
          <rect x="87" y="258" width="26" height="52" rx="13" fill="url(#${p}-thumb)"/>
          <rect x="87.6" y="258.6" width="24.8" height="50.8" rx="12.4" fill="none" stroke="#FFFFFF" stroke-opacity="0.18" stroke-width="1"/>
          <g stroke="#8FA597" stroke-opacity="0.75" stroke-width="1.4" stroke-linecap="round">${RIDGES}</g>
        </g>

        <!-- 品牌字（微微壓印） -->
        <text class="kpd-brand kpd-brand-light" x="100" y="356.6" text-anchor="middle">KeyPop</text>
        <text class="kpd-brand" x="100" y="356" text-anchor="middle">KeyPop</text>
      </g>
    </g>
  </svg>
  ${compact ? '' : '<p class="kpd-note" hidden></p>'}
</div>`;
  }

  function mount(container, opts = {}) {
    seq += 1;
    container.innerHTML = markup(`kpd${seq}`, !!opts.compact);
    const root = container.querySelector('.kpd');
    const inst = { root, svg: root.querySelector('svg'), note: root.querySelector('.kpd-note') };
    instances.push(inst);
    if (lastState !== undefined) renderOne(inst, lastState);
  }

  function renderOne(inst, state) {
    const known = !!state && typeof state.online === 'boolean';
    const online = known && state.online;
    const extended = !!(state && state.keyExtended);
    // 離線時不播放任何動態，避免把最後回報當成現在的狀態
    const led = online && ['on', 'blink'].includes(state.led) ? state.led : 'off';
    const sound = online && !!state.buzzer;

    const d = inst.root.dataset;
    d.online = known ? String(online) : 'unknown';
    d.key = extended ? 'out' : 'in';
    d.led = led;
    d.sound = String(sound);

    if (inst.note) {
      const text = !known ? '正在連線…' : online ? '' : '離線中・圖為最後回報的狀態';
      inst.note.hidden = !text;
      if (inst.note.textContent !== text) inst.note.textContent = text;
    }

    // 給讀屏軟體的描述
    const ledText = { off: '燈熄滅', on: '燈常亮', blink: '燈閃爍中' }[led];
    const label = !known
      ? 'KeyPop 裝置示意圖：正在連線'
      : online
        ? `KeyPop 裝置示意圖：在線，鑰匙${extended ? '已推出' : '已收回'}，${ledText}${sound ? '，正在發出聲音' : ''}`
        : `KeyPop 裝置示意圖：離線，最後回報鑰匙${extended ? '已推出' : '已收回'}`;
    if (inst.svg.getAttribute('aria-label') !== label) inst.svg.setAttribute('aria-label', label);
  }

  function render(state) {
    lastState = state;
    instances.forEach((inst) => renderOne(inst, state));
  }

  /** 地圖標記用的靜態小圖（不含動態、不用 id，可以重複使用） */
  function glyph() {
    return `<svg class="kpd-glyph" viewBox="44 62 112 330" aria-hidden="true" focusable="false">
      <path d="${FACE}" transform="translate(4 6)" fill="#BAC0B7"/>
      <path d="${FACE}" fill="#FBFCFA" stroke="#1E2A22" stroke-opacity="0.12" stroke-width="2"/>
      <ellipse cx="100" cy="75" rx="10" ry="3" fill="#6F776F"/>
      <rect x="92" y="146" width="16" height="170" rx="8" fill="#E1E5DE"/>
      <rect x="86" y="258" width="28" height="54" rx="14" fill="#40594B"/>
    </svg>`;
  }

  window.KeyPopDevice = { mount, render, glyph, KEY_TRAVEL, THUMB_TRAVEL };
})();
