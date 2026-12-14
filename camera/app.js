(function () {
  window.__camBooted = true;

  // Enforce HTTPS except on local development hosts
  if (
    location.protocol === 'http:' &&
    !['localhost', '127.0.0.1'].includes(location.hostname)
  ) {
    location.replace('https:' + location.href.slice(5));
    return;
  }

  function safeGet(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function safeSet(key, val) {
    try { localStorage.setItem(key, val); } catch { /* storage blocked */ }
  }

  const DEFAULT_CFG = {
    filters: [
      { name: 'NATURAL', color: '#dddddd', saturate: 1,    contrast: 1,    brightness: 1,    sepia: 0   },
      { name: 'ONYX',    color: '#777777', saturate: 0,    contrast: 1.25, brightness: 0.95, sepia: 0   },
      { name: 'SILVER',  color: '#bbbbbb', saturate: 0,    contrast: 0.95, brightness: 1.1,  sepia: 0   },
      { name: 'WARM',    color: '#c8793f', saturate: 1.15, contrast: 1,    brightness: 1.02, sepia: 0.3 },
      { name: 'VIVID',   color: '#d0453a', saturate: 1.5,  contrast: 1.1,  brightness: 1,    sepia: 0   },
      { name: 'FADE',    color: '#8a9a8c', saturate: 0.7,  contrast: 0.85, brightness: 1.1,  sepia: 0.1 }
    ],
    zoomPresets: [0.5, 1, 2, 5],
    maxPinchZoom: 8,
    zoomDurationMs: 300,
    image: {
      originalQuality: 0.92,
      displayMaxEdge: 2048,
      displayQuality: 0.85,
      thumbMaxEdge: 400,
      thumbQuality: 0.78
    },
    maxUploadRawMB: 32
  };

  const CFG = (window.CameraConfig && Array.isArray(window.CameraConfig.filters))
    ? window.CameraConfig
    : DEFAULT_CFG;
  const FILTERS = CFG.filters;
  const PRESETS = CFG.zoomPresets;
  const $ = (id) => document.getElementById(id);

  const cam = $('cam');
  const view = $('view');
  const xfade = $('xfade');
  const zTrack = $('z-track');
  const zPill = $('z-pill');
  const msgEl = $('msg');
  const toastEl = $('toast');
  const zoomBadge = $('zoom-badge');
  const focusRing = $('focus-ring');
  const shotBtn = $('shot');
  const flashBtn = $('flash');
  const modeBtn = $('mode');
  const thumbInner = $('thumb-inner');
  const netPill = $('net-pill');
  const recPill = $('rec-pill');
  const enhPill = $('enh-pill');
  const gpsPill = $('gps-pill');
  const upPill = $('up-pill');
  const uploadRing = $('upload-ring');
  const RING_LEN = 138.23;
  // Shared auth + upload layer (core.js, uploader.js). The camera still works without it.
  const RT = (window.RT && window.RT.Uploader) ? window.RT : null;

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const reducedMotion = () => motionQuery.matches;

  // App state
  let filterIdx = 0;
  let facing = 'environment';
  let activeLens = 'main';
  let videoMode = false;
  let torchOn = false;
  let enhanceOn = safeGet('cam_enhance') === '1';
  let gpsOn = safeGet('cam_gps') === '1';
  let localOwnerName = safeGet('cam_copyright_name') || '';
  let gpsCache = null;                         // last good fix { latitude, longitude, accuracy, ts }
  let gpsStatus = { kind: 'idle', text: '' };  // idle | busy | ok | cache | error
  let ringTimer = 0;

  let stream = null;
  let videoTrack = null;
  let imageCapture = null;
  let ultraDevice = null;
  let streamCaps = {};

  // Zoom state
  let targetZoom = 1;
  let currentZoom = 1;
  let hwMin = 1;
  let hwMax = 1;
  let hwStep = 0;
  let currentHw = 1;
  let digitalZoom = 1;
  let zoomAnimRaf = 0;
  let hwBusy = false;
  let pendingHw = null;

  // Capture / recording state
  let capturing = false;
  let recorder = null;
  let recTimer = 0;
  let recStartMs = 0;
  let lastCapture = null;
  let cachedDeviceStr = '';
  let toastTimer = 0;
  let focusResetTimer = 0;
  let focusHideTimer = 0;
  let xfadeTimer = 0;

  // Worker setup
  let worker = null;
  let workerOffscreen = false;
  let workerSeq = 0;
  const workerPending = new Map();

  function initWorker() {
    try {
      worker = new Worker('./processor.worker.js?v=3');
      worker.onmessage = (e) => {
        const d = e.data;
        if (d.type === 'probe') {
          workerOffscreen = !!d.offscreen;
          updateCapSummary();
          return;
        }
        const entry = workerPending.get(d.id);
        if (!entry) return;
        workerPending.delete(d.id);
        if (d.ok) entry.resolve(d);
        else entry.reject(new Error(d.error || 'Worker failed'));
      };
      worker.onerror = () => {
        for (const [, entry] of workerPending) {
          entry.reject(new Error('Image worker crashed'));
        }
        workerPending.clear();
        worker = null;
        workerOffscreen = false;
      };
      worker.postMessage({ type: 'probe' });
    } catch {
      worker = null;
      workerOffscreen = false;
    }
  }

  function callWorker(payload, transfer) {
    return new Promise((resolve, reject) => {
      if (!worker) {
        reject(new Error('Worker unavailable'));
        return;
      }
      const id = ++workerSeq;
      workerPending.set(id, { resolve, reject });
      worker.postMessage({ ...payload, id }, transfer || []);
    });
  }

  // Helpers
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function localIsoWithOffset(date) {
    const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
    const offsetMin = -date.getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    return (
      date.getFullYear() + '-' +
      pad(date.getMonth() + 1) + '-' +
      pad(date.getDate()) + 'T' +
      pad(date.getHours()) + ':' +
      pad(date.getMinutes()) + ':' +
      pad(date.getSeconds()) +
      sign + pad(offsetMin / 60) + ':' + pad(offsetMin % 60)
    );
  }

  function formatBytes(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function showToast(text, ms) {
    toastEl.textContent = text;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), ms || 2400);
  }

  function updateNetworkPill() {
    netPill.classList.toggle('hidden', navigator.onLine);
  }

  function resolveDeviceInfo() {
    const ua = navigator.userAgent || '';
    let browser = 'Browser';
    if (/CriOS\/([\d.]+)/.test(ua)) browser = 'Chrome iOS ' + RegExp.$1;
    else if (/FxiOS\/([\d.]+)/.test(ua)) browser = 'Firefox iOS ' + RegExp.$1;
    else if (/EdgA?\/([\d.]+)/.test(ua)) browser = 'Edge ' + RegExp.$1;
    else if (/Chrome\/([\d.]+)/.test(ua)) browser = 'Chrome ' + RegExp.$1;
    else if (/Version\/([\d.]+).*Safari/.test(ua)) browser = 'Safari ' + RegExp.$1;
    else if (/Firefox\/([\d.]+)/.test(ua)) browser = 'Firefox ' + RegExp.$1;

    let device = 'Device';
    if (/iPhone/.test(ua)) device = 'iPhone';
    else if (/iPad/.test(ua)) device = 'iPad';
    else if (/Android/.test(ua)) device = 'Android';
    else if (/Mac OS X/.test(ua)) device = 'Mac';
    else if (/Windows/.test(ua)) device = 'Windows';

    cachedDeviceStr = device + ' / ' + browser;

    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      navigator.userAgentData.getHighEntropyValues(['model', 'platform', 'platformVersion'])
        .then((info) => {
          const parts = [info.model || info.platform || device, browser].filter(Boolean);
          cachedDeviceStr = parts.join(' / ');
        })
        .catch(() => {});
    }
  }

  function cssFilterString(f) {
    return `saturate(${f.saturate}) contrast(${f.contrast}) brightness(${f.brightness}) sepia(${f.sepia})`;
  }

  function applyVideoTransform() {
    const sx = facing === 'user' ? -digitalZoom : digitalZoom;
    cam.style.transform = `scale(${sx}, ${digitalZoom})`;
  }

  function getZoomModeLabel() {
    if (activeLens === 'ultra') {
      return digitalZoom > 1.02 ? 'crop' : 'lens';
    }
    const usesHw = currentHw > 1.02;
    const usesDigital = digitalZoom > 1.02;
    if (usesHw && usesDigital) return 'hybrid';
    if (usesDigital) return 'crop';
    if (usesHw) return 'hardware';
    return 'lens';
  }

  function updateZoomBadge(forceShow) {
    const isDigital = digitalZoom > 1.02;
    const isPreset = PRESETS.some((p) => Math.abs(currentZoom - p) < 0.04);
    const shouldShow = forceShow || isDigital || !isPreset;
    if (!shouldShow) {
      zoomBadge.classList.add('hidden');
      return;
    }
    const num = currentZoom.toFixed(1) + 'x';
    zoomBadge.textContent = isDigital ? `${num} CROP` : num;
    zoomBadge.classList.remove('hidden');
  }

  // Filter dial setup
  function buildFilterDial() {
    const dots = $('dots');
    dots.innerHTML = '';
    FILTERS.forEach((f, i) => {
      const btn = document.createElement('button');
      btn.className = 'dot';
      btn.type = 'button';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-label', f.name);
      btn.style.setProperty('--dot-c', f.color);
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="#ffd60a" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 2l9 5v10l-9 5-9-5V7z" fill="rgba(255,214,10,0.2)"/>' +
        '<path d="M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10"/></svg>';
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        filterIdx = i;
        paintFilters();
      });
      dots.appendChild(btn);
    });

    const dial = $('dial');
    let dragStartX = null;
    dial.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      dragStartX = ev.clientX;
    });
    dial.addEventListener('pointermove', (ev) => {
      if (dragStartX === null) return;
      ev.stopPropagation();
      const dx = ev.clientX - dragStartX;
      if (Math.abs(dx) >= 38) {
        const next = Math.max(0, Math.min(FILTERS.length - 1, filterIdx + (dx < 0 ? 1 : -1)));
        if (next !== filterIdx) {
          filterIdx = next;
          paintFilters();
        }
        dragStartX = ev.clientX;
      }
    });
    dial.addEventListener('pointerup', (ev) => {
      ev.stopPropagation();
      dragStartX = null;
    });
    dial.addEventListener('pointercancel', () => {
      dragStartX = null;
    });
  }

  function paintFilters() {
    const activeFilter = videoMode ? FILTERS[0] : FILTERS[filterIdx];
    cam.style.filter = cssFilterString(activeFilter);
    $('name').textContent = FILTERS[filterIdx].name;
    document.querySelectorAll('.dot').forEach((d, i) => {
      const delta = i - filterIdx;
      d.classList.toggle('on', delta === 0);
      d.setAttribute('aria-checked', String(delta === 0));
      d.style.transform = `translate(${delta * 44}px, ${delta * delta * 6}px)`;
    });
  }

  // Zoom bar setup + sliding pill
  function buildZoomBar() {
    zTrack.querySelectorAll('.z-btn').forEach((el) => el.remove());
    PRESETS.forEach((z) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'z-btn';
      btn.dataset.z = String(z);
      btn.textContent = z < 1 ? '.5' : String(z);
      btn.addEventListener('click', () => selectPresetZoom(z));
      zTrack.appendChild(btn);
    });
  }

  function updateZoomUI(instant) {
    let matchedBtn = null;
    document.querySelectorAll('.z-btn').forEach((btn) => {
      const z = Number(btn.dataset.z);
      const isMatch = Math.abs(targetZoom - z) < 0.04;
      btn.classList.toggle('on', isMatch);
      const label = z < 1 ? '.5' : String(z);
      btn.textContent = isMatch ? label + 'x' : label;
      btn.setAttribute('aria-pressed', String(isMatch));
      if (isMatch) matchedBtn = btn;
    });

    if (!matchedBtn) {
      zPill.classList.add('dim');
      return;
    }

    zPill.classList.remove('dim');
    const shouldSkipAnim = instant || reducedMotion();
    if (shouldSkipAnim) zPill.classList.add('no-anim');
    zPill.style.width = matchedBtn.offsetWidth + 'px';
    zPill.style.transform = `translateX(${matchedBtn.offsetLeft}px)`;
    if (shouldSkipAnim) {
      void zPill.offsetWidth;
      zPill.classList.remove('no-anim');
    }
  }

  function updateCapSummary() {
    const lines = [];
    const s = videoTrack?.getSettings?.() || {};
    if (s.width && s.height) lines.push(`Stream: ${s.width} x ${s.height} px`);
    lines.push(`Still capture: ${imageCapture ? 'ImageCapture.takePhoto() + fallback' : 'Video frame capture'}`);
    lines.push(`Zoom control: ${hwMax > 1.05 ? `Hardware up to ${hwMax.toFixed(1)}x + crop` : 'Digital crop only (this browser)'}`);
    lines.push(`Focus/AE/AWB: ${streamCaps.focusMode ? streamCaps.focusMode.join(', ') : 'Auto (device managed)'}`);
    lines.push(`Ultra-wide lens: ${ultraDevice ? 'Detected' : 'Not exposed by browser'}`);
    lines.push(`Processing: ${worker ? (workerOffscreen ? 'Web Worker (OffscreenCanvas)' : 'Web Worker (buffer fallback)') : 'Main thread fallback'}`);
    $('cap-info').textContent = lines.join(' | ');
  }

  function updateStatusBadges() {
    enhPill.classList.toggle('hidden', !enhanceOn || videoMode);
    paintGpsPill();
    $('opt-enhance').setAttribute('aria-checked', String(enhanceOn));
    $('opt-gps').setAttribute('aria-checked', String(gpsOn));
  }

  function freezeCurrentFrame() {
    if (!cam.videoWidth || !cam.videoHeight || reducedMotion()) return false;
    const w = view.clientWidth;
    const h = view.clientHeight;
    if (!w || !h) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    xfade.width = Math.round(w * dpr);
    xfade.height = Math.round(h * dpr);
    const ctx = xfade.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.filter = cam.style.filter || 'none';
    const vw = cam.videoWidth;
    const vh = cam.videoHeight;
    const targetAspect = w / h;
    const srcAspect = vw / vh;
    let baseW, baseH;
    if (srcAspect > targetAspect) {
      baseH = vh;
      baseW = vh * targetAspect;
    } else {
      baseW = vw;
      baseH = vw / targetAspect;
    }
    const sw = baseW / digitalZoom;
    const sh = baseH / digitalZoom;
    const sx = (vw - sw) / 2;
    const sy = (vh - sh) / 2;
    ctx.save();
    if (facing === 'user') {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(cam, sx, sy, sw, sh, 0, 0, w, h);
    ctx.restore();
    xfade.classList.add('instant');
    xfade.style.opacity = '1';
    void xfade.offsetWidth;
    return true;
  }

  function fadeOutFrozenFrame() {
    clearTimeout(xfadeTimer);
    if (reducedMotion()) {
      xfade.style.opacity = '0';
      return;
    }
    requestAnimationFrame(() => {
      xfade.classList.remove('instant');
      xfade.style.opacity = '0';
      xfadeTimer = setTimeout(() => {
        xfade.width = 0;
        xfade.height = 0;
      }, 340);
    });
  }

  function waitForNextFrame() {
    return new Promise((resolve) => {
      if (typeof cam.requestVideoFrameCallback === 'function') {
        let done = false;
        const t = setTimeout(() => { if (!done) { done = true; resolve(); } }, 600);
        cam.requestVideoFrameCallback(() => {
          if (!done) {
            done = true;
            clearTimeout(t);
            resolve();
          }
        });
      } else {
        setTimeout(resolve, 120);
      }
    });
  }

  function applySafeHardwareZoom(val) {
    if (!videoTrack || hwMax <= 1.05) return;
    let clamped = Math.max(hwMin, Math.min(hwMax, val));
    if (hwStep > 0) {
      clamped = hwMin + Math.round((clamped - hwMin) / hwStep) * hwStep;
      clamped = Math.max(hwMin, Math.min(hwMax, clamped));
    }
    pendingHw = clamped;
    if (hwBusy) return;
    const flush = async () => {
      if (pendingHw === null || !videoTrack) return;
      const next = pendingHw;
      pendingHw = null;
      hwBusy = true;
      try {
        await videoTrack.applyConstraints({ advanced: [{ zoom: next }] });
        currentHw = next;
      } catch {
        // Ignore transient constraint rejections
      } finally {
        hwBusy = false;
        if (pendingHw !== null) flush();
      }
    };
    flush();
  }

  function splitZoom(desired) {
    if (activeLens === 'ultra') {
      return { hw: 1, digital: Math.max(1, desired / 0.5) };
    }
    if (hwMax > 1.05) {
      const hw = Math.max(hwMin, Math.min(hwMax, desired));
      const digital = Math.max(1, desired / hw);
      return { hw, digital };
    }
    return { hw: 1, digital: Math.max(1, desired) };
  }

  function animateZoomTo(desired, instant) {
    cancelAnimationFrame(zoomAnimRaf);
    const startZ = currentZoom;
    targetZoom = desired;
    updateZoomUI(instant);

    const dur = (instant || reducedMotion() || Math.abs(desired - startZ) < 0.01)
      ? 0
      : CFG.zoomDurationMs;

    if (dur === 0) {
      currentZoom = desired;
      const s = splitZoom(desired);
      digitalZoom = s.digital;
      currentHw = s.hw;
      applyVideoTransform();
      if (hwMax > 1.05 && activeLens !== 'ultra') applySafeHardwareZoom(s.hw);
      updateZoomBadge(false);
      return;
    }

    const t0 = performance.now();
    const tick = (now) => {
      const progress = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - progress, 3);
      currentZoom = startZ + (desired - startZ) * eased;
      const s = splitZoom(currentZoom);
      digitalZoom = s.digital;
      applyVideoTransform();
      if (hwMax > 1.05 && activeLens !== 'ultra') applySafeHardwareZoom(s.hw);
      updateZoomBadge(progress < 1 && digitalZoom > 1.02);

      if (progress < 1) {
        zoomAnimRaf = requestAnimationFrame(tick);
      } else {
        currentZoom = desired;
        const finalSplit = splitZoom(desired);
        digitalZoom = finalSplit.digital;
        applyVideoTransform();
        if (hwMax > 1.05 && activeLens !== 'ultra') applySafeHardwareZoom(finalSplit.hw);
        updateZoomBadge(false);
      }
    };
    zoomAnimRaf = requestAnimationFrame(tick);
  }

  async function selectPresetZoom(z) {
    if (recorder || capturing) return;
    if (z < 1) {
      if (facing === 'user' || !ultraDevice) return;
      if (activeLens !== 'ultra') {
        await startCamera({ deviceId: ultraDevice.deviceId, lens: 'ultra', initialZoom: 0.5 });
      } else {
        animateZoomTo(0.5, false);
      }
      return;
    }

    if (activeLens === 'ultra') {
      await startCamera({ lens: 'main', initialZoom: z });
      return;
    }
    animateZoomTo(z, false);
  }

  async function applyContinuousAutoControls(track, caps) {
    const advanced = {};
    if (caps.focusMode && caps.focusMode.includes('continuous')) {
      advanced.focusMode = 'continuous';
    }
    if (caps.exposureMode && caps.exposureMode.includes('continuous')) {
      advanced.exposureMode = 'continuous';
    }
    if (caps.whiteBalanceMode && caps.whiteBalanceMode.includes('continuous')) {
      advanced.whiteBalanceMode = 'continuous';
    }
    if (Object.keys(advanced).length > 0) {
      try {
        await track.applyConstraints({ advanced: [advanced] });
      } catch {
        // Not all devices accept all three simultaneously
      }
    }
  }

  async function startCamera(opts) {
    opts = opts || {};
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      msgEl.textContent = !window.isSecureContext
        ? 'This page requires HTTPS. Turn on Enforce HTTPS in your GitHub Pages settings, then reload.'
        : 'Camera API unavailable in this browser. Open this link in Chrome or Safari.';
      updateCapSummary();
      return;
    }

    const useCrossfade = !!stream;
    if (useCrossfade) freezeCurrentFrame();

    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
      videoTrack = null;
      imageCapture = null;
    }
    torchOn = false;
    flashBtn.classList.remove('on');
    flashBtn.setAttribute('aria-pressed', 'false');

    const requestedLens = opts.lens || (facing === 'user' ? 'front' : 'main');
    const desiredZoom = typeof opts.initialZoom === 'number' ? opts.initialZoom : 1;

    const sizeConstraints = {
      width: { ideal: 4096 },
      height: { ideal: 3072 }
    };

    const videoConstraints = opts.deviceId
      ? { deviceId: { exact: opts.deviceId }, ...sizeConstraints }
      : { facingMode: { ideal: facing }, ...sizeConstraints };

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: videoMode
      });
      videoTrack = stream.getVideoTracks()[0];
      cam.srcObject = stream;
      await cam.play().catch(() => {});

      activeLens = requestedLens;
      streamCaps = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};

      if (streamCaps.zoom && activeLens !== 'ultra') {
        hwMin = Number(streamCaps.zoom.min || 1);
        hwMax = Number(streamCaps.zoom.max || 1);
        hwStep = Number(streamCaps.zoom.step || 0);
      } else {
        hwMin = 1;
        hwMax = 1;
        hwStep = 0;
      }
      currentHw = 1;

      await applyContinuousAutoControls(videoTrack, streamCaps);

      if ('ImageCapture' in window) {
        try {
          imageCapture = new ImageCapture(videoTrack);
        } catch {
          imageCapture = null;
        }
      } else {
        imageCapture = null;
      }

      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        ultraDevice = devs.find(
          (d) =>
            d.kind === 'videoinput' &&
            /ultra/i.test(d.label) &&
            !/front|selfie|user/i.test(d.label)
        ) || null;
      } catch {
        ultraDevice = null;
      }

      const ultraBtn = document.querySelector('[data-z="0.5"]');
      if (ultraBtn) ultraBtn.disabled = facing === 'user' || !ultraDevice;
      flashBtn.disabled = !streamCaps.torch;

      msgEl.textContent = '';
      paintFilters();
      animateZoomTo(desiredZoom, !useCrossfade);
      updateCapSummary();

      await waitForNextFrame();
      fadeOutFrozenFrame();
    } catch (err) {
      fadeOutFrozenFrame();
      if (!window.isSecureContext) {
        msgEl.textContent = 'This page requires HTTPS. Turn on Enforce HTTPS in your GitHub Pages settings, then reload.';
      } else if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
        msgEl.textContent = 'Camera blocked. Allow camera access in your browser site settings, then reload.';
      } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
        msgEl.textContent = 'No camera was found on this device.';
      } else {
        msgEl.textContent = 'Camera unavailable (' + err.name + '). Close other camera apps and reload.';
      }
      updateCapSummary();
    }
  }

  async function handleTapToFocus(clientX, clientY) {
    if (!videoTrack || !cam.videoWidth || !cam.videoHeight) return;
    const rect = view.getBoundingClientRect();
    const rx = clientX - rect.left;
    const ry = clientY - rect.top;

    focusRing.style.left = rx + 'px';
    focusRing.style.top = ry + 'px';
    focusRing.classList.add('show');
    clearTimeout(focusHideTimer);
    focusHideTimer = setTimeout(() => focusRing.classList.remove('show'), 1100);

    const vw = cam.videoWidth;
    const vh = cam.videoHeight;
    const targetAspect = rect.width / rect.height;
    const srcAspect = vw / vh;
    let baseW, baseH;
    if (srcAspect > targetAspect) {
      baseH = vh;
      baseW = vh * targetAspect;
    } else {
      baseW = vw;
      baseH = vw / targetAspect;
    }
    const visW = baseW / digitalZoom;
    const visH = baseH / digitalZoom;
    const offsetX = (vw - visW) / 2;
    const offsetY = (vh - visH) / 2;

    let normViewX = rx / rect.width;
    if (facing === 'user') normViewX = 1 - normViewX;
    const normViewY = ry / rect.height;

    const nx = Math.max(0, Math.min(1, (offsetX + normViewX * visW) / vw));
    const ny = Math.max(0, Math.min(1, (offsetY + normViewY * visH) / vh));

    if (streamCaps.focusMode && (streamCaps.focusMode.includes('single-shot') || streamCaps.focusMode.includes('manual'))) {
      try {
        await videoTrack.applyConstraints({
          advanced: [{
            pointsOfInterest: [{ x: nx, y: ny }],
            focusMode: streamCaps.focusMode.includes('single-shot') ? 'single-shot' : 'continuous'
          }]
        });
        clearTimeout(focusResetTimer);
        if (streamCaps.focusMode.includes('continuous')) {
          focusResetTimer = setTimeout(() => {
            videoTrack?.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
          }, 2200);
        }
      } catch {
        // Hardware tap-to-focus unsupported on this device
      }
    } else if (facing === 'environment' && !streamCaps.focusMode) {
      showToast('Tap focus is managed automatically by this browser', 1800);
    }
  }

  function setupViewGestures() {
    const pointers = new Map();
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let isPinching = false;
    let downX = 0;
    let downY = 0;
    let moved = false;

    const dist = () => {
      const vals = Array.from(pointers.values());
      return Math.hypot(vals[0].x - vals[1].x, vals[0].y - vals[1].y);
    };

    view.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('#dial') || ev.target.closest('button')) return;
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      view.setPointerCapture?.(ev.pointerId);

      if (pointers.size === 1) {
        downX = ev.clientX;
        downY = ev.clientY;
        moved = false;
        isPinching = false;
      } else if (pointers.size === 2) {
        cancelAnimationFrame(zoomAnimRaf);
        pinchStartDist = dist();
        pinchStartZoom = currentZoom;
        isPinching = true;
        moved = true;
      }
    });

    view.addEventListener('pointermove', (ev) => {
      if (!pointers.has(ev.pointerId)) return;
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

      if (pointers.size === 1 && !isPinching) {
        if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 10) moved = true;
        return;
      }

      if (pointers.size === 2 && isPinching && pinchStartDist > 0) {
        const minZ = activeLens === 'ultra' ? 0.5 : 1;
        const maxZ = activeLens === 'ultra' ? 2 : CFG.maxPinchZoom;
        const next = Math.max(minZ, Math.min(maxZ, pinchStartZoom * (dist() / pinchStartDist)));
        currentZoom = next;
        targetZoom = next;
        const s = splitZoom(next);
        digitalZoom = s.digital;
        applyVideoTransform();
        if (hwMax > 1.05 && activeLens !== 'ultra') applySafeHardwareZoom(s.hw);
        updateZoomUI(true);
        updateZoomBadge(true);
      }
    });

    const endPointer = (ev) => {
      if (!pointers.has(ev.pointerId)) return;
      pointers.delete(ev.pointerId);
      if (pointers.size === 0) {
        if (!isPinching && !moved) {
          handleTapToFocus(ev.clientX, ev.clientY);
        }
        isPinching = false;
        updateZoomBadge(false);
      }
    };

    view.addEventListener('pointerup', endPointer);
    view.addEventListener('pointercancel', endPointer);
  }

  // ---------------------------------------------------------------------
  // Location fix: quick low-power try, precise retry, then the cached fix
  // ---------------------------------------------------------------------
  const GPS_CFG = Object.assign({
    quickTimeoutMs: 10000,
    quickMaxAgeMs: 300000,
    preciseTimeoutMs: 20000,
    cacheMaxAgeMs: 10800000
  }, CFG.gps || {});

  const GPS_TEXT = {
    unsupported: 'This browser cannot provide a location.',
    insecure: 'Location needs a secure (HTTPS) page.',
    denied: 'Location is blocked for this site. Allow it in your browser settings (iPhone: Settings > Privacy & Security > Location Services > Safari Websites. Android: Chrome > Site settings > Location), then switch Save location on again.',
    unavailable: 'No location could be found (no signal, or location services are off). Photos are saved without location.',
    timeout: 'Finding your location took too long. Photos are saved without location until a fix works.'
  };
  const GPS_TOAST = {
    unsupported: 'Location is not supported here. Photo saved without it.',
    insecure: 'Location needs HTTPS. Photo saved without it.',
    denied: 'Location is blocked. Allow it in browser settings.',
    unavailable: 'No location found. Photo saved without it.',
    timeout: 'Location timed out. Photo saved without it.'
  };
  const GPS_NOTE = {
    unsupported: 'Not saved: location unsupported',
    insecure: 'Not saved: needs HTTPS',
    denied: 'Not saved: location blocked',
    unavailable: 'Not saved: location unavailable',
    timeout: 'Not saved: location timed out'
  };

  function ageText(ms) {
    const m = Math.max(1, Math.round(ms / 60000));
    return m < 60 ? m + ' min' : (m / 60).toFixed(1).replace(/\.0$/, '') + ' h';
  }

  function loadGpsCache() {
    try {
      const c = JSON.parse(safeGet('cam_gps_cache') || 'null');
      if (c && isFinite(c.latitude) && isFinite(c.longitude) && c.ts) gpsCache = c;
    } catch {
      gpsCache = null;
    }
  }

  function rememberFix(pos) {
    gpsCache = {
      latitude: Number(pos.coords.latitude.toFixed(6)),
      longitude: Number(pos.coords.longitude.toFixed(6)),
      accuracy: Math.round(pos.coords.accuracy || 0),
      ts: Date.now()
    };
    safeSet('cam_gps_cache', JSON.stringify(gpsCache));
  }

  function geoOnce(opts) {
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ ok: true, pos }),
        (err) => resolve({ ok: false, code: err && err.code }),
        opts
      );
    });
  }

  let gpsInflight = null;
  function getLocationFix() {
    if (gpsInflight) return gpsInflight;
    gpsInflight = (async () => {
      if (!navigator.geolocation) return { ok: false, reason: 'unsupported' };
      if (!window.isSecureContext) return { ok: false, reason: 'insecure' };
      try {
        if (navigator.permissions && navigator.permissions.query) {
          const p = await navigator.permissions.query({ name: 'geolocation' });
          if (p.state === 'denied') return { ok: false, reason: 'denied' };
        }
      } catch { /* Permissions API does not cover geolocation here */ }

      let r = await geoOnce({
        enableHighAccuracy: false,
        timeout: GPS_CFG.quickTimeoutMs,
        maximumAge: GPS_CFG.quickMaxAgeMs
      });
      if (!r.ok && r.code === 1) return { ok: false, reason: 'denied' };
      if (!r.ok) {
        r = await geoOnce({ enableHighAccuracy: true, timeout: GPS_CFG.preciseTimeoutMs, maximumAge: 0 });
        if (!r.ok && r.code === 1) return { ok: false, reason: 'denied' };
      }
      if (r.ok) {
        rememberFix(r.pos);
        return {
          ok: true,
          source: 'fresh',
          latitude: gpsCache.latitude,
          longitude: gpsCache.longitude,
          accuracy: gpsCache.accuracy
        };
      }
      const reason = r.code === 3 ? 'timeout' : 'unavailable';
      if (gpsCache && Date.now() - gpsCache.ts <= GPS_CFG.cacheMaxAgeMs) {
        return {
          ok: true,
          source: 'cache',
          latitude: gpsCache.latitude,
          longitude: gpsCache.longitude,
          accuracy: gpsCache.accuracy,
          ageMs: Date.now() - gpsCache.ts,
          reason
        };
      }
      return { ok: false, reason };
    })().finally(() => { gpsInflight = null; });
    return gpsInflight;
  }

  function paintGpsPill() {
    gpsPill.classList.toggle('hidden', !gpsOn);
    const err = gpsStatus.kind === 'error';
    gpsPill.textContent = err ? 'GPS ERR' : gpsStatus.kind === 'busy' ? 'GPS...' : 'GPS';
    gpsPill.classList.toggle('pill-warn', err);
    gpsPill.classList.toggle('pill-subtle', !err);
  }

  function setGpsStatus(kind, text) {
    gpsStatus = { kind, text: text || '' };
    const line = $('gps-status');
    line.textContent = text || '';
    line.classList.toggle('hidden', !text);
    line.classList.toggle('ok', kind === 'ok');
    line.classList.toggle('warn', kind === 'cache' || kind === 'busy');
    line.classList.toggle('err', kind === 'error');
    paintGpsPill();
  }

  function fixToStatus(fix) {
    if (fix.ok && fix.source === 'fresh') {
      setGpsStatus('ok', fix.accuracy ? 'Location ready (accuracy about ' + fix.accuracy + ' m).' : 'Location ready.');
    } else if (fix.ok) {
      setGpsStatus('cache', 'Using your last known location (' + ageText(fix.ageMs) + ' old) because a fresh fix was not available.');
    } else if (fix.reason !== 'off') {
      setGpsStatus('error', GPS_TEXT[fix.reason] || 'Location failed.');
    }
  }

  function warmGps() {
    if (!gpsOn) return;
    setGpsStatus('busy', 'Finding your location...');
    getLocationFix().then((fix) => {
      fixToStatus(fix);
      if (!fix.ok && fix.reason === 'denied') {
        gpsOn = false;
        safeSet('cam_gps', '0');
        updateStatusBadges();
      }
    });
  }

  function startCaptureGps() {
    if (!gpsOn) return Promise.resolve({ ok: false, reason: 'off' });
    setGpsStatus('busy', 'Finding your location...');
    return getLocationFix().then((fix) => {
      fixToStatus(fix);
      return fix;
    });
  }

  // Applies the settled GPS result to the capture; returns the metadata patch for the upload.
  function finishGps(cap, fix) {
    const m = cap.metadata;
    const patch = fix.ok
      ? { latitude: fix.latitude, longitude: fix.longitude }
      : { latitude: '', longitude: '' };
    m.latitude = patch.latitude;
    m.longitude = patch.longitude;
    if (fix.ok) {
      m.gpsNote = fix.source === 'cache' ? 'last known fix, ' + ageText(fix.ageMs) + ' old' : '';
      if (fix.source === 'cache') showToast('Using last known location (' + ageText(fix.ageMs) + ' old)', 3000);
    } else {
      m.gpsNote = fix.reason === 'off' ? '' : (GPS_NOTE[fix.reason] || 'Not saved');
      if (fix.reason !== 'off') showToast(GPS_TOAST[fix.reason] || 'Location failed. Photo saved without it.', 3800);
    }
    return patch;
  }

  // ---------------------------------------------------------------------
  // Account, upload queue and the progress ring on the thumbnail
  // ---------------------------------------------------------------------
  function ownerLabel() {
    const typed = localOwnerName.trim();
    if (typed) return typed;
    const u = RT ? RT.Auth.user() : null;
    return u ? u.name : '';
  }

  function paintRing(s) {
    clearTimeout(ringTimer);
    uploadRing.classList.remove('wait', 'err', 'fade', 'spin');
    let p = 0;
    switch (s && s.status) {
      case 'uploading': p = Math.max(0.05, s.progress || 0); break;
      case 'queued': p = 0.22; uploadRing.classList.add('spin'); break;
      case 'waiting-auth': p = 0.3; uploadRing.classList.add('wait'); break;
      case 'failed': p = 1; uploadRing.classList.add('err'); break;
      case 'done':
        p = 1;
        ringTimer = setTimeout(() => {
          uploadRing.classList.add('fade');
          ringTimer = setTimeout(() => {
            uploadRing.style.transition = 'none';
            uploadRing.style.strokeDashoffset = String(RING_LEN);
            uploadRing.classList.remove('fade');
            void uploadRing.getBoundingClientRect();
            uploadRing.style.transition = '';
          }, 600);
        }, 800);
        break;
      default: p = 0;
    }
    uploadRing.style.strokeDashoffset = String(RING_LEN * (1 - p));
  }

  function renderUploadLine() {
    const el = $('preview-upload');
    el.classList.remove('ok', 'warn', 'err');
    if (!lastCapture) { el.textContent = ''; return; }
    if (lastCapture.kind !== 'photo') {
      el.textContent = 'Videos stay on this phone. Save or share them from here.';
      return;
    }
    const u = lastCapture.upload || { status: 'local' };
    let text = 'Saved on this phone only.';
    if (u.status === 'uploading') {
      text = 'Uploading ' + Math.round((u.progress || 0) * 100) + '%';
    } else if (u.status === 'queued') {
      text = u.error ? 'Upload failed, will retry: ' + u.error : 'Queued for upload.';
      if (u.error) el.classList.add('warn');
    } else if (u.status === 'waiting-auth') {
      text = 'Waiting for sign-in. ' + (u.error || '');
      el.classList.add('warn');
    } else if (u.status === 'failed') {
      text = 'Not uploaded: ' + (u.error || 'unknown error');
      el.classList.add('err');
    } else if (u.status === 'done') {
      text = 'Uploaded. Members only until you make it public in the gallery.';
      el.classList.add('ok');
    }
    el.textContent = text;
  }

  function onUploadEvent(ev) {
    if (ev && ev.id && lastCapture && lastCapture.kind === 'photo' && lastCapture.metadata.id === ev.id) {
      lastCapture.upload = ev.status === 'gone' ? { status: 'local' } : ev;
      paintRing(lastCapture.upload);
      renderUploadLine();
    }
    updateUploadUi();
  }

  function updateUploadUi() {
    if (!RT) return;
    const s = RT.Uploader.summary();
    let pill = '';
    let warn = false;
    if (s.configured) {
      if (s.failed) { pill = 'UP ERR'; warn = true; }
      else if (s.waitingAuth) { pill = 'SIGN IN'; warn = true; }
      else if (s.pending) pill = 'UP ' + s.pending;
    }
    upPill.textContent = pill;
    upPill.classList.toggle('hidden', !pill);
    upPill.classList.toggle('pill-up-err', warn);
    upPill.classList.toggle('pill-subtle', !warn);

    let text;
    if (!s.configured) {
      text = 'Uploads are not set up yet. Add googleClientId and appsScriptUrl to config.js.';
    } else if (!s.pending && !s.failed) {
      text = 'Nothing waiting. New photos upload automatically.';
    } else {
      const parts = [];
      if (s.pending) parts.push(s.pending + ' waiting' + (s.uploading ? ' (' + s.uploading + ' uploading)' : ''));
      if (s.failed) parts.push(s.failed + ' could not upload');
      text = parts.join(', ') + '.';
      if (s.waitingAuth) text += ' Sign in to continue.';
      if (s.lastError) text += ' ' + s.lastError;
    }
    $('upload-status').textContent = text;
    $('btn-upload-retry').classList.toggle('hidden', !((s.pending && !s.uploading) || s.failed));
    $('btn-upload-discard').classList.toggle('hidden', !s.failed);
  }

  function renderAccount(user) {
    if (!RT) return;
    const row = $('account-row');
    const slot = $('gsi-slot');
    const note = $('account-note');
    if (!RT.Auth.isConfigured()) {
      row.classList.add('hidden');
      slot.textContent = '';
      note.textContent = 'Sign-in is not set up yet. Add googleClientId to config.js.';
      return;
    }
    if (user) {
      row.classList.remove('hidden');
      const av = $('account-avatar');
      av.style.backgroundImage = user.picture ? 'url(' + JSON.stringify(user.picture) + ')' : 'none';
      av.textContent = user.picture ? '' : (user.name || '?').charAt(0).toUpperCase();
      $('account-name').textContent = user.name;
      $('account-email').textContent = user.email;
    } else {
      row.classList.add('hidden');
    }
    if (!user || user.expired) {
      note.textContent = user
        ? 'Session expired. Sign in again to keep uploading.'
        : 'Sign in with Google to upload. Photos start as members only.';
      if (!slot.firstChild) RT.Auth.mountButton(slot);
    } else {
      slot.textContent = '';
      note.textContent = 'Photos upload automatically and start as members only.';
    }
  }

  // Store the photo in the IndexedDB queue; it uploads as soon as its GPS fix has settled.
  function queuePhoto(cap, processed, gpsPromise) {
    const m = cap.metadata;
    const settle = (queued) => gpsPromise.then((fix) => {
      const patch = finishGps(cap, fix);
      if (queued && RT) RT.Uploader.release(m.id, patch);
      if (lastCapture === cap && !$('preview-sheet').classList.contains('hidden')) renderPreviewSheet();
    });

    if (!RT || !RT.Uploader.isConfigured()) {
      settle(false);
      if (!window.__upNoticeShown) {
        window.__upNoticeShown = true;
        showToast('Uploads are not set up yet. Photos stay on this phone.', 3200);
      }
      return;
    }

    const user = RT.Auth.user();
    const meta = {
      id: m.id,
      createdAt: m.createdAt,
      width: m.width,
      height: m.height,
      size: m.size,
      zoom: m.zoom,
      filter: m.filter + (m.enhanced ? ' + Enhanced' : ''),
      camera: m.camera,
      device: m.device,
      iso: m.iso,
      shutter: m.shutter,
      latitude: '',
      longitude: '',
      orientation: m.orientation,
      colorSpace: m.colorSpace,
      copyright: m.copyright
    };
    RT.Uploader.enqueue(
      meta,
      { original: processed.originalBlob, display: processed.displayBlob, thumb: processed.thumbBlob },
      { ownerSub: user ? user.sub : null, hold: true }
    ).then((r) => {
      if (!r.ok) {
        cap.upload = { status: 'failed', error: r.error };
        if (lastCapture === cap) { paintRing(cap.upload); renderUploadLine(); }
        showToast(r.error, 4200);
        settle(false);
        return;
      }
      cap.upload = RT.Uploader.state(m.id) || { status: 'queued' };
      settle(true);
      if (!user) showToast('Saved. Sign in from the menu to upload.', 3200);
    }).catch(() => {
      cap.upload = { status: 'local' };
      if (lastCapture === cap) { paintRing({ status: 'gone' }); renderUploadLine(); }
      showToast('Could not queue the upload. The photo is still on this phone.', 3600);
      settle(false);
    });
  }

  function extractVideoFrameData(targetAspect, dZoom, mirror) {
    const vw = cam.videoWidth;
    const vh = cam.videoHeight;
    const srcAspect = vw / vh;
    let baseW, baseH;
    if (srcAspect > targetAspect) {
      baseH = vh;
      baseW = vh * targetAspect;
    } else {
      baseW = vw;
      baseH = vw / targetAspect;
    }
    const sw = Math.max(1, Math.min(vw, Math.round(baseW / Math.max(1, dZoom))));
    const sh = Math.max(1, Math.min(vh, Math.round(baseH / Math.max(1, dZoom))));
    const sx = Math.max(0, Math.round((vw - sw) / 2));
    const sy = Math.max(0, Math.round((vh - sh) / 2));

    const c = document.createElement('canvas');
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext('2d');
    if (mirror) {
      ctx.translate(sw, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(cam, sx, sy, sw, sh, 0, 0, sw, sh);
    const imgData = ctx.getImageData(0, 0, sw, sh);
    c.width = 0;
    c.height = 0;
    return { buffer: imgData.data.buffer, width: sw, height: sh };
  }

  function encodeCanvasBlob(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('JPEG encode failed'));
      }, 'image/jpeg', quality);
    });
  }

  function computeTargetSizeLocal(w, h, maxEdge) {
    const longEdge = Math.max(w, h);
    if (longEdge <= maxEdge) return { width: w, height: h, scaled: false };
    const s = maxEdge / longEdge;
    return {
      width: Math.max(1, Math.round(w * s)),
      height: Math.max(1, Math.round(h * s)),
      scaled: true
    };
  }

  async function fallbackEncodeFromPixels(buffer, width, height) {
    const src = document.createElement('canvas');
    src.width = width;
    src.height = height;
    const ctx = src.getContext('2d');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(buffer), width, height), 0, 0);

    const originalBlob = await encodeCanvasBlob(src, CFG.image.originalQuality);
    const dispSpec = computeTargetSizeLocal(width, height, CFG.image.displayMaxEdge);
    let displayBlob = originalBlob;
    let dispCanvas = null;
    if (dispSpec.scaled) {
      dispCanvas = document.createElement('canvas');
      dispCanvas.width = dispSpec.width;
      dispCanvas.height = dispSpec.height;
      const dctx = dispCanvas.getContext('2d');
      dctx.imageSmoothingEnabled = true;
      dctx.imageSmoothingQuality = 'high';
      dctx.drawImage(src, 0, 0, dispSpec.width, dispSpec.height);
      displayBlob = await encodeCanvasBlob(dispCanvas, CFG.image.displayQuality);
    }

    const thumbSpec = computeTargetSizeLocal(width, height, CFG.image.thumbMaxEdge);
    let thumbBlob = originalBlob;
    if (thumbSpec.scaled) {
      const tCanvas = document.createElement('canvas');
      tCanvas.width = thumbSpec.width;
      tCanvas.height = thumbSpec.height;
      const tctx = tCanvas.getContext('2d');
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = 'high';
      tctx.drawImage(dispCanvas || src, 0, 0, thumbSpec.width, thumbSpec.height);
      thumbBlob = await encodeCanvasBlob(tCanvas, CFG.image.thumbQuality);
      tCanvas.width = 0;
      tCanvas.height = 0;
    }

    if (dispCanvas) {
      dispCanvas.width = 0;
      dispCanvas.height = 0;
    }
    src.width = 0;
    src.height = 0;

    return {
      width,
      height,
      originalBlob,
      displayBlob,
      displayWidth: dispSpec.width,
      displayHeight: dispSpec.height,
      thumbBlob,
      thumbWidth: thumbSpec.width,
      thumbHeight: thumbSpec.height
    };
  }

  function pulseShutterFeedback() {
    if (reducedMotion()) return;
    $('shutter-flash').animate([{ opacity: 0.7 }, { opacity: 0 }], { duration: 220, easing: 'ease-out' });
  }

  async function takeRawPhotoBlob() {
    if (!imageCapture) return null;
    try {
      let opts;
      if (typeof imageCapture.getPhotoCapabilities === 'function') {
        const caps = await imageCapture.getPhotoCapabilities();
        if (caps.imageWidth?.max && caps.imageHeight?.max) {
          opts = { imageWidth: caps.imageWidth.max, imageHeight: caps.imageHeight.max };
        }
      }
      return opts ? await imageCapture.takePhoto(opts) : await imageCapture.takePhoto();
    } catch {
      try {
        return await imageCapture.takePhoto();
      } catch {
        return null;
      }
    }
  }

  function clearLastUrls() {
    if (!lastCapture) return;
    if (lastCapture.thumbUrl) URL.revokeObjectURL(lastCapture.thumbUrl);
    if (lastCapture.previewUrl && lastCapture.previewUrl !== lastCapture.thumbUrl) {
      URL.revokeObjectURL(lastCapture.previewUrl);
    }
  }

  async function capturePhoto() {
    if (capturing || !cam.videoWidth || !videoTrack) return;
    capturing = true;
    shotBtn.classList.add('busy');
    pulseShutterFeedback();

    try {
      const targetAspect = view.clientWidth / view.clientHeight;
      const mirror = facing === 'user';
      const activeFilter = FILTERS[filterIdx];
      const captureDate = new Date();
      const zoomSnapshot = Number(currentZoom.toFixed(2));
      const digitalSnapshot = Number(digitalZoom.toFixed(3));
      const zoomMode = getZoomModeLabel();
      const cameraLabel = activeLens === 'ultra' ? 'back (ultra-wide)' : (facing === 'user' ? 'front' : 'back');

      const gpsPromise = startCaptureGps();
      const rawBlob = await takeRawPhotoBlob();
      const exif = (rawBlob && window.CameraExif?.readExposureAndIso)
        ? await window.CameraExif.readExposureAndIso(rawBlob)
        : { iso: '', shutter: '' };

      const settings = videoTrack.getSettings ? videoTrack.getSettings() : {};
      const iso = exif.iso || (settings.iso ? String(settings.iso) : '');
      let shutter = exif.shutter;
      if (!shutter && settings.exposureTime) {
        const t = settings.exposureTime;
        shutter = t < 1 ? '1/' + Math.round(1 / t) + 's' : t.toFixed(1) + 's';
      }

      let processed;
      if (rawBlob && worker && workerOffscreen) {
        processed = await callWorker({
          type: 'process-full',
          blob: rawBlob,
          targetAspect,
          digitalZoom: digitalSnapshot,
          mirror,
          filter: activeFilter,
          enhance: enhanceOn,
          image: CFG.image
        });
      } else if (rawBlob) {
        const bmp = await createImageBitmap(rawBlob);
        const c = document.createElement('canvas');
        const sa = bmp.width / bmp.height;
        const bw = sa > targetAspect ? bmp.height * targetAspect : bmp.width;
        const bh = sa > targetAspect ? bmp.height : bmp.width / targetAspect;
        const sw = Math.max(1, Math.round(bw / Math.max(1, digitalSnapshot)));
        const sh = Math.max(1, Math.round(bh / Math.max(1, digitalSnapshot)));
        const sx = Math.max(0, Math.round((bmp.width - sw) / 2));
        const sy = Math.max(0, Math.round((bmp.height - sh) / 2));
        c.width = sw;
        c.height = sh;
        const ctx = c.getContext('2d');
        if (mirror) {
          ctx.translate(sw, 0);
          ctx.scale(-1, 1);
        }
        ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
        bmp.close();
        const imgData = ctx.getImageData(0, 0, sw, sh);
        c.width = 0;
        c.height = 0;

        if (worker) {
          const px = await callWorker({
            type: 'process-pixels',
            buffer: imgData.data.buffer,
            width: sw,
            height: sh,
            filter: activeFilter,
            enhance: enhanceOn
          }, [imgData.data.buffer]);
          processed = await fallbackEncodeFromPixels(px.buffer, sw, sh);
        } else {
          processed = await fallbackEncodeFromPixels(imgData.data.buffer, sw, sh);
        }
      } else {
        const frame = extractVideoFrameData(targetAspect, digitalSnapshot, mirror);
        if (worker && workerOffscreen) {
          processed = await callWorker({
            type: 'process-full',
            buffer: frame.buffer,
            width: frame.width,
            height: frame.height,
            filter: activeFilter,
            enhance: enhanceOn,
            image: CFG.image
          }, [frame.buffer]);
        } else if (worker) {
          const px = await callWorker({
            type: 'process-pixels',
            buffer: frame.buffer,
            width: frame.width,
            height: frame.height,
            filter: activeFilter,
            enhance: enhanceOn
          }, [frame.buffer]);
          processed = await fallbackEncodeFromPixels(px.buffer, frame.width, frame.height);
        } else {
          processed = await fallbackEncodeFromPixels(frame.buffer, frame.width, frame.height);
        }
      }

      const orientation = processed.width > processed.height
        ? 'landscape'
        : processed.height > processed.width ? 'portrait' : 'square';
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const year = captureDate.getFullYear();
      const who = ownerLabel();
      const copyright = who ? `Copyright ${year} ${who}` : '';
      const totalRawBytes = processed.originalBlob.size + processed.displayBlob.size + processed.thumbBlob.size;
      const tooLarge = totalRawBytes > CFG.maxUploadRawMB * 1024 * 1024;

      const id = uuid();
      const file = new File([processed.originalBlob], `IMG_${Date.now()}.jpg`, { type: 'image/jpeg' });
      const metadata = {
        id,
        ownerId: '',
        ownerName: ownerLabel(),
        createdAt: localIsoWithOffset(captureDate),
        timeZone,
        width: processed.width,
        height: processed.height,
        orientation,
        size: processed.originalBlob.size,
        zoom: zoomSnapshot,
        zoomMode,
        digitalFactor: digitalSnapshot > 1.02 ? digitalSnapshot : 1,
        filter: activeFilter.name,
        enhanced: enhanceOn,
        camera: cameraLabel,
        device: cachedDeviceStr,
        colorSpace: 'srgb',
        copyright,
        iso,
        shutter,
        latitude: '',
        longitude: '',
        gpsNote: gpsOn ? 'Finding location...' : '',
        source: rawBlob ? 'ImageCapture.takePhoto' : 'video-frame'
      };

      clearLastUrls();
      const thumbUrl = URL.createObjectURL(processed.thumbBlob);
      const previewUrl = URL.createObjectURL(processed.displayBlob);
      lastCapture = {
        kind: 'photo',
        file,
        thumbUrl,
        previewUrl,
        metadata,
        tooLarge,
        versions: {
          original: { size: processed.originalBlob.size, dims: `${processed.width} x ${processed.height}` },
          display: { size: processed.displayBlob.size, dims: `${processed.displayWidth} x ${processed.displayHeight}` },
          thumb: { size: processed.thumbBlob.size, dims: `${processed.thumbWidth} x ${processed.thumbHeight}` }
        }
      };

      thumbInner.style.backgroundImage = `url(${thumbUrl})`;
      thumbInner.innerHTML = '';
      lastCapture.upload = { status: 'local' };
      paintRing({ status: 'gone' });
      queuePhoto(lastCapture, processed, gpsPromise);
    } catch (err) {
      showToast('Capture failed: ' + (err && err.message || 'unknown error'), 3000);
    } finally {
      capturing = false;
      shotBtn.classList.remove('busy');
    }
  }

  function pickVideoMime() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
    return candidates.find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
  }

  function updateRecTimer() {
    const secs = Math.floor((Date.now() - recStartMs) / 1000);
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    recPill.textContent = `${mm}:${ss}`;
  }

  function toggleRecord() {
    if (recorder) {
      recorder.stop();
      return;
    }
    if (!stream) return;

    const mime = pickVideoMime();
    const parts = [];
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch {
      showToast('Video recording is not supported on this browser', 2600);
      recorder = null;
      return;
    }

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) parts.push(e.data);
    };
    recorder.onstop = () => {
      clearInterval(recTimer);
      recPill.classList.add('hidden');
      shotBtn.classList.remove('rec');

      const outMime = recorder.mimeType || mime || 'video/webm';
      const ext = outMime.includes('mp4') ? 'mp4' : 'webm';
      const blob = new Blob(parts, { type: outMime });
      const file = new File([blob], `VID_${Date.now()}.${ext}`, { type: outMime });
      const tooLarge = blob.size > CFG.maxUploadRawMB * 1024 * 1024;
      const previewUrl = URL.createObjectURL(blob);

      clearLastUrls();
      paintRing({ status: 'gone' });
      lastCapture = {
        kind: 'video',
        file,
        thumbUrl: '',
        previewUrl,
        tooLarge,
        metadata: {
          createdAt: localIsoWithOffset(new Date()),
          size: blob.size,
          mimeType: outMime,
          camera: facing === 'user' ? 'front' : 'back',
          device: cachedDeviceStr,
          note: 'Videos stay on your device (save or share)'
        }
      };

      thumbInner.style.backgroundImage = 'none';
      thumbInner.innerHTML =
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="m8 5 11 7-11 7z"/></svg>';

      if (tooLarge) {
        showToast(`Video is ${formatBytes(blob.size)} (too large for Apps Script). Keep locally.`, 3600);
      } else {
        showToast('Video saved locally. Tap thumbnail to save or share.', 2600);
      }
      recorder = null;
    };

    recStartMs = Date.now();
    recPill.textContent = '00:00';
    recPill.classList.remove('hidden');
    recTimer = setInterval(updateRecTimer, 500);
    shotBtn.classList.add('rec');
    recorder.start();
  }

  function openSheet(id) {
    $(id).classList.remove('hidden');
  }

  function closeSheet(id) {
    $(id).classList.add('hidden');
  }

  function renderPreviewSheet() {
    if (!lastCapture) {
      showToast('Take a photo or video first', 1800);
      return;
    }

    const media = $('preview-media');
    media.innerHTML = '';
    if (lastCapture.kind === 'photo') {
      const img = document.createElement('img');
      img.src = lastCapture.previewUrl;
      img.alt = 'Last captured photo';
      media.appendChild(img);
      $('preview-title').textContent = 'Last photo';
    } else {
      const vid = document.createElement('video');
      vid.src = lastCapture.previewUrl;
      vid.controls = true;
      vid.playsInline = true;
      media.appendChild(vid);
      $('preview-title').textContent = 'Last video (local only)';
    }

    const warn = $('preview-warn');
    if (lastCapture.tooLarge) {
      warn.textContent = `Large file (${formatBytes(lastCapture.file.size)}). This exceeds the safe ~${CFG.maxUploadRawMB} MB limit for Google Apps Script POST uploads after Base64 encoding.`;
      warn.classList.remove('hidden');
    } else {
      warn.classList.add('hidden');
    }

    const grid = $('preview-meta');
    grid.innerHTML = '';
    const m = lastCapture.metadata;
    const rows = lastCapture.kind === 'photo'
      ? [
          ['Captured', m.createdAt],
          ['Time zone', m.timeZone || 'Unknown'],
          ['Original (0.92)', `${lastCapture.versions.original.dims} (${formatBytes(lastCapture.versions.original.size)})`],
          ['Display (<=2048)', `${lastCapture.versions.display.dims} (${formatBytes(lastCapture.versions.display.size)})`],
          ['Thumb (<=400)', `${lastCapture.versions.thumb.dims} (${formatBytes(lastCapture.versions.thumb.size)})`],
          ['Zoom', `${m.zoom}x (${m.zoomMode}${m.digitalFactor > 1.02 ? ', crop ' + m.digitalFactor.toFixed(2) + 'x' : ''})`],
          ['Filter', m.filter + (m.enhanced ? ' + Enhanced' : '')],
          ['Camera', m.camera],
          ['Source', m.source],
          ['Orientation', m.orientation],
          ['Color space', m.colorSpace],
          ['Device', m.device],
          ['ISO', m.iso || 'Not reported'],
          ['Shutter', m.shutter || 'Not reported'],
          ['GPS', m.latitude !== ''
            ? `${m.latitude}, ${m.longitude}${m.gpsNote ? ' (' + m.gpsNote + ')' : ''}`
            : (m.gpsNote || 'Not saved')],
          ['Copyright', m.copyright || 'None set']
        ]
      : [
          ['Captured', m.createdAt],
          ['File size', formatBytes(m.size)],
          ['Format', m.mimeType],
          ['Camera', m.camera],
          ['Device', m.device],
          ['Storage', m.note]
        ];

    rows.forEach(([k, v]) => {
      const cell = document.createElement('div');
      cell.className = 'meta-cell';
      const kEl = document.createElement('div');
      kEl.className = 'meta-k';
      kEl.textContent = k;
      const vEl = document.createElement('div');
      vEl.className = 'meta-v';
      vEl.textContent = String(v);
      cell.append(kEl, vEl);
      grid.appendChild(cell);
    });

    renderUploadLine();
    openSheet('preview-sheet');
  }

  function downloadLast() {
    if (!lastCapture) return;
    const url = URL.createObjectURL(lastCapture.file);
    const a = document.createElement('a');
    a.href = url;
    a.download = lastCapture.file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function shareLast() {
    if (!lastCapture) return;
    if (navigator.canShare?.({ files: [lastCapture.file] })) {
      try {
        await navigator.share({ files: [lastCapture.file] });
      } catch {
        // User canceled share sheet
      }
      return;
    }
    downloadLast();
  }

  // Event wiring
  shotBtn.addEventListener('click', () => (videoMode ? toggleRecord() : capturePhoto()));
  $('thumb').addEventListener('click', renderPreviewSheet);
  $('btn-download').addEventListener('click', downloadLast);
  $('btn-share').addEventListener('click', shareLast);

  $('flip').addEventListener('click', async () => {
    if (recorder || capturing) return;
    facing = facing === 'user' ? 'environment' : 'user';
    await startCamera({ lens: facing === 'user' ? 'front' : 'main', initialZoom: 1 });
  });

  modeBtn.addEventListener('click', async () => {
    if (recorder || capturing) return;
    videoMode = !videoMode;
    document.querySelector('main').classList.toggle('vid', videoMode);
    modeBtn.setAttribute('aria-label', videoMode ? 'Switch to photo mode' : 'Switch to video mode');
    shotBtn.setAttribute('aria-label', videoMode ? 'Start or stop recording' : 'Take photo');
    modeBtn.innerHTML = videoMode
      ? '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h4l2-3h6l2 3h4v11H3z"/><circle cx="12" cy="13" r="3.5"/></svg>'
      : '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3"/></svg>';
    updateStatusBadges();
    requestAnimationFrame(() => updateZoomUI(true));
    await startCamera({ lens: facing === 'user' ? 'front' : 'main', initialZoom: 1 });
  });

  flashBtn.addEventListener('click', async () => {
    if (!videoTrack || !streamCaps.torch) return;
    const next = !torchOn;
    try {
      await videoTrack.applyConstraints({ advanced: [{ torch: next }] });
      torchOn = next;
      flashBtn.classList.toggle('on', torchOn);
      flashBtn.setAttribute('aria-pressed', String(torchOn));
    } catch {
      showToast('Torch could not be toggled on this lens', 2000);
    }
  });

  $('menu').addEventListener('click', () => {
    updateCapSummary();
    openSheet('menu-sheet');
    renderAccount(RT ? RT.Auth.user() : null);
    updateUploadUi();
  });
  upPill.addEventListener('click', () => $('menu').click());

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeSheet(btn.dataset.close));
  });

  document.querySelectorAll('.sheet-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  $('opt-enhance').addEventListener('click', () => {
    enhanceOn = !enhanceOn;
    safeSet('cam_enhance', enhanceOn ? '1' : '0');
    updateStatusBadges();
  });

  $('opt-gps').addEventListener('click', async () => {
    gpsOn = !gpsOn;
    safeSet('cam_gps', gpsOn ? '1' : '0');
    if (!gpsOn) {
      setGpsStatus('idle', '');
      updateStatusBadges();
      return;
    }
    updateStatusBadges();
    setGpsStatus('busy', 'Finding your location...');
    const fix = await getLocationFix();
    fixToStatus(fix);
    if (fix.ok) {
      showToast('Location enabled for future captures', 2000);
    } else {
      showToast(GPS_TOAST[fix.reason] || 'Location failed.', 3800);
      if (fix.reason === 'denied' || fix.reason === 'unsupported' || fix.reason === 'insecure') {
        gpsOn = false;
        safeSet('cam_gps', '0');
        updateStatusBadges();
      }
    }
  });

  const copyrightInput = $('opt-copyright');
  copyrightInput.value = localOwnerName;
  copyrightInput.addEventListener('input', () => {
    localOwnerName = copyrightInput.value;
    safeSet('cam_copyright_name', localOwnerName);
  });

  window.addEventListener('online', updateNetworkPill);
  window.addEventListener('offline', updateNetworkPill);
  window.addEventListener('resize', () => updateZoomUI(true));
  window.addEventListener('orientationchange', () => setTimeout(() => updateZoomUI(true), 120));

  // Boot
  resolveDeviceInfo();
  initWorker();
  buildFilterDial();
  buildZoomBar();
  setupViewGestures();
  paintFilters();
  updateStatusBadges();
  updateNetworkPill();
  requestAnimationFrame(() => updateZoomUI(true));
  loadGpsCache();
  if (RT) {
    RT.Auth.onChange((u) => {
      if (!$('menu-sheet').classList.contains('hidden')) renderAccount(u);
      updateUploadUi();
    });
    RT.Auth.init();
    RT.Uploader.subscribe(onUploadEvent);
    RT.Uploader.init().then(updateUploadUi);
    $('btn-signout').addEventListener('click', () => {
      RT.Auth.signOut();
      showToast('Signed out. Waiting photos upload after you sign in again.', 3000);
    });
    $('btn-upload-retry').addEventListener('click', async () => {
      await RT.Uploader.retryFailed();
      RT.Uploader.retryNow();
    });
    $('btn-upload-discard').addEventListener('click', () => {
      RT.Uploader.discardFailed().then(updateUploadUi);
    });
    updateUploadUi();
  }
  warmGps();
  startCamera({ lens: 'main', initialZoom: 1 });
})();
