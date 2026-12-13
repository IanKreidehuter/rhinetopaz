(function () {
  // Enforce HTTPS except on local development hosts
  if (
    location.protocol === 'http:' &&
    !['localhost', '127.0.0.1'].includes(location.hostname)
  ) {
    location.replace('https:' + location.href.slice(5));
    return;
  }

  const CFG = window.CameraConfig;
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

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const reducedMotion = () => motionQuery.matches;

  // App state
  let filterIdx = 0;
  let facing = 'environment';
  let activeLens = 'main'; // 'main' | 'ultra' | 'front'
  let videoMode = false;
  let torchOn = false;
  let enhanceOn = localStorage.getItem('cam_enhance') === '1';
  let gpsOn = localStorage.getItem('cam_gps') === '1';
  let localOwnerName = localStorage.getItem('cam_copyright_name') || '';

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
  let lastCapture = null; // { kind: 'photo'|'video', file, thumbUrl, previewUrl, metadata, versions, tooLarge }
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
      worker = new Worker('./processor.worker.js');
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
    if (crypto.randomUUID) return crypto.randomUUID();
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
      btn.style.background = f.color;
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="#ffd60a" stroke-width="1.4" aria-hidden="true">' +
        '<path d="M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10"/></svg>';
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        filterIdx = i;
        paintFilters();
      });
      dots.appendChild(btn);
    });

    // Horizontal swipe on dial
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
      d.style.transform = `translate(${delta * 42}px, ${delta * delta * 4}px)`;
    });
  }

  // Zoom bar setup + sliding pill
  function buildZoomBar() {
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
      // Force reflow before re-enabling transitions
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
    gpsPill.classList.toggle('hidden', !gpsOn);
    $('opt-enhance').setAttribute('aria-checked', String(enhanceOn));
    $('opt-gps').setAttribute('aria-checked', String(gpsOn));
  }

  // Cross-fade snapshot to eliminate black flash on lens switches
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
      const eased = 1 - Math.pow(1 - progress, 3); // ease-out cubic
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

      // Hardware zoom bounds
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

      // Continuous focus/exposure/white-balance where supported
      await applyContinuousAutoControls(videoTrack, streamCaps);

      // ImageCapture where supported (Android Chrome)
      if ('ImageCapture' in window) {
        try {
          imageCapture = new ImageCapture(videoTrack);
        } catch {
          imageCapture = null;
        }
      } else {
        imageCapture = null;
      }

      // Ultra-wide lens detection (rear only)
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        ultraDevice = devs.find(
          (d) =>
            d.kind === 'videoinput' &&
            /ultra/i.test(d.label) &&
            !/front|selfi
