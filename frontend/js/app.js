'use strict';

/**
 * NSFW Guard Pro — 前端逻辑。
 *
 * 与原版的主要差异：
 * - 不再硬编码默认密钥，也不再预填。密钥只存 sessionStorage（关掉标签页即失效），
 *   而不是 localStorage 长期驻留。
 * - 所有插入 DOM 的文本一律走 textContent，不用 innerHTML 拼接，
 *   避免文件名里的特殊字符被当成标记解析。
 * - 图片地址使用服务端返回的带签名令牌 URL，无需额外请求头。
 */

(function () {
  const $ = (id) => document.getElementById(id);

  const dropzone = $('dropzone');
  const fileInput = $('fileInput');
  const results = $('results');
  const intensity = $('intensity');
  const intensityVal = $('intensityVal');
  const status = $('status');
  const processedImg = $('processedImg');
  const scoresContainer = $('scoresContainer');
  const resetBtn = $('resetBtn');
  const downloadBtn = $('downloadBtn');
  const downloadAllBtn = $('downloadAllBtn');
  const fileNameDisplay = $('fileNameDisplay');
  const summaryInfo = $('summaryInfo');
  const blurLabel = $('blurLabel');
  const skeleton = $('skeleton');
  const blurOverlay = $('blurOverlay');
  const batchPanel = $('batchPanel');
  const queueCount = $('queueCount');
  const queueList = $('queueList');
  const apiKeyInput = $('apiKeyInput');
  const keySaveBtn = $('keySaveBtn');
  const rememberKey = $('rememberKey');
  const colorPickerContainer = $('colorPickerContainer');
  const solidColor = $('solidColor');
  const sensitivity = $('sensitivity');
  const maskInset = $('maskInset');
  const maskInsetVal = $('maskInsetVal');
  const ruleset = $('ruleset');
  const padding = $('padding');
  const paddingVal = $('paddingVal');
  const shapeMask = $('shapeMask');
  const feather = $('feather');
  const featherVal = $('featherVal');
  const decisionsContainer = $('decisionsContainer');
  const decisionsEmpty = $('decisionsEmpty');
  const resetSettings = $('resetSettings');
  const langSelect = $('langSelect');
  const keyFillBtn = $('keyFillBtn');
  const editorUndo = $('editorUndo');
  const editorRedo = $('editorRedo');
  const editorPanel = $('editorPanel');
  const brushCursor = $('brushCursor');

  // 手动遮罩编辑器
  const editorCanvas = $('editorCanvas');
  const editorStatus = $('editorStatus');
  const toolPaint = $('toolPaint');
  const toolErase = $('toolErase');
  const brushSize = $('brushSize');
  const brushSizeVal = $('brushSizeVal');
  const editorResetAuto = $('editorResetAuto');
  const editorClear = $('editorClear');
  const editorApply = $('editorApply');
  const editorBlock = $('editorBlock');
  const editorNextBtn = $('editorNext');

  // 密钥存储分两层：
  //   session  —— 只要填过就存，关掉标签页即失效（默认行为）
  //   persist  —— 只有勾了「记住」才写入 localStorage，跨会话保留
  // 默认不勾选，避免"默认就把密钥长期留在浏览器里"。
  const KEY_SESSION = 'nsfw_api_key_session';
  const KEY_PERSIST = 'nsfw_api_key_persist';
  const KEY_REMEMBER_FLAG = 'nsfw_remember_key';
  const MAX_FILES_PER_RUN = 200;   // 文件夹批处理场景下 20 张太少

  let allResults = [];
  let currentResultIndex = -1;


  // ---------------------------------------------------------------- 密钥
  // 不存在任何内置默认密钥。
  let remember = localStorage.getItem(KEY_REMEMBER_FLAG) === '1';
  rememberKey.checked = remember;

  const storedKey =
    (remember ? localStorage.getItem(KEY_PERSIST) : null) ||
    sessionStorage.getItem(KEY_SESSION) ||
    '';
  if (storedKey) apiKeyInput.value = storedKey;

  function syncStoredKey(value) {
    if (value) {
      sessionStorage.setItem(KEY_SESSION, value);
    } else {
      sessionStorage.removeItem(KEY_SESSION);
    }
    if (remember && value) {
      localStorage.setItem(KEY_PERSIST, value);
    } else {
      localStorage.removeItem(KEY_PERSIST);
    }
    localStorage.setItem(KEY_REMEMBER_FLAG, remember ? '1' : '0');
  }

  function currentKey() {
    return apiKeyInput.value.trim();
  }

  keySaveBtn.addEventListener('click', () => {
    const value = currentKey();
    syncStoredKey(value);
    if (!value) {
      setStatus(t('key_cleared'), '');
    } else if (remember) {
      setStatus(t('key_saved_next'), 'ok');
    } else {
      setStatus(t('key_saved_session'), 'ok');
    }
  });

  rememberKey.addEventListener('change', () => {
    remember = rememberKey.checked;
    syncStoredKey(currentKey());
    if (remember && currentKey()) {
      setStatus(t('key_remembered'), 'ok');
    } else if (!remember) {
      setStatus(t('key_unremembered'), '');
    }
  });

  apiKeyInput.addEventListener('change', () => {
    syncStoredKey(currentKey());
  });

  // 从服务端读本机密钥（本机专用，密钥对用户完全透明）。
  // 页面加载时自动调用；若服务尚未就绪则静默重试（每 1.5s，最多 20 次），
  // 成功后填入隐藏的输入框供接口鉴权使用。界面上不显示任何密钥控件，
  // 也不提供手动入口 —— 本工具约定只在本机运行。
  async function fillKeyFromServer(auto, attempt = 0) {
    try {
      const resp = await fetch('/api/local-key');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      if (!data.api_key) throw new Error('服务端没有密钥');
      apiKeyInput.value = data.api_key;
      syncStoredKey(currentKey());
      try { markServiceConnected(); } catch (e) { /* 设置界面尚未初始化时忽略 */ }
      if (!auto) setStatus(t('key_filled'), 'ok');
    } catch (err) {
      if (auto) {
        // 服务仍在校验/初始化中：静默重试，用户全程无感
        if (attempt < 20) {
          setTimeout(() => fillKeyFromServer(true, attempt + 1), 1500);
        }
      } else {
        try { markServiceDisconnected(); } catch (e) { /* 忽略 */ }
        setStatus(t('key_fill_fail') + err.message, 'error');
      }
    }
  }

  keyFillBtn.addEventListener('click', () => fillKeyFromServer(false));


  // ---------------------------------------------------------------- 参数记忆
  // 所有可调项都存进 localStorage，下次打开保持一致。
  // 与密钥分开存 —— 密钥是否持久化由「记住」开关单独控制，两者互不影响。
  const SETTINGS_KEY = 'nsfw_settings_v1';

  const DEFAULTS = {
    mode: 'blur',
    intensity: '51',
    color: '#000000',
    ruleset: 'pixiv',
    sensitivity: 'max',
    maskInset: '15',
    padding: '3',
    shapeMask: 'shape',
    feather: '2',
  };

  function collectSettings() {
    const checked = document.querySelector('input[name="mode"]:checked');
    return {
      mode: checked ? checked.value : DEFAULTS.mode,
      intensity: intensity.value,
      color: solidColor.value,
      ruleset: ruleset.value,
      sensitivity: sensitivity.value,
      maskInset: maskInset.value,
      padding: padding.value,
      shapeMask: shapeMask.value,
      feather: feather.value,
    };
  }

  function applySettings(values) {
    const s = values || {};
    const mode = s.mode || DEFAULTS.mode;
    const radio = document.querySelector('input[name="mode"][value="' + mode + '"]');
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
    }
    // 启动恢复设置时 change 监听可能尚未绑定，这里直接同步依赖模式的
    // 控件显隐（此前只有线条/纯色模式才显示线条颜色）
    colorPickerContainer.classList.toggle('hidden', mode !== 'line');
    if (s.intensity) intensity.value = s.intensity;
    intensityVal.textContent = intensity.value;
    if (s.color) solidColor.value = s.color;
    syncSwatches();
    if (s.ruleset) ruleset.value = s.ruleset;
    if (s.sensitivity) sensitivity.value = s.sensitivity;
    if (s.maskInset) maskInset.value = s.maskInset;
    maskInsetVal.textContent = maskInset.value;
    if (s.padding) padding.value = s.padding;
    paddingVal.textContent = padding.value;
    if (s.shapeMask) shapeMask.value = s.shapeMask;
    if (s.feather) feather.value = s.feather;
    featherVal.textContent = feather.value;
    syncRangeFills();
  }

  // 滑块已走过的部分用强调色填充（--fill 交给 CSS 画轨道渐变）
  function syncRangeFills() {
    document.querySelectorAll('input[type="range"]').forEach((el) => {
      const min = Number(el.min) || 0;
      const max = Number(el.max) || 100;
      const val = Number(el.value);
      const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
      el.style.setProperty('--fill', pct.toFixed(1) + '%');
    });
  }
  document.addEventListener('input', (event) => {
    if (event.target && event.target.type === 'range') syncRangeFills();
  });

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(collectSettings()));
    } catch (err) {
      /* 隐私模式下 localStorage 可能不可用，忽略即可 */
    }
  }

  function loadSettings() {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    } catch (err) {
      return null;
    }
  }

  // 先恢复上次的设置，再挂监听，避免恢复过程本身触发一次保存
  applySettings(loadSettings());

  // range 控件在松手时才触发 change，正好合适做保存时机
  document
    .querySelectorAll(
      'input[name="mode"], #intensity, #sensitivity, #ruleset, #maskInset, #padding, #shapeMask, #feather, #solidColor'
    )
    .forEach((el) => el.addEventListener('change', saveSettings));

  // 语言切换：词条即时生效并记住选择
  langSelect.addEventListener('change', () => setLang(langSelect.value));
  applyLang();

  resetSettings.addEventListener('click', () => {
    applySettings(DEFAULTS);
    saveSettings();
    setStatus(t('settings_reset_ok'), 'ok');
  });


  // ------------------------------------------------------- 手动遮罩编辑器
  // 为什么要做这个：自动分割（GrabCut）靠颜色分布区分前景背景，
  // 当部位与周围皮肤颜色接近时它找不到边界，会返回整个检测框 ——
  // 用户看到的就是"还是矩形、还遮到周围皮肤"。
  // 所以给一条完全可控的路径：用户涂哪里就只打哪里。
  const EDITOR_MAX_SIDE = 1600;   // 编辑画布上限，兼顾精度与流畅度
  const ectx = editorCanvas.getContext('2d');
  let baseImage = null;
  let maskCanvas = null;
  let maskCtx = null;
  let overlayCanvas = null;
  let overlayCtx = null;
  let currentTaskId = null;
  let currentMaskUrl = null;
  let currentOutputName = null;
  let brushMode = 'paint';
  let painting = false;
  let lastPoint = null;
  let editorReady = false;

  // ---- 撤回 / 恢复 ----
  // 存 ImageData 快照而不是 PNG：恢复是同步的，笔画中间不会闪。
  // 1600x1200 一份约 7.7MB，上限 12 步约 90MB，桌面场景可接受。
  const HISTORY_LIMIT = 12;
  const undoStack = [];
  const redoStack = [];

  function currentMaskSnapshot() {
    return maskCtx.getImageData(0, 0, maskCanvas.width, maskCanvas.height);
  }

  function snapshotForUndo() {
    undoStack.push(currentMaskSnapshot());
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    redoStack.length = 0;
    updateHistoryButtons();
  }

  function applySnapshot(data) {
    maskCtx.putImageData(data, 0, 0);
    renderEditor();
  }

  function updateHistoryButtons() {
    editorUndo.disabled = undoStack.length === 0;
    editorRedo.disabled = redoStack.length === 0;
  }

  function undoMask() {
    if (!undoStack.length || !editorReady) return;
    redoStack.push(currentMaskSnapshot());
    applySnapshot(undoStack.pop());
    updateHistoryButtons();
  }

  function redoMask() {
    if (!redoStack.length || !editorReady) return;
    undoStack.push(currentMaskSnapshot());
    applySnapshot(redoStack.pop());
    updateHistoryButtons();
  }

  editorUndo.addEventListener('click', undoMask);
  editorRedo.addEventListener('click', redoMask);
  // Ctrl+Z / Ctrl+Y，和画图软件的习惯一致
  document.addEventListener('keydown', (event) => {
    if (!editorReady) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      undoMask();
    } else if ((event.ctrlKey || event.metaKey) &&
               (event.key.toLowerCase() === 'y' ||
                (event.shiftKey && event.key.toLowerCase() === 'z'))) {
      event.preventDefault();
      redoMask();
    }
  });

  function setEditorStatus(text, ok) {
    editorStatus.textContent = text;
    editorStatus.style.color = ok === false ? '#fca5a5' : '';
  }

  function loadImage(src) {
    console.debug('[editor] loadImage 发起请求:', String(src).slice(0, 60));
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => {
        console.debug('[editor] loadImage onload', im.naturalWidth, 'x', im.naturalHeight);
        resolve(im);
      };
      im.onerror = () => {
        console.debug('[editor] loadImage onerror');
        reject(new Error('图片载入失败'));
      };
      im.src = src;
    });
  }

  /** 把画布内容重绘：底图 + 半透明红色遮罩 */
  function renderEditor() {
    if (!baseImage) return;
    const w = editorCanvas.width;
    const h = editorCanvas.height;
    ectx.clearRect(0, 0, w, h);
    ectx.drawImage(baseImage, 0, 0, w, h);

    // 用一份离屏画布把白色遮罩染成半透明红，再叠上去
    overlayCtx.clearRect(0, 0, w, h);
    overlayCtx.drawImage(maskCanvas, 0, 0, w, h);
    overlayCtx.globalCompositeOperation = 'source-in';
    overlayCtx.fillStyle = 'rgba(239, 68, 68, 0.45)';
    overlayCtx.fillRect(0, 0, w, h);
    overlayCtx.globalCompositeOperation = 'source-over';

    ectx.drawImage(overlayCanvas, 0, 0, w, h);
  }

  /** 把服务端的灰度掩膜（白=打码）转成 alpha 掩膜。
   *
   * 遮罩画布必须用 alpha 表示（涂过的地方不透明、其余全透明）：
   * 叠加红色提示层用的是 source-in，它按 alpha 混合 —— 如果画布是
   * 黑白不透明图，整张画布都会被染红，用户根本看不出涂了哪里。
   * 灰度图的亮度直接映射成 alpha，羽化的半透明边缘也能保留。
   */
  function importLuminanceMask(img) {
    const w = maskCanvas.width;
    const h = maskCanvas.height;
    maskCtx.clearRect(0, 0, w, h);
    maskCtx.drawImage(img, 0, 0, w, h);
    const frame = maskCtx.getImageData(0, 0, w, h);
    const px = frame.data;
    for (let i = 0; i < px.length; i += 4) {
      const lum = px[i];                     // 灰度图 R=G=B
      px[i] = 255;
      px[i + 1] = 255;
      px[i + 2] = 255;
      px[i + 3] = lum;                       // 亮度 → alpha
    }
    maskCtx.putImageData(frame, 0, 0);
  }

  function resetMaskFromImage(img, keepHistory) {
    if (!keepHistory && maskCanvas) snapshotForUndo();
    maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
    if (img) importLuminanceMask(img);
    renderEditor();
  }

  /** 导出成服务端认的格式：黑底 + 白色选区（灰度 PNG）。 */
  function exportMask() {
    const out = document.createElement('canvas');
    out.width = maskCanvas.width;
    out.height = maskCanvas.height;
    const octx = out.getContext('2d');
    octx.fillStyle = '#000';
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(maskCanvas, 0, 0);
    return out.toDataURL('image/png');
  }

  async function resetMaskToAuto() {
    if (!currentMaskUrl) {
      resetMaskFromImage(null);
      return;
    }
    try {
      const auto = await loadImage(currentMaskUrl);
      resetMaskFromImage(auto);
      // 手机端按需求显示「红色区域将被打码。涂抹添加，擦除去掉。」
      setEditorStatus(t(
        document.documentElement.hasAttribute('data-mobile-ui')
          ? 'editor_ready'
          : 'editor_after_auto',
      ));
    } catch (err) {
      resetMaskFromImage(null);
      setEditorStatus(t('editor_mask_fail'), false);
    }
  }

  async function initEditor(data) {
    editorReady = false;
    currentTaskId = data.id || null;
    currentMaskUrl = data.mask_url || null;
    // 取相对路径（可能带子文件夹），重新打码时据此覆盖同一份文件
    currentOutputName = (data.processed_url || '').split('/api/files/').pop().split('?')[0] || null;

    // 这些 console.debug 在平时不可见，打开 devtools 才能看到。
    // 留着它们：如果编辑器在大图上出问题，最后一条日志就是故障点。
    console.debug('[editor] 任务数据就绪', data.id);

    if (!data.original_url) {
      setEditorStatus(t('editor_no_original'), false);
      return;
    }

    setEditorStatus(t('editor_loading'));
    try {
      const im = await loadImage(data.original_url);
      console.debug('[editor] 原图已载入', im.naturalWidth, 'x', im.naturalHeight);
      baseImage = im;

      const scale = Math.min(1, EDITOR_MAX_SIDE / Math.max(im.naturalWidth, im.naturalHeight));
      const w = Math.max(1, Math.round(im.naturalWidth * scale));
      const h = Math.max(1, Math.round(im.naturalHeight * scale));

      editorCanvas.width = w;
      editorCanvas.height = h;
      maskCanvas = document.createElement('canvas');
      maskCanvas.width = w;
      maskCanvas.height = h;
      maskCtx = maskCanvas.getContext('2d');
      overlayCanvas = document.createElement('canvas');
      overlayCanvas.width = w;
      overlayCanvas.height = h;
      overlayCtx = overlayCanvas.getContext('2d');
      console.debug('[editor] 画布就绪', w, 'x', h);

      resetMaskFromImage(null);
      console.debug('[editor] 掩膜已清空');
      editorReady = true;
      setEditorStatus(t('editor_ready'));
      await resetMaskToAuto();
      const currentItem = allResults[currentResultIndex];
      if (currentItem && currentItem.manual) {
        await restoreManualMask(currentItem);
      }
      scheduleAlign();
      console.debug('[editor] 初始化全部完成');
    } catch (err) {
      console.debug('[editor] 初始化失败', err && err.message);
      setEditorStatus('Load error: ' + err.message, false);
    }
  }

  function pointerPos(event) {
    const rect = editorCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: (event.clientX - rect.left) * (editorCanvas.width / rect.width),
      y: (event.clientY - rect.top) * (editorCanvas.height / rect.height),
    };
  }

  // 涂抹 + 闭合填充：
  // 拖动时按笔刷实时涂抹（原行为）；松开时若首尾相接（闭合），
  // 额外把圈住的区域整体填充 —— 两种画法都可用。
  let pathPoints = null;

  function closeThreshold() {
    // 首尾距离在此范围内视为闭合；笔刷大小兼作闭合容差（下限 20px）
    return Math.max(20, Number(brushSize.value) || 40);
  }

  function strokeTo(point) {
    if (!lastPoint) {
      lastPoint = point;
    }
    const size = Number(brushSize.value) || 40;
    // 擦除用 destination-out 直接抠掉 alpha；涂抹则画不透明的白
    maskCtx.globalCompositeOperation =
      brushMode === 'erase' ? 'destination-out' : 'source-over';
    maskCtx.strokeStyle = '#fff';
    maskCtx.fillStyle = '#fff';
    maskCtx.lineWidth = size;
    maskCtx.lineCap = 'round';
    maskCtx.lineJoin = 'round';

    maskCtx.beginPath();
    maskCtx.moveTo(lastPoint.x, lastPoint.y);
    maskCtx.lineTo(point.x, point.y);
    maskCtx.stroke();
    // 单点点击时 lineTo 到同一点不会留下痕迹，补一个圆
    if (lastPoint.x === point.x && lastPoint.y === point.y) {
      maskCtx.beginPath();
      maskCtx.arc(point.x, point.y, size / 2, 0, Math.PI * 2);
      maskCtx.fill();
    }
    maskCtx.globalCompositeOperation = 'source-over';
    lastPoint = point;
    renderEditor();
  }

  function fillClosedPath(points) {
    maskCtx.globalCompositeOperation =
      brushMode === 'erase' ? 'destination-out' : 'source-over';
    maskCtx.fillStyle = '#fff';
    maskCtx.beginPath();
    maskCtx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) {
      maskCtx.lineTo(points[i].x, points[i].y);
    }
    maskCtx.closePath();
    maskCtx.fill();
    maskCtx.globalCompositeOperation = 'source-over';
    renderEditor();
  }

  function isClosedPath(points) {
    if (!points || points.length < 8) return false;   // 点太少，误触/抖动
    const first = points[0];
    const last = points[points.length - 1];
    return Math.hypot(last.x - first.x, last.y - first.y) <= closeThreshold();
  }

  editorCanvas.addEventListener('pointerdown', (event) => {
    if (!editorReady) return;
    event.preventDefault();
    // 合成事件（自动化测试）下 pointerId 可能不是活跃指针，捕获会抛异常。
    // 捕获只是为了拖出画布时仍能收到事件，失败不影响涂抹本身。
    try {
      editorCanvas.setPointerCapture(event.pointerId);
    } catch (err) {
      /* 忽略 */
    }
    const p = pointerPos(event);
    if (!p) return;
    painting = true;
    lastPoint = null;
    pathPoints = [p];
    snapshotForUndo();
    strokeTo(p);
  });

  editorCanvas.addEventListener('pointermove', (event) => {
    if (!painting || !pathPoints) return;
    const p = pointerPos(event);
    if (!p) return;
    // 过滤过近的点，轨迹数组只用于闭合判定
    const prev = pathPoints[pathPoints.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) >= 2) pathPoints.push(p);
    strokeTo(p);
  });

  const endStroke = () => {
    if (!painting) return;
    painting = false;
    lastPoint = null;
    // 闭合时把圈内区域也一并填充（与涂抹同属一次操作，共用同一份撤回点）
    if (pathPoints && isClosedPath(pathPoints)) fillClosedPath(pathPoints);
    pathPoints = null;
  };
  editorCanvas.addEventListener('pointerup', endStroke);
  editorCanvas.addEventListener('pointercancel', endStroke);
  editorCanvas.addEventListener('pointerleave', () => {
    if (painting) endStroke();
  });

  brushSize.addEventListener('input', () => {
    brushSizeVal.textContent = brushSize.value;
    positionBrushCursor(lastBrushEvent);
  });

  // 笔刷光标：圆圈直径 = 笔刷大小，但要按画布"位图→屏幕"的缩放比例换算
  let lastBrushEvent = null;
  function positionBrushCursor(event) {
    if (!event) return;
    // 光标元素的定位基准是 .editor-stage（position:relative 的父级），
    // 不是画布本身 —— 画布在 stage 里是居中的，两者有偏移，
    // 之前按画布算导致圆圈总在真实指针左侧。
    const stage = editorCanvas.parentElement.getBoundingClientRect();
    const rect = editorCanvas.getBoundingClientRect();
    if (!stage.width || !rect.width) return;
    const scale = rect.width / editorCanvas.width;
    const size = Math.max(6, Number(brushSize.value) * scale);
    brushCursor.style.width = size + 'px';
    brushCursor.style.height = size + 'px';
    brushCursor.style.left = (event.clientX - stage.left) + 'px';
    brushCursor.style.top = (event.clientY - stage.top) + 'px';
  }

  editorCanvas.addEventListener('pointermove', (event) => {
    lastBrushEvent = event;
    if (!editorReady) return;
    positionBrushCursor(event);
    brushCursor.classList.remove('hidden');
  });
  editorCanvas.addEventListener('pointerleave', () => {
    brushCursor.classList.add('hidden');
  });
  editorCanvas.addEventListener('pointerdown', (event) => {
    lastBrushEvent = event;
  });

  function selectTool(mode) {
    brushMode = mode;
    toolPaint.classList.toggle('active', mode === 'paint');
    toolErase.classList.toggle('active', mode === 'erase');
  }
  toolPaint.addEventListener('click', () => selectTool('paint'));
  toolErase.addEventListener('click', () => selectTool('erase'));

  editorResetAuto.addEventListener('click', resetMaskToAuto);
  editorClear.addEventListener('click', () => {
    resetMaskFromImage(null);
    setEditorStatus(t('editor_cleared'));
  });

  editorApply.addEventListener('click', async () => {
    if (!editorReady || !currentTaskId) return;
    const key = currentKey();
    if (!key) {
      setStatus(t('need_key'), 'bad');
      return;
    }

    editorBlock.classList.add('editor-busy');
    setEditorStatus(t('editor_applying'));
    try {
      const resp = await fetch('/api/remask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': key },
        body: JSON.stringify({
          id: currentTaskId,
          mask: exportMask(),
          output_name: currentOutputName,
          mode: document.querySelector('input[name="mode"]:checked').value,
          intensity: Number(intensity.value),
          color: solidColor.value,
          feather: Number(feather.value),
        }),
      });

      if (!resp.ok) {
        let detail = 'HTTP ' + resp.status;
        try {
          const body = await resp.json();
          if (body && body.detail) detail = body.detail;
        } catch (err) { /* 忽略解析失败 */ }
        throw new Error(detail);
      }

      const data = await resp.json();
      // remask 覆盖同一输出文件，加时间戳防止 WebView/浏览器用缓存旧图
      const bust = data.processed_url + (data.processed_url.includes('?') ? '&' : '?') + 'r=' + Date.now();
      processedImg.src = bust;
      downloadBtn.href = bust;
      rememberManualResult(data.processed_url, Number(data.masked_pixels) || 0);
      setEditorStatus(
        '已按你的遮罩重新打码，覆盖 ' + Number(data.masked_pixels).toLocaleString() + ' 个像素。'
      );
      setStatus(t('remask_ok'), 'ok');
    } catch (err) {
      setEditorStatus(t('remask_fail_with') + err.message, false);
      setStatus(t('remask_fail'), 'bad');
    } finally {
      editorBlock.classList.remove('editor-busy');
    }
  });


  // ------------------------------------------------------------ 状态提示
  function setStatus(text, kind) {
    status.textContent = '';
    if (kind === 'busy') {
      const spin = document.createElement('span');
      spin.className = 'spinner';
      status.appendChild(spin);
    }
    status.appendChild(document.createTextNode(text));
    status.className = 'status' + (kind ? ' ' + kind : '');
  }


  // -------------------------------------------------------------- 交互
  // 线条颜色：黑 / 白两个色块（不再调用系统色盘）
  function syncSwatches() {
    document.querySelectorAll('.swatch').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-color') === solidColor.value);
    });
  }
  document.querySelectorAll('.swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      solidColor.value = btn.getAttribute('data-color');
      syncSwatches();
      // 设置的保存逻辑监听的是 change 事件（与其它选项一致）：
      // 这里必须派发 change，否则线条颜色不会被记住
      solidColor.dispatchEvent(new Event('change', { bubbles: true }));
      solidColor.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  document.querySelectorAll('input[name="mode"]').forEach((radio) => {
    radio.addEventListener('change', (event) => {
      colorPickerContainer.classList.toggle('hidden', event.target.value !== 'line');
    });
  });

  // 打码方式：选中背景是一块连续移动的滑块，位置/宽度跟随目标项，
  // 快速切换时从当前位置接着走（CSS transition 可被中途打断重定向）。
  const modeRow = document.querySelector('.radio-row');
  const modeSlider = modeRow ? modeRow.querySelector('.radio-slider') : null;
  function placeModeSlider(animate) {
    if (!modeRow || !modeSlider) return;
    const checked = modeRow.querySelector('input[name="mode"]:checked');
    const target = checked ? checked.closest('.radio') : null;
    if (!target) return;
    const rowRect = modeRow.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    if (!tr.width) return;
    const x = tr.left - rowRect.left - modeRow.clientLeft;
    const y = tr.top - rowRect.top - modeRow.clientTop;
    const act = (getComputedStyle(target).getPropertyValue('--act') || '').trim();
    if (!animate) modeSlider.classList.add('no-anim');
    modeSlider.style.width = tr.width + 'px';
    modeSlider.style.height = tr.height + 'px';
    modeSlider.style.transform = 'translate(' + x + 'px, ' + y + 'px)';
    if (act) modeSlider.style.backgroundColor = act;
    if (!animate) {
      void modeSlider.offsetWidth;
      requestAnimationFrame(() => modeSlider.classList.remove('no-anim'));
    }
  }
  if (modeRow && modeSlider) {
    modeRow.addEventListener('change', (event) => {
      if (event.target && event.target.name === 'mode') placeModeSlider(true);
    });
    let modeRaf = null;
    const queueModePlace = () => {
      if (modeRaf) return;
      modeRaf = requestAnimationFrame(() => {
        modeRaf = null;
        placeModeSlider(false);
      });
    };
    window.addEventListener('resize', queueModePlace);
    if (window.ResizeObserver) new ResizeObserver(queueModePlace).observe(modeRow);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueModePlace);
    document.addEventListener('i18n:changed', queueModePlace);
    placeModeSlider(false);
  }

  intensity.addEventListener('input', (event) => {
    intensityVal.textContent = event.target.value;
  });

  padding.addEventListener('input', (event) => {
    paddingVal.textContent = event.target.value;
  });

  maskInset.addEventListener('input', (event) => {
    maskInsetVal.textContent = event.target.value;
  });

  feather.addEventListener('input', (event) => {
    featherVal.textContent = event.target.value;
  });

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInput.click();
    }
  });

  // ---- 拖拽智能识别：文件或文件夹（递归遍历子目录）----
  function entryToFile(entry) {
    return new Promise((resolve, reject) => {
      entry.file(resolve, reject);
    });
  }

  function readAllEntries(reader) {
    return new Promise((resolve, reject) => {
      const out = [];
      const step = () => {
        reader.readEntries((batch) => {
          if (batch.length === 0) { resolve(out); return; }
          out.push(...batch);
          step();                       // 必须反复调用直到返回空，否则只拿到前几个
        }, reject);
      };
      step();
    });
  }

  async function walkDirectory(dirEntry, prefix, out) {
    for (const child of await readAllEntries(dirEntry.createReader())) {
      if (child.isFile) {
        try {
          out.push({ file: await entryToFile(child), folder: prefix });
        } catch (err) { /* 单个文件读不出就跳过 */ }
      } else if (child.isDirectory) {
        await walkDirectory(child, prefix || child.name, out);
      }
    }
  }

  async function collectFromDataTransfer(dataTransfer) {
    const picked = [];
    let folderName = null;
    const rawItems = Array.from(dataTransfer.items || []);
    const entries = [];
    for (const item of rawItems) {
      const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
      if (entry) entries.push(entry);
      else {
        const f = item.getAsFile();
        if (f) picked.push({ file: f, folder: null });
      }
    }
    for (const entry of entries) {
      if (entry.isFile) {
        try { picked.push({ file: await entryToFile(entry), folder: null }); }
        catch (err) { /* 忽略 */ }
      } else if (entry.isDirectory) {
        if (!folderName) folderName = entry.name;
        await walkDirectory(entry, entry.name, picked);
      }
    }
    return { picked: picked.filter((p) => /\.(jpe?g|png|webp)$/i.test(p.file.name)), folderName };
  }

  ['dragenter', 'dragover'].forEach((name) => {
    dropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dropzone.classList.add('dragging');
    });
  });
  ['dragleave', 'dragend'].forEach((name) => {
    dropzone.addEventListener(name, () => dropzone.classList.remove('dragging'));
  });
  dropzone.addEventListener('drop', async (event) => {
    event.preventDefault();
    dropzone.classList.remove('dragging');
    const { picked } = await collectFromDataTransfer(event.dataTransfer);
    if (picked.length === 0) {
      setStatus(t('drop_no_images'), 'error');
      return;
    }
    // 每个文件带着自己所属的顶层文件夹名 —— 同时拖多个文件夹时
    // 各归各的 output/<文件夹名>/，不再全部挤进第一个的名字里
    handleUpload(picked);
  });

  fileInput.addEventListener('change', (event) => {
    const files = Array.from(event.target.files || []);
    if (files.length > 0) handleUpload(files.map((f) => ({ file: f, folder: null })));
  });

  // ------------------------------------------------ 批量下载全部打码结果
  function relFromUrl(url) {
    return (url || '').split('/api/files/').pop().split('?')[0];
  }

  function triggerDownload(url, name) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  downloadAllBtn.addEventListener('click', () => {
    const items = allResults.filter((r) => r.data && r.data.processed_url);
    if (!items.length) {
      // 还没有任何成功结果：直接给出提示
      setStatus(t('download_all_none'), 'bad');
      flashButton(t('download_all_none'), true);
      if (window.AndroidSaver && window.AndroidSaver.notify) window.AndroidSaver.notify(t('download_all_none'));
      return;
    }

    // 同名原图（如两张 IMG_001.jpg）的保存名会重复，自动追加序号避免互相覆盖
    const usedNames = new Map();
    const uniqueName = (base) => {
      const count = (usedNames.get(base) || 0) + 1;
      usedNames.set(base, count);
      if (count === 1) return base;
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : '';
      return stem + '(' + count + ')' + ext;
    };

    if (window.AndroidSaver && typeof window.AndroidSaver.save === 'function') {
      // 手机 App：走 JS 桥逐张同步保存到相册，精确统计成败
      let ok = 0;
      const fails = [];
      items.forEach(({ data, file }) => {
        try {
          const rel = relFromUrl(data.processed_url);
          const name = uniqueName('censored_' + (data.filename || (file && file.name) || 'image.png'));
          const r = window.AndroidSaver.save(rel, name);
          if (r === 'OK') ok += 1;
          else fails.push((data.filename || '图片') + '：' + r);
        } catch (err) {
          fails.push((data.filename || '图片') + '：' + (err && err.message ? err.message : '保存异常'));
        }
      });
      let msg;
      if (fails.length) {
        msg = t('download_all_partial', { ok: ok, fail: fails.length }) + '  ' + fails.slice(0, 2).join('；');
        setStatus(msg, 'bad');
      } else {
        msg = t('download_all_done', { n: ok });
        setStatus(msg, 'ok');
      }
      // 反馈给到点击处：按钮文字临时变为结果 + 系统 Toast 全局弹出
      flashButton(msg, fails.length > 0);
      if (window.AndroidSaver.notify) window.AndroidSaver.notify(msg);
    } else {
      // 桌面浏览器：逐个触发浏览器下载，文件名带原名区分
      items.forEach(({ data, file }, i) => {
        const name = uniqueName('censored_' + (data.filename || (file && file.name) || 'image.png'));
        setTimeout(() => triggerDownload(data.processed_url, name), i * 200);
      });
      const msg = t('download_all_started', { n: items.length });
      setStatus(msg, 'ok');
      flashButton(msg, false);
    }
  });

  // 按钮内联反馈：文字临时换成结果，2.5 秒后复原（失败态变红）
  let flashTimer = null;
  function flashButton(msg, isError) {
    if (flashTimer) clearTimeout(flashTimer);
    downloadAllBtn.textContent = msg.length > 24 ? msg.slice(0, 24) + '…' : msg;
    downloadAllBtn.classList.toggle('flash-error', isError);
    flashTimer = setTimeout(() => {
      downloadAllBtn.textContent = t('download_all');
      downloadAllBtn.classList.remove('flash-error');
      flashTimer = null;
    }, 2500);
  }

  // 下一张：跳到批量队列中的下一条结果，循环往复，方便逐张编辑；
  // 从最后一张绕回第一张时给出额外提示。
  // 反馈直接写在按钮上（系统 Toast 有排队延迟，不用于此处的及时反馈）。
  let nextFlashTimer = null;
  editorNextBtn.addEventListener('click', () => {
    if (allResults.length < 2) {
      setStatus(t('next_image_single'), 'bad');
      return;
    }
    const wrapped = currentResultIndex === allResults.length - 1;
    const idx = (currentResultIndex + 1 + allResults.length) % allResults.length;
    const item = allResults[idx];
    displayResult(item.data, item.file);
    editorBlock.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const params = {
      i: idx + 1,
      n: allResults.length,
      name: item.data.filename || (item.file && item.file.name) || '',
    };
    const msg = wrapped
      ? t('next_image_wrap', params)
      : t('next_image_pos', params);
    setStatus(msg, 'ok');
    // 按钮文字即点即显"第 i / n 张"，1.2 秒后复原
    if (nextFlashTimer) clearTimeout(nextFlashTimer);
    editorNextBtn.textContent = wrapped
      ? t('next_image_flash_wrap')
      : t('next_image_flash', { i: idx + 1, n: allResults.length });
    nextFlashTimer = setTimeout(() => {
      editorNextBtn.textContent = t('next_image');
      nextFlashTimer = null;
    }, 1200);
  });

  // 打开页面时自动填写本机 API Key（等价于自动点一次"一键填写"）。
  // 桌面窗口 / 手机 App / 本机浏览器：填入成功后隐藏整排密钥控件；
  // --------------------------------------------------- 每张图的手动结果状态
  // 手动重新打码后，除了更新页面显示，还必须写回结果列表 —— 否则切换到别的
  // 图片再切回来（或"下载全部"）时用的仍是自动检测的旧结果，手动修改会丢失。
  function rememberManualResult(processedUrl, maskedPixels) {
    const item = allResults[currentResultIndex];
    if (!item || !processedUrl) return;
    item.manual = {
      // 保存遮罩画布本身（透明底 + 白色遮罩的 alpha PNG），恢复时可直接
      // drawImage；exportMask 输出的是黑底图（给后端用），不能混用
      mask: maskCanvas.toDataURL('image/png'),
      processedUrl: processedUrl,
      maskedPixels: maskedPixels,
    };
    item.data.processed_url = processedUrl;
    item.data.masked_pixels = maskedPixels;
  }

  /** 切回某张图时恢复它此前的手动遮罩（覆盖自动遮罩） */
  async function restoreManualMask(item) {
    if (!item || !item.manual || !item.manual.mask || !editorReady) return;
    try {
      const img = await loadImage(item.manual.mask);
      maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
      maskCtx.drawImage(img, 0, 0, maskCanvas.width, maskCanvas.height);
      renderEditor();
      setEditorStatus(t('editor_manual_restored'));
    } catch (err) {
      console.debug('[editor] 手动遮罩恢复失败', err && err.message);
    }
  }

  // ------------------------------------------------------- 结果文本（可重渲染）
  // 状态标签、摘要说明、检测明细都是按当前语言生成的动态文本；
  // 用户切换语言时需要就地重渲染（不重新请求接口）。
  let lastResultData = null;

  function renderResultTexts(data) {
    const censored = data.blur_count > 0;
    blurLabel.textContent = censored ? t('tag_censored') : t('result_none');
    blurLabel.className = 'pill ' + (censored ? 'bad' : 'ok');

    const decisions = data.decisions || [];
    // 检出了"规则范围内"的部位、但按当前策略判定为无需遮挡 —— 这类最可能是
    // 用户眼里的"漏检"，必须显式提示，否则用户只会觉得"没识别到"。
    // in_scope 由后端按当前打码规则给出，规则外的部位（如 pixiv 规则下的臀部）
    // 不算漏检，不该提示。
    const skippedSensitive = decisions.filter(
      (d) => !d.censored && d.in_scope === true
    );

    if (censored) {
      summaryInfo.textContent = t('summary_detected', {
        d: data.detections.length,
        b: data.blur_count,
      });
    } else {
      summaryInfo.textContent = t('summary_none');
    }
    if (skippedSensitive.length > 0) {
      summaryInfo.textContent += t('summary_skipped', { n: skippedSensitive.length });
    }

    // 轮廓贴合生效时，把"省下来多少面积"明确告诉用户
    const contoured = decisions.filter((d) => d.censored && d.shape === 'contour');
    if (contoured.length > 0) {
      const avg =
        contoured.reduce((sum, d) => sum + (Number(d.mask_ratio) || 0), 0) /
        contoured.length;
      summaryInfo.textContent += t('summary_contour', { pct: Math.round(avg * 100) });
    }

    renderDecisions(decisions);
  }

  // 语言切换：重渲染当前结果的动态文本，并重新对齐结果列（文案变长会改变
  // 左栏标题区高度，图片位置需要随之更新）
  document.addEventListener('i18n:changed', () => {
    if (lastResultData) renderResultTexts(lastResultData);
    // 编辑器状态行也是动态文本；切换语言时重置为「就绪」提示
    if (editorReady) setEditorStatus(t('editor_ready'));
    scheduleAlign();
  });

  // ---------------------------------------------------------------- 结果列对齐
  // 需求：右侧「打码结果」标题与图片整体下移，图片顶部与左侧手动遮罩的
  // 图片顶部平行。左栏高度随提示文字/工具栏变化，用脚本测量后设置
  // margin-top（每次先清零再算，避免累积漂移）。
  function alignResultToEditor() {
    const compare = document.querySelector('.compare');
    const figure = compare ? compare.querySelector('.result-col figure') : null;
    const canvas = document.getElementById('editorCanvas');
    const img = document.getElementById('processedImg');
    const stage = canvas ? canvas.parentElement : null;
    const imgwrap = img ? img.parentElement : null;
    const editorCell = document.querySelector('.editor-cell');
    const resultCol = document.querySelector('.result-col');
    if (!compare || !figure || !canvas || !img || !stage || !imgwrap || !editorCell || !resultCol) return;

    const panel = document.getElementById('editorPanel');
    // 先复位，避免重复计算累积漂移
    figure.style.marginTop = '';
    if (!panel || panel.classList.contains('hidden')) return;

    const natW = canvas.width || 0;
    const natH = canvas.height || 0;
    if (natW < 2 || natH < 2) return;

    // 两侧图框都按同一份可用空间与同一原始宽高比算出完全相同的显示尺寸，
    // 外框直接贴合图片（无内边距/边框），因此不会有黑边空隙，尺寸也严格一致。
    const cols = getComputedStyle(compare).gridTemplateColumns.split(' ').filter(Boolean);
    const availW = Math.max(80, Math.floor(Math.min(editorCell.clientWidth, resultCol.clientWidth)));
    const availH = Math.max(80, Math.floor(window.innerHeight * 0.64));
    const scale = Math.min(availW / natW, availH / natH);
    const w = Math.max(24, Math.round(natW * scale));
    const h = Math.max(24, Math.round(natH * scale));

    stage.style.width = w + 'px';
    stage.style.height = h + 'px';
    imgwrap.style.width = w + 'px';
    imgwrap.style.height = h + 'px';
    [canvas, img].forEach((el) => {
      el.style.width = w + 'px';
      el.style.height = h + 'px';
      el.style.maxWidth = 'none';
      el.style.maxHeight = 'none';
    });

    // 窄屏（手机端）单列上下排列，只统一尺寸，不做左右垂直对齐
    if (cols.length < 2) return;
    const cvr = canvas.getBoundingClientRect();
    const ivr = img.getBoundingClientRect();
    if (cvr.width < 10 || cvr.height < 10) return;
    // 右侧图片顶部与左侧画布顶部对齐（用图片本身的位置，不含任何外框）
    const delta = Math.round(cvr.top - ivr.top);
    if (delta > 0) figure.style.marginTop = delta + 'px';
  }

  let alignRaf = null;
  function scheduleAlign() {
    if (alignRaf) return;
    alignRaf = requestAnimationFrame(() => {
      alignRaf = null;
      alignResultToEditor();
    });
  }
  processedImg.addEventListener('load', scheduleAlign);
  window.addEventListener('resize', scheduleAlign);
  // 语言切换、字体加载、提示文字换行等都会改变左栏高度 —— 用尺寸观察器
  // 兜底，保证结果图始终与画布等大且顶部平行。
  const stageEl = document.querySelector('.editor-stage');
  if (stageEl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => scheduleAlign()).observe(stageEl);
  }

  // ---------------------------------------------------------- 打开输出文件夹
  const openOutputBtn = $('openOutputBtn');
  if (openOutputBtn) {
    openOutputBtn.addEventListener('click', async () => {
      try {
        const resp = await fetch('/api/open-output', {
          method: 'POST',
          headers: { 'X-API-KEY': currentKey() },
        });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
      } catch (err) {
        setStatus(t('open_output_fail') + err.message, 'error');
      }
    });
  }

  // 远程访问等失败场景保持可见，按钮作为手动入口。失败静默——状态栏不吵。
  window.addEventListener('load', () => {
    if (!apiKeyInput.value) fillKeyFromServer(true);
  });

  resetBtn.addEventListener('click', () => {
    lastResultData = null;          // 清空后不再重渲染旧结果的文本
    results.classList.add('hidden');
    batchPanel.classList.add('hidden');
    fileInput.value = '';
    processedImg.removeAttribute('src');
    fileNameDisplay.textContent = '';
    summaryInfo.textContent = '';
    scoresContainer.textContent = '';
    decisionsContainer.textContent = '';
    decisionsEmpty.classList.remove('hidden');
    decisionsEmpty.textContent =
      '模型检出的每一个部位及其处置结果。若某个位置该遮没遮，这里会写明原因（比如「分数低于门槛」），据此调整上方灵敏度即可。';
    queueList.textContent = '';

    // 清掉编辑器状态，避免把上一张图的遮罩用在新图上
    editorReady = false;
    currentTaskId = null;
    currentMaskUrl = null;
    currentOutputName = null;
    editorPanel.classList.add('hidden');
    undoStack.length = 0;
    redoStack.length = 0;
    updateHistoryButtons();
    baseImage = null;
    if (ectx && editorCanvas.width) {
      ectx.clearRect(0, 0, editorCanvas.width, editorCanvas.height);
    }
    setEditorStatus(t('editor_idle'));
    allResults = [];
    currentResultIndex = -1;
    setStatus(t('status_ready'), '');
  });


  // ---------------------------------------------------------- 上传与处理
  async function handleUpload(entries) {
    // entries: [{ file, folder }]，folder 为顶层文件夹名（点击多选时为 null）
    if (!entries || entries.length === 0) return;

    if (!currentKey()) {
      setStatus(t('need_key'), 'error');
      apiKeyInput.focus();
      return;
    }

    let files = Array.from(entries);
    if (files.length > MAX_FILES_PER_RUN) {
      files = files.slice(0, MAX_FILES_PER_RUN);
      setStatus(t('too_many_files', { n: MAX_FILES_PER_RUN }), 'error');
    }

    allResults = [];
    currentResultIndex = -1;
    queueList.textContent = '';
    batchPanel.classList.remove('hidden');
    results.classList.add('hidden');
    queueCount.textContent = files.length + ' ' + t('files_unit');

    const items = files.map((file, index) => {
      const el = document.createElement('div');
      el.className = 'queue-item';
      el.id = 'queue-item-' + index;

      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = t('pending');
      el.appendChild(tag);

      queueList.appendChild(el);
      return { el: el, tag: tag };
    });

    const mode = document.querySelector('input[name="mode"]:checked').value;
    const color = solidColor.value;
    const sensValue = sensitivity.value;
    const paddingValue = padding.value;
    const shapeValue = shapeMask.value;
    const featherValue = feather.value;

    for (let i = 0; i < files.length; i += 1) {
      const { file, folder } = files[i];
      const slot = items[i];

      slot.tag.textContent = t('processing');
      setStatus(t('processing_n', { i: i + 1, total: files.length, name: file.name }), 'busy');

      const formData = new FormData();
      formData.append('file', file);
      formData.append('mode', mode);
      formData.append('intensity', intensity.value);
      formData.append('color', color);
      formData.append('sensitivity', sensValue);
      formData.append('mask_inset', maskInset.value);
      formData.append('padding', paddingValue);
      formData.append('shape_mask', shapeValue === 'shape' ? '1' : '0');
      formData.append('feather', featherValue);
      if (folder) formData.append('subfolder', folder);
      formData.append('ruleset', ruleset.value);

      try {
        let response;
        // 文件夹批处理是逐张发请求，偶发 429 就退避重试，
        // 别让第 31 张因为限流直接标成失败。
        for (let attempt = 0; ; attempt += 1) {
          response = await fetch('/api/process', {
            method: 'POST',
            headers: { 'X-API-KEY': currentKey() },
            body: formData
          });
          if (response.status !== 429 || attempt >= 3) break;
          const wait = 4000 * (attempt + 1);
          setStatus(t('rate_limit_retry', { sec: Math.round(wait / 1000), attempt: attempt + 1 }), 'busy');
          await new Promise((r) => setTimeout(r, wait));
        }

        if (!response.ok) {
          throw new Error(await describeError(response));
        }

        const data = await response.json();
        allResults.push({ data: data, file: file });

        slot.el.classList.add('ready');
        slot.el.textContent = '';
        const thumb = document.createElement('img');
        thumb.src = data.processed_url;
        thumb.alt = '';
        slot.el.appendChild(thumb);

        const tag = document.createElement('span');
        tag.className = 'tag ok';
        tag.textContent = data.blur_count > 0 ? t('tag_censored') : t('tag_clean');
        slot.el.appendChild(tag);

        slot.el.addEventListener('click', () => displayResult(data, file));

        if (i === 0) displayResult(data, file);
      } catch (error) {
        slot.el.textContent = '';
        const tag = document.createElement('span');
        tag.className = 'tag bad';
        const reason = (error && error.message) ? String(error.message) : '';
        // 手机端没有控制台：失败原因直接写在卡片上，截个图就能反馈
        tag.textContent = reason ? ('失败: ' + reason.slice(0, 80)) : t('tag_failed');
        tag.title = reason;
        slot.el.appendChild(tag);
        setStatus(reason || t('tag_failed'), 'bad');
        console.error('process failed', error);
      }
    }

    setStatus(t('batch_done', { ok: allResults.length, total: files.length }), 'ok');
  }

  async function describeError(response) {
    let detail = '';
    try {
      const body = await response.json();
      if (body && body.detail) {
        detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
      }
    } catch (error) {
      detail = '';
    }
    if (response.status === 403) return t('error_403');
    if (response.status === 413) return detail || t('error_413');
    if (response.status === 429) return t('error_429');
    return (response.status + ' ' + (detail || response.statusText)).trim();
  }


  // ------------------------------------------------------------ 结果展示
  function displayResult(data, originalFile) {
    lastResultData = data;
    results.classList.remove('hidden');
    results.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    // 记录当前结果在批量队列中的位置，供"下一张"按钮跳转
    currentResultIndex = allResults.findIndex((r) => r.data.id === data.id);

    fileNameDisplay.textContent = originalFile.name;
    setStatus(t('analysis_done'), 'ok');

    // 原图预览：直接用服务端签发的地址，而不是把整个文件转成 data URL。
    // data URL 会把文件体积放大 1.37 倍并在内存里同时持有字符串与位图，
    // 大图时与编辑器自己的图片加载叠加，曾把 headless 渲染进程压崩。

    skeleton.classList.remove('hidden');
    processedImg.style.opacity = '0';
    blurOverlay.style.opacity = '0';

    const probe = new Image();
    probe.onload = () => {
      processedImg.src = probe.src;
      processedImg.style.opacity = '1';
      skeleton.classList.add('hidden');
      blurOverlay.style.opacity = data.blur_count > 0 ? '1' : '0';
      scheduleAlign();
    };
    probe.onerror = () => {
      skeleton.classList.add('hidden');
      setStatus(t('result_img_fail'), 'error');
    };
    probe.src = data.processed_url;
    downloadBtn.href = data.processed_url;
    downloadBtn.setAttribute('download', 'censored_' + originalFile.name);

    renderScores(data.scores);
    renderResultTexts(data);

    // 载入手动编辑所需的原图与自动遮罩
    editorPanel.classList.remove('hidden');
    initEditor(data);
  }

  // 逐个检测框的处置结果。这一块是专门为"我明明看到有，为什么没遮住"
  // 这类排查需求加的：既显示已打码的，也显示被策略跳过的以及跳过原因。
  function renderDecisions(decisions) {
    decisionsContainer.textContent = '';
    const list = decisions || [];

    if (list.length === 0) {
      decisionsEmpty.classList.remove('hidden');
      decisionsEmpty.textContent = t('decisions_none');
      return;
    }

    decisionsEmpty.classList.add('hidden');

    list.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'decision ' + (item.censored ? 'censored' : 'skipped');

      const label = document.createElement('span');
      label.className = 'dlabel';
      label.textContent = tLabel(item.label);

      const score = document.createElement('span');
      score.className = 'dscore';
      score.textContent = (Number(item.score) * 100).toFixed(0) + '%';

      const reason = document.createElement('span');
      reason.className = 'dreason';
      reason.textContent = explainReason(item.reason);

      row.appendChild(label);
      row.appendChild(score);

      if (item.censored) {
        const shape = document.createElement('span');
        shape.className = 'dshape';
        const pct =
          typeof item.mask_ratio === 'number'
            ? Math.round(item.mask_ratio * 100) + '%'
            : '';
        shape.textContent =
          (item.shape === 'contour' ? t('shape_contour_short') : t('shape_rect_short')) + ' ' + pct;
        row.appendChild(shape);
      }

      row.appendChild(reason);
      decisionsContainer.appendChild(row);
    });
  }

  function renderScores(scores) {
    scoresContainer.textContent = '';
    if (!scores || scores.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = t('scores_empty');
      scoresContainer.appendChild(empty);
      return;
    }

    scores.slice().sort((a, b) => b.score - a.score).forEach((entry) => {
      const pct = (entry.score * 100).toFixed(1);

      const row = document.createElement('div');
      row.className = 'score-row';

      const head = document.createElement('div');
      head.className = 'score-head';

      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = tLabel(entry.label);

      const value = document.createElement('span');
      value.textContent = pct + '%';

      head.appendChild(name);
      head.appendChild(value);

      const bar = document.createElement('div');
      bar.className = 'score-bar';

      const fill = document.createElement('div');
      fill.className = 'score-fill ' + scoreClass(entry.label);
      fill.style.width = Math.max(1, Math.min(100, Number(pct))) + '%';

      bar.appendChild(fill);
      row.appendChild(head);
      row.appendChild(bar);
      scoresContainer.appendChild(row);
    });
  }

  function scoreClass(label) {
    const name = String(label).toLowerCase();
    if (name === 'normal' || name === 'neutral' || name === 'drawings') return 'f-safe';
    if (name === 'sexy') return 'f-warn';
    if (name === 'porn' || name === 'hentai' || name === 'nsfw' || name === 'unsafe') return 'f-bad';
    return 'f-other';
  }

  // 初始化完成标记。写在最后一行，意味着上面所有元素查找与事件绑定都成功了。
  // 用途：在浏览器控制台执行 document.documentElement.dataset.appReady
  // 可快速判断"页面能打开但点不动"到底是脚本没执行，还是脚本执行了但逻辑有问题。
  // ============================================================ 桌面端设置 / 更新 / 窗口壳
  const BRIDGE = () => (window.pywebview && window.pywebview.api) || null;
  const THEME_KEY = 'nsfw_theme_v1';
  const AUTO_UPDATE_KEY = 'nsfw_auto_update_v1';

  // ------------------------------------------------------------ 主题（深色/浅色）
  const darkModeSwitch = $('darkModeSwitch');
  let currentTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';

  function syncThemeSwitch() {
    if (darkModeSwitch) darkModeSwitch.checked = currentTheme === 'dark';
  }
  function applyTheme(theme, persist) {
    currentTheme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', currentTheme);
    if (persist) {
      try { localStorage.setItem(THEME_KEY, currentTheme); } catch (e) {}
    }
    syncThemeSwitch();
    const b = BRIDGE();
    if (b && b.set_window_theme) {
      try { b.set_window_theme(currentTheme === 'dark'); } catch (e) {}
    }
  }
  syncThemeSwitch();
  if (darkModeSwitch) {
    darkModeSwitch.addEventListener('change', () => {
      applyTheme(darkModeSwitch.checked ? 'dark' : 'light', true);
    });
  }
  if (window.matchMedia) {
    const schemeMq = window.matchMedia('(prefers-color-scheme: light)');
    const onSchemeChange = () => {
      let saved = null;
      try { saved = localStorage.getItem(THEME_KEY); } catch (e) {}
      if (saved !== 'dark' && saved !== 'light') applyTheme(schemeMq.matches ? 'light' : 'dark', false);
    };
    if (schemeMq.addEventListener) schemeMq.addEventListener('change', onSchemeChange);
    else if (schemeMq.addListener) schemeMq.addListener(onSchemeChange);
  }

  // ------------------------------------------------------------ 服务连接（本机 API Key）
  const serviceDot = $('serviceDot');
  const serviceStateText = $('serviceStateText');
  const serviceDesc = $('serviceDesc');
  const checkServiceBtn = $('checkServiceBtn');
  let serviceState = 'idle';

  function renderServiceUI() {
    if (!serviceStateText || !serviceDot) return;
    serviceDot.classList.remove('connected', 'failed');
    if (serviceState === 'connected') {
      serviceDot.classList.add('connected');
      serviceStateText.textContent = t('service_connected');
      if (serviceDesc) serviceDesc.textContent = t('service_desc_connected');
    } else if (serviceState === 'failed') {
      serviceDot.classList.add('failed');
      serviceStateText.textContent = t('service_disconnected');
      if (serviceDesc) serviceDesc.textContent = t('service_desc_failed');
    } else if (serviceState === 'checking') {
      serviceStateText.textContent = t('service_checking');
      if (serviceDesc) serviceDesc.textContent = t('service_desc_idle');
    } else {
      serviceStateText.textContent = t('service_unchecked');
      if (serviceDesc) serviceDesc.textContent = t('service_desc_idle');
    }
  }
  function markServiceConnected() { serviceState = 'connected'; renderServiceUI(); }
  function markServiceDisconnected() { serviceState = 'failed'; renderServiceUI(); }

  async function runServiceCheck(silent) {
    if (!checkServiceBtn) return false;
    if (!silent) {
      serviceState = 'checking';
      renderServiceUI();
      checkServiceBtn.disabled = true;
    }
    let ok = false;
    try {
      const resp = await fetch('/api/local-key', { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      if (!data.api_key) throw new Error('empty key');
      apiKeyInput.value = data.api_key;
      syncStoredKey(currentKey());
      markServiceConnected();
      ok = true;
      if (!silent) setStatus(t('key_filled'), 'ok');
    } catch (err) {
      if (silent) {
        // 静默检查失败不打扰（可能只是页面还在初始化）；仅在已有 key 时视为已连接
        if (currentKey()) markServiceConnected();
      } else {
        markServiceDisconnected();
        setStatus(t('key_fill_fail') + err.message, 'error');
      }
    } finally {
      if (!silent) checkServiceBtn.disabled = false;
    }
    return ok;
  }
  if (checkServiceBtn) {
    checkServiceBtn.addEventListener('click', () => runServiceCheck(false));
  }

  // ------------------------------------------------------------ 设置弹窗开合
  const settingsOverlay = $('settingsOverlay');
  const settingsBtn = $('settingsBtn');
  const settingsCloseBtn = $('settingsCloseBtn');

  function isSettingsOpen() {
    return !!(settingsOverlay && !settingsOverlay.classList.contains('hidden'));
  }
  function openSettings() {
    if (!settingsOverlay) return;
    settingsOverlay.classList.remove('hidden');
    document.body.classList.add('modal-open');
    if (settingsBtn) settingsBtn.setAttribute('aria-expanded', 'true');
    refreshRuntimeSettings();
    if (currentKey()) {
      // 打开设置时静默核对一次本机密钥（不覆盖状态为失败）
      runServiceCheck(true);
    } else {
      renderServiceUI();
    }
    setTimeout(() => { if (settingsCloseBtn) settingsCloseBtn.focus(); }, 30);
  }
  function closeSettings() {
    if (!settingsOverlay) return;
    settingsOverlay.classList.add('hidden');
    document.body.classList.remove('modal-open');
    if (settingsBtn) {
      settingsBtn.setAttribute('aria-expanded', 'false');
      settingsBtn.focus();
    }
  }
  if (settingsBtn) settingsBtn.addEventListener('click', openSettings);
  if (settingsCloseBtn) settingsCloseBtn.addEventListener('click', closeSettings);
  if (settingsOverlay) {
    settingsOverlay.addEventListener('mousedown', (e) => {
      if (e.target === settingsOverlay) closeSettings();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isSettingsOpen()) {
      if (document.querySelector('.tree-select.open')) return; // 先关下拉菜单
      closeSettings();
    }
  });

  // ------------------------------------------------------------ GitHub 跳转
  const githubBtn = $('githubBtn');
  if (githubBtn) {
    githubBtn.addEventListener('click', () => {
      const b = BRIDGE();
      if (b && b.open_github) {
        try { b.open_github(); return; } catch (e) {}
      }
      // Android WebView：通过原生桥用系统浏览器打开项目主页
      if (window.AndroidShell && window.AndroidShell.openGithub) {
        try { window.AndroidShell.openGithub(); return; } catch (e) {}
      }
      window.open('https://github.com/yumng666/NSFW-Mask', '_blank', 'noopener');
    });
  }

  // ------------------------------------------------------------ 推理设置（显卡 / 模型）
  const deviceControl = $('deviceControl');
  const modelControl = $('modelControl');
  const gpuHint = $('gpuHint');
  const modelHint = $('modelHint');
  const engineStatusMsg = $('engineStatusMsg');
  const currentVersionText = $('currentVersionText');
  let runtimeStateData = null;
  let runtimeBusy = false;

  function renderRuntimeSettings() {
    const st = runtimeStateData;
    if (!st) return;
    if (currentVersionText && st.version) currentVersionText.textContent = 'v' + st.version;
    if (deviceControl) {
      Array.prototype.forEach.call(deviceControl.querySelectorAll('.seg-btn'), (btn) => {
        const isOn = btn.getAttribute('data-device') === st.device;
        btn.classList.toggle('active', isOn);
        btn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
        btn.disabled = runtimeBusy || (btn.getAttribute('data-device') === 'gpu' && !st.gpu_available);
      });
    }
    if (modelControl) {
      Array.prototype.forEach.call(modelControl.querySelectorAll('.seg-btn'), (btn) => {
        const isOn = btn.getAttribute('data-model') === st.model;
        btn.classList.toggle('active', isOn);
        btn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
        btn.disabled = runtimeBusy || (btn.getAttribute('data-model') === '640m' && !st.model_640m_available);
      });
    }
    if (gpuHint) {
      let hint;
      let warn = false;
      if (!st.gpu_available) {
        hint = t('gpu_unavailable_hint');
        warn = true;
      } else {
        hint = st.device === 'gpu' ? t('gpu_hint_gpu') : t('gpu_hint_cpu');
      }
      gpuHint.textContent = hint;
      gpuHint.classList.toggle('warn', warn);
    }
    if (modelHint) {
      let hint;
      let warn = false;
      if (st.model === '640m' && !st.model_640m_available) {
        hint = t('model_unavailable_hint');
        warn = true;
      } else {
        hint = st.model === '640m' ? t('model_hint_640m') : t('model_hint_320n');
      }
      modelHint.textContent = hint;
      modelHint.classList.toggle('warn', warn);
    }
  }

  async function refreshRuntimeSettings() {
    try {
      const resp = await fetch('/api/runtime-settings', { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      runtimeStateData = await resp.json();
      renderRuntimeSettings();
    } catch (err) {
      if (engineStatusMsg) {
        engineStatusMsg.textContent = t('runtime_load_failed');
        engineStatusMsg.classList.add('warn');
      }
    }
  }

  function segChooseName(choice) {
    if (choice.model) return t(choice.model === '640m' ? 'model_640m' : 'model_320n');
    return t(choice.device === 'gpu' ? 'gpu_accel' : 'cpu_only');
  }

  async function changeRuntime(choice) {
    if (runtimeBusy || !runtimeStateData) return;
    runtimeBusy = true;
    if (engineStatusMsg) {
      engineStatusMsg.classList.remove('warn');
      engineStatusMsg.textContent = t('switching_engine');
    }
    renderRuntimeSettings();
    try {
      if (!currentKey()) await runServiceCheck(true);
      const resp = await fetch('/api/runtime-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': currentKey() },
        body: JSON.stringify(choice),
      });
      if (!resp.ok) {
        let data = null;
        try { data = await resp.json(); } catch (e) {}
        const detail = (data && data.detail) || {};
        const code = detail.code || '';
        let msg = detail.message || ('HTTP ' + resp.status);
        if (code === 'gpu_unavailable') msg = t('gpu_unavailable_hint');
        else if (code === 'model_unavailable') msg = t('model_unavailable_hint');
        throw new Error(msg);
      }
      runtimeStateData = await resp.json();
      runtimeBusy = false;
      renderRuntimeSettings();
      if (engineStatusMsg) {
        engineStatusMsg.classList.remove('warn');
        engineStatusMsg.textContent = t('switch_done', { name: segChooseName(choice) });
      }
    } catch (err) {
      runtimeBusy = false;
      renderRuntimeSettings();
      if (engineStatusMsg) {
        engineStatusMsg.textContent = t('switch_failed') + '：' + (err.message || '');
        engineStatusMsg.classList.add('warn');
      }
    }
  }
  if (deviceControl) {
    deviceControl.addEventListener('click', (e) => {
      const btn = e.target.closest ? e.target.closest('.seg-btn') : null;
      if (!btn || btn.disabled || runtimeBusy || !runtimeStateData) return;
      const dev = btn.getAttribute('data-device');
      if (dev === runtimeStateData.device) return;
      changeRuntime({ device: dev });
    });
  }
  if (modelControl) {
    modelControl.addEventListener('click', (e) => {
      const btn = e.target.closest ? e.target.closest('.seg-btn') : null;
      if (!btn || btn.disabled || runtimeBusy || !runtimeStateData) return;
      const model = btn.getAttribute('data-model');
      if (model === runtimeStateData.model) return;
      changeRuntime({ model: model });
    });
  }

  // ------------------------------------------------------------ 检查更新 / 更新提示窗
  const autoUpdateSwitch = $('autoUpdateSwitch');
  const checkUpdateBtn = $('checkUpdateBtn');
  const updateCheckMsg = $('updateCheckMsg');
  const updateToast = $('updateToast');
  const updateVersionText = $('updateVersionText');
  const updateNotes = $('updateNotes');
  const updateProgressWrap = $('updateProgressWrap');
  const updateProgressFill = $('updateProgressFill');
  const updateProgressText = $('updateProgressText');
  const updateError = $('updateError');
  const updateCancelBtn = $('updateCancelBtn');
  const updateNowBtn = $('updateNowBtn');

  let pendingUpdate = null;
  let updateBusy = false;
  let updateClosing = false;
  let updatePollTimer = null;
  let updateCheckBusy = false;

  if (autoUpdateSwitch) {
    let autoOn = true;
    try { autoOn = localStorage.getItem(AUTO_UPDATE_KEY) !== '0'; } catch (e) {}
    autoUpdateSwitch.checked = autoOn;
    autoUpdateSwitch.addEventListener('change', () => {
      try { localStorage.setItem(AUTO_UPDATE_KEY, autoUpdateSwitch.checked ? '1' : '0'); } catch (e) {}
    });
  }

  function setUpdateCheckMessage(text, warn) {
    if (!updateCheckMsg) return;
    updateCheckMsg.textContent = text || '';
    updateCheckMsg.classList.toggle('warn', !!warn);
  }

  function showUpdateToast(data) {
    pendingUpdate = data;
    if (!updateToast) return;
    if (updateVersionText) updateVersionText.textContent = 'v' + (data.latest || '');
    if (updateNotes) updateNotes.textContent = data.notes || '';
    if (updateError) { updateError.classList.add('hidden'); updateError.textContent = ''; }
    if (updateProgressWrap) updateProgressWrap.classList.add('hidden');
    if (updateNowBtn) {
      updateNowBtn.disabled = false;
      updateNowBtn.textContent = t('update_now');
    }
    if (updateCancelBtn) updateCancelBtn.disabled = false;
    updateToast.classList.remove('hidden');
  }

  function hideUpdateToast() {
    if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; }
    if (updateToast) updateToast.classList.add('hidden');
  }

  async function checkForUpdate(manual) {
    if (manual) {
      if (updateCheckBusy) return null;
      updateCheckBusy = true;
      if (checkUpdateBtn) { checkUpdateBtn.disabled = true; checkUpdateBtn.textContent = t('checking_update'); }
      setUpdateCheckMessage(t('checking_update'), false);
    }
    try {
      const resp = await fetch('/api/update/check' + (manual ? '?force=true' : ''), { cache: 'no-store' });
      let data = null;
      try { data = await resp.json(); } catch (e) {}
      if (!resp.ok) {
        const detail = data && data.detail;
        throw new Error((detail && detail.message) || ('HTTP ' + resp.status));
      }
      if (data && data.current && currentVersionText) currentVersionText.textContent = 'v' + data.current;
      if (data && data.has_update && data.asset && data.asset.name) {
        showUpdateToast(data);
        if (manual) setUpdateCheckMessage(t('update_found_msg', { version: data.latest }), false);
      } else if (data && data.has_update) {
        if (manual) setUpdateCheckMessage(t('update_no_asset'), true);
      } else if (manual) {
        setUpdateCheckMessage(t('up_to_date'), false);
      }
      return data;
    } catch (err) {
      if (manual) {
        setUpdateCheckMessage(t('update_check_failed') + '：' + (err.message || ''), true);
      }
      return null;
    } finally {
      if (manual) {
        updateCheckBusy = false;
        if (checkUpdateBtn) { checkUpdateBtn.disabled = false; checkUpdateBtn.textContent = t('check_update'); }
      }
    }
  }

  async function beginUpdate() {
    if (updateBusy || !pendingUpdate) return;
    updateBusy = true;
    updateClosing = false;   // 重试更新（例如上次未授予安装权限）时允许再次触发“关闭并安装”
    if (updateError) { updateError.classList.add('hidden'); updateError.textContent = ''; }
    if (updateCancelBtn) updateCancelBtn.disabled = true;
    if (updateNowBtn) {
      updateNowBtn.disabled = true;
      updateNowBtn.textContent = t('update_downloading');
    }
    if (updateProgressWrap) updateProgressWrap.classList.remove('hidden');
    if (updateProgressFill) updateProgressFill.style.width = '0%';
    if (updateProgressText) updateProgressText.textContent = '0%';
    try {
      if (!currentKey()) await runServiceCheck(true);
      if (!currentKey()) throw new Error(t('need_key'));
      const resp = await fetch('/api/update/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': currentKey() },
        body: JSON.stringify({ version: pendingUpdate.latest }),
      });
      let data = null;
      try { data = await resp.json(); } catch (e) {}
      if (!resp.ok) {
        const detail = data && data.detail;
        throw new Error((detail && detail.message) || ('HTTP ' + resp.status));
      }
      startUpdatePolling();
    } catch (err) {
      updateFailed(err.message || '');
    }
  }

  function updateFailed(message) {
    updateBusy = false;
    if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; }
    if (updateError) {
      updateError.textContent = t('update_failed') + (message ? '：' + message : '');
      updateError.classList.remove('hidden');
    }
    if (updateNowBtn) {
      updateNowBtn.disabled = false;
      updateNowBtn.textContent = t('update_now');
    }
    if (updateCancelBtn) updateCancelBtn.disabled = false;
    if (updateProgressWrap) updateProgressWrap.classList.add('hidden');
  }

  function startUpdatePolling() {
    if (updatePollTimer) clearInterval(updatePollTimer);
    const tick = async () => {
      try {
        const resp = await fetch('/api/update/status', { cache: 'no-store' });
        if (!resp.ok) return;
        const st = await resp.json();
        if (!st || !st.state) return;
        if (st.state === 'downloading') {
          const total = Number(st.total) || 0;
          const got = Number(st.received) || 0;
          let pct = Number(st.progress) || 0;
          if (total > 0) pct = Math.max(0, Math.min(100, Math.round(got * 100 / total)));
          if (updateProgressFill) updateProgressFill.style.width = Math.max(2, pct) + '%';
          if (updateProgressText) {
            updateProgressText.textContent = total > 0
              ? pct + '% · ' + (got / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB'
              : (got / 1048576).toFixed(1) + ' MB';
          }
        } else if (st.state === 'launching' || st.state === 'restarting') {
          if (updateProgressFill) updateProgressFill.style.width = '100%';
          if (updateProgressText) updateProgressText.textContent = t('update_restarting');
          if (updateNowBtn) updateNowBtn.textContent = t('update_restarting_btn');
          if (st.state === 'restarting' && !updateClosing) {
            updateClosing = true;
            const b = BRIDGE();
            if (b && b.close_window) {
              try { b.close_window(); } catch (e) {}
            } else if (window.AndroidShell && window.AndroidShell.closeForUpdate) {
              // Android：关闭界面并交由系统安装器覆盖更新
              try { window.AndroidShell.closeForUpdate(); } catch (e) {}
            }
          }
        } else if (st.state === 'error') {
          updateFailed(st.message || '');
        }
      } catch (err) { /* 瞬时网络抖动，继续下一轮 */ }
    };
    updatePollTimer = setInterval(tick, 450);
    tick();
  }

  if (checkUpdateBtn) checkUpdateBtn.addEventListener('click', () => checkForUpdate(true));
  if (updateCancelBtn) {
    updateCancelBtn.addEventListener('click', () => {
      if (updateBusy) return;
      pendingUpdate = null;
      hideUpdateToast();
    });
  }
  if (updateNowBtn) updateNowBtn.addEventListener('click', beginUpdate);

  document.addEventListener('i18n:changed', () => {
    renderServiceUI();
    if (runtimeStateData) renderRuntimeSettings();
    if (pendingUpdate && updateNowBtn && !updateBusy) updateNowBtn.textContent = t('update_now');
    if (pendingUpdate && !updateBusy && updateCheckMsg && updateCheckMsg.textContent) {
      // 手动检查结果文案随语言刷新
      if (updateCheckMsg.classList.contains('warn')) setUpdateCheckMessage('', false);
    }
  });

  // ------------------------------------------------------------ 自制窗口标题栏（拖动 / 缩放 / 按钮）
  const windowTitlebar = $('windowTitlebar');
  function initWindowChrome() {
    if (!windowTitlebar) return;
    const rootEl = document.documentElement;
    const getBridge = () => BRIDGE();
    const MIN_W = 960;
    const MIN_H = 640;

    async function refreshWindowState() {
      const b = getBridge();
      if (!b || !b.get_window_state) return;
      try {
        const st = await b.get_window_state();
        rootEl.classList.toggle('maximized', !!(st && st.maximized));
      } catch (e) {}
    }

    window.addEventListener('pywebviewready', () => {
      refreshWindowState();
      const b = getBridge();
      if (b && b.set_window_theme) {
        try { b.set_window_theme(currentTheme === 'dark'); } catch (e) {}
      }
    });
    window.addEventListener('resize', () => {
      if (window.__winResizeTimer) clearTimeout(window.__winResizeTimer);
      window.__winResizeTimer = setTimeout(refreshWindowState, 140);
    });

    const minBtn = $('winMinBtn');
    const maxBtn = $('winMaxBtn');
    const closeBtn = $('winCloseBtn');
    if (minBtn) minBtn.addEventListener('click', () => {
      const b = getBridge();
      if (b && b.minimize_window) { try { b.minimize_window(); } catch (e) {} }
    });
    if (maxBtn) maxBtn.addEventListener('click', async () => {
      const b = getBridge();
      if (!b || !b.toggle_maximize_window) return;
      try {
        const st = await b.toggle_maximize_window();
        rootEl.classList.toggle('maximized', !!(st && st.maximized));
      } catch (e) {}
    });
    if (closeBtn) closeBtn.addEventListener('click', () => {
      const b = getBridge();
      if (b && b.close_window) { try { b.close_window(); } catch (e) {} }
    });

    // 拖动标题栏
    const dragEl = $('titleDragRegion');
    if (dragEl) {
      let drag = null;
      let raf = null;
      const sendMove = (x, y) => {
        const b = getBridge();
        if (!b) return;
        if (window.pywebview && window.pywebview._jsApiCallback) {
          try {
            window.pywebview._jsApiCallback('pywebviewMoveWindow', [x, y], 'move');
            return;
          } catch (e) {}
        }
        if (b.move_window) { try { b.move_window(x, y); } catch (e) {} }
      };
      dragEl.addEventListener('dblclick', (e) => {
        if (e.target.closest && e.target.closest('.wt-btn')) return;
        if (maxBtn) maxBtn.click();
      });
      dragEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest && e.target.closest('.wt-btn')) return;
        const b = getBridge();
        if (!b || !b.get_window_state) return;
        e.preventDefault();
        try { dragEl.setPointerCapture(e.pointerId); } catch (err) {}
        if (rootEl.classList.contains('maximized')) {
          // 最大化时拖动：先还原窗口，再以鼠标在标题栏中的横向比例定位并继续拖动
          drag = {
            pending: true,
            ratioX: e.clientX / Math.max(1, window.innerWidth),
            topOffset: e.clientY,
            last: e,
          };
          b.restore_window().then((st) => {
            if (!drag || !st) return;
            const le = drag.last || e;
            const nx = Math.round(le.screenX - drag.ratioX * st.width);
            const ny = Math.round(le.screenY - drag.topOffset);
            drag.pending = false;
            drag.offX = le.screenX - nx;
            drag.offY = le.screenY - ny;
            rootEl.classList.remove('maximized');
            sendMove(nx, ny);
          }).catch(() => { drag = null; });
        } else {
          // 偏移 = 光标相对窗口左上角的距离（clientX/Y）；拖动时 新窗口左上 = screenX - clientX
          drag = { offX: e.clientX, offY: e.clientY, last: e };
        }
      });
      dragEl.addEventListener('pointermove', (e) => {
        if (!drag) return;
        drag.last = e;
        if (drag.pending) return;
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = null;
          if (!drag || drag.pending) return;
          const le = drag.last;
          sendMove(Math.round(le.screenX - drag.offX), Math.round(le.screenY - drag.offY));
        });
      });
      const endDrag = (e) => {
        if (!drag) return;
        drag = null;
        try { dragEl.releasePointerCapture(e.pointerId); } catch (err) {}
        setTimeout(refreshWindowState, 120);
      };
      dragEl.addEventListener('pointerup', endDrag);
      dragEl.addEventListener('pointercancel', endDrag);
    }

    // 四边 / 四角拖拽缩放
    Array.prototype.forEach.call(document.querySelectorAll('.win-resize'), (handle) => {
      let rz = null;
      let raf = null;
      handle.addEventListener('pointerdown', async (e) => {
        if (e.button !== 0) return;
        const b = getBridge();
        if (!b || !b.get_window_state) return;
        let st = null;
        try { st = await b.get_window_state(); } catch (err) { return; }
        if (!st || st.maximized) return;
        e.preventDefault();
        try { handle.setPointerCapture(e.pointerId); } catch (err) {}
        rz = {
          edge: handle.getAttribute('data-edge') || '',
          startX: e.screenX,
          startY: e.screenY,
          startW: st.width,
          startH: st.height,
          last: e,
        };
      });
      handle.addEventListener('pointermove', (e) => {
        if (!rz) return;
        rz.last = e;
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = null;
          if (!rz) return;
          const b = getBridge();
          if (!b || !b.resize_window) return;
          const dx = rz.last.screenX - rz.startX;
          const dy = rz.last.screenY - rz.startY;
          let w = rz.startW;
          let h = rz.startH;
          let fromLeft = false;
          let fromTop = false;
          if (rz.edge.indexOf('e') >= 0) w = Math.max(MIN_W, rz.startW + dx);
          if (rz.edge.indexOf('w') >= 0) { w = Math.max(MIN_W, rz.startW - dx); fromLeft = true; }
          if (rz.edge.indexOf('s') >= 0) h = Math.max(MIN_H, rz.startH + dy);
          if (rz.edge.indexOf('n') >= 0) { h = Math.max(MIN_H, rz.startH - dy); fromTop = true; }
          try { b.resize_window(Math.round(w), Math.round(h), fromLeft, fromTop); } catch (err) {}
        });
      });
      const endResize = (e) => {
        if (!rz) return;
        rz = null;
        try { handle.releasePointerCapture(e.pointerId); } catch (err) {}
      };
      handle.addEventListener('pointerup', endResize);
      handle.addEventListener('pointercancel', endResize);
    });

    refreshWindowState();
  }
  initWindowChrome();

  // 页面就绪后读取一次运行时设置（版本号 / 可用选项），并做首次自动检查更新
  refreshRuntimeSettings();
  window.addEventListener('load', () => {
    setTimeout(() => {
      if (autoUpdateSwitch && autoUpdateSwitch.checked) checkForUpdate(false);
    }, 1400);
  });

  document.documentElement.dataset.appReady = 'true';
})();
