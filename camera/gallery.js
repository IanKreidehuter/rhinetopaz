(function () {
  'use strict';

  const RT = window.RT;
  const CFG = window.CameraConfig || {};
  const PAGE = (CFG.gallery && CFG.gallery.pageSize) || 20;
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------------ icons
  const ICONS = {
    back: '<path d="M15 18l-6-6 6-6"/>',
    prev: '<path d="M15 18l-6-6 6-6"/>',
    next: '<path d="M9 6l6 6-6 6"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-8 8"/>'
  };

  function icon(name, size) {
    const s = size || 20;
    return '<svg viewBox="0 0 24 24" width="' + s + '" height="' + s + '" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  }

  function hydrateIcons() {
    document.querySelectorAll('[data-icon]').forEach((el) => {
      el.innerHTML = icon(el.dataset.icon, Number(el.dataset.size) || 20);
    });
  }

  // ---------------------------------------------------------------- helpers
  const grid = $('grid');
  const stateEl = $('state');
  const sentinel = $('sentinel');
  let toastTimer = 0;

  function toast(text, ms) {
    const t = $('toast');
    t.textContent = text;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), ms || 2600);
  }

  function explain(e) {
    if (!e) return 'Something went wrong.';
    if (e.code === 'auth') return 'Please sign in again.';
    return e.message || 'Something went wrong.';
  }

  function member() {
    const u = RT.Auth.user();
    return u && !u.expired ? u : null;
  }

  // Capture time as the wall clock where the photo was taken
  function capturedDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):?(\d{2})?/.exec(String(iso));
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  }

  function formatDate(iso) {
    const d = capturedDate(iso);
    if (!d) return String(iso || '');
    try {
      return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return d.toLocaleString();
    }
  }

  function fileName(it) {
    const stamp = String(it.createdAt || '').slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
    return 'IMG_' + (stamp || 'photo') + '_' + it.id.slice(0, 8) + '.jpg';
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  // ----------------------------------------------------------------- sheets
  function openSheet(id) {
    $(id).classList.remove('hidden');
  }

  function closeSheet(id) {
    $(id).classList.add('hidden');
  }

  function anySheetOpen() {
    return !!document.querySelector('.sheet-backdrop:not(.hidden)');
  }

  function confirmDialog(o) {
    return new Promise((resolve) => {
      const ok = $('confirm-ok');
      const cancel = $('confirm-cancel');
      const backdrop = $('confirm');
      $('confirm-title').textContent = o.title;
      $('confirm-text').textContent = o.text;
      ok.textContent = o.ok;
      ok.className = o.danger ? 'btn-danger' : 'btn-primary';
      const done = (v) => {
        closeSheet('confirm');
        ok.onclick = cancel.onclick = backdrop.onclick = null;
        backdrop.cancelConfirm = null;
        resolve(v);
      };
      ok.onclick = () => done(true);
      cancel.onclick = () => done(false);
      backdrop.onclick = (e) => { if (e.target === backdrop) done(false); };
      backdrop.cancelConfirm = () => done(false);
      openSheet('confirm');
      cancel.focus();
    });
  }

  // ------------------------------------------------------------------ state
  let items = [];
  let seen = new Set();
  let thumbs = {};          // id -> base64 JPEG (400 px)
  let cursor = null;
  let hasMore = true;
  let loading = false;
  let loadError = '';
  let gen = 0;
  let scope = 'all';
  let identity = '';

  function thumbSrc(id) {
    return thumbs[id] ? 'data:image/jpeg;base64,' + thumbs[id] : '';
  }

  // ------------------------------------------------------------------- grid
  function visIcon(it) {
    return icon(it.visibility === 'public' ? 'globe' : 'lock', 13);
  }

  function makeTile(it) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tile';
    b.dataset.id = it.id;
    b.setAttribute('aria-label', 'Open photo by ' + it.ownerName);
    const src = thumbSrc(it.id);
    if (src) {
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.src = src;
      b.appendChild(img);
    } else {
      const ph = document.createElement('span');
      ph.className = 'ph';
      ph.innerHTML = icon('image', 26);
      b.appendChild(ph);
    }
    const vis = document.createElement('span');
    vis.className = 'vis ' + it.visibility;
    vis.innerHTML = visIcon(it);
    const cap = document.createElement('span');
    cap.className = 'cap';
    cap.textContent = it.ownerName;
    b.append(vis, cap);
    b.addEventListener('click', () => openViewer(items.indexOf(it)));
    return b;
  }

  function tileFor(id) {
    return grid.querySelector('.tile[data-id="' + id + '"]');
  }

  function refreshTile(it) {
    const t = tileFor(it.id);
    if (!t) return;
    const v = t.querySelector('.vis');
    v.className = 'vis ' + it.visibility;
    v.innerHTML = visIcon(it);
  }

  function appendItems(list) {
    const frag = document.createDocumentFragment();
    list.forEach((it) => {
      if (seen.has(it.id)) return;
      seen.add(it.id);
      items.push(it);
      frag.appendChild(makeTile(it));
    });
    grid.appendChild(frag);
  }

  function showSkeleton(n) {
    clearSkeleton();
    for (let i = 0; i < n; i++) {
      const s = document.createElement('div');
      s.className = 'tile skeleton sk';
      s.setAttribute('aria-hidden', 'true');
      grid.appendChild(s);
    }
  }

  function clearSkeleton() {
    grid.querySelectorAll('.sk').forEach((el) => el.remove());
  }

  function showState(text, retry) {
    stateEl.textContent = '';
    if (!text) return;
    const p = document.createElement('div');
    p.textContent = text;
    stateEl.appendChild(p);
    if (retry) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn-secondary';
      b.textContent = 'Try again';
      b.addEventListener('click', () => { loadError = ''; showState(''); loadMore(); });
      stateEl.appendChild(b);
    }
  }

  function checkSentinel() {
    if (!hasMore || loading || loadError) return;
    if (sentinel.getBoundingClientRect().top < window.innerHeight + 800) loadMore();
  }

  async function loadMore() {
    if (loading || !hasMore || loadError) return;
    if (!CFG.appsScriptUrl) {
      hasMore = false;
      showState('The gallery is not set up yet. Add appsScriptUrl to config.js.');
      return;
    }
    loading = true;
    const myGen = gen;
    showSkeleton(items.length ? 3 : 6);
    try {
      const res = await RT.Api.call('list',
        { scope, cursor, limit: PAGE, withThumbs: true },
        { auth: 'optional', noRefresh: true, timeoutMs: 90000 });
      if (myGen !== gen) return;
      Object.assign(thumbs, res.thumbs || {});
      appendItems(res.items || []);
      cursor = res.nextCursor || null;
      hasMore = !!cursor;
      clearSkeleton();
      if (!items.length) {
        showState(scope === 'mine'
          ? 'You have not uploaded any photos yet. Take one with the camera.'
          : 'No photos to show yet.');
      } else {
        showState('');
      }
    } catch (e) {
      if (myGen !== gen) return;
      clearSkeleton();
      loadError = explain(e);
      showState('Could not load photos. ' + loadError, true);
    } finally {
      if (myGen === gen) {
        loading = false;
        requestAnimationFrame(checkSentinel);
      }
    }
  }

  function reset() {
    gen++;
    items = [];
    seen = new Set();
    thumbs = {};
    cursor = null;
    hasMore = true;
    loading = false;
    loadError = '';
    grid.textContent = '';
    showState('');
    loadMore();
  }

  // ------------------------------------------------------- account and tabs
  function paintAccountButton() {
    const u = RT.Auth.user();
    const b = $('account-btn');
    if (u) {
      b.style.backgroundImage = u.picture ? 'url(' + JSON.stringify(u.picture) + ')' : 'none';
      b.textContent = u.picture ? '' : (u.name || '?').charAt(0).toUpperCase();
      b.setAttribute('aria-label', 'Account: ' + u.name);
    } else {
      b.style.backgroundImage = 'none';
      b.innerHTML = icon('user', 20);
      b.setAttribute('aria-label', 'Sign in');
    }
  }

  function paintBanner() {
    const banner = $('banner');
    if (member()) { banner.classList.add('hidden'); return; }
    const u = RT.Auth.user();
    $('banner-text').textContent = !RT.Auth.isConfigured()
      ? 'Sign-in is not set up yet. Showing public photos only.'
      : u
        ? 'Your session expired. Showing public photos only.'
        : 'Showing public photos only. Sign in to see members-only photos and your own.';
    $('banner-btn').classList.toggle('hidden', !RT.Auth.isConfigured());
    banner.classList.remove('hidden');
  }

  function renderAccountSheet(note) {
    const u = RT.Auth.user();
    const m = member();
    $('acc-row').classList.toggle('hidden', !u);
    if (u) {
      const av = $('acc-avatar');
      av.style.backgroundImage = u.picture ? 'url(' + JSON.stringify(u.picture) + ')' : 'none';
      av.textContent = u.picture ? '' : (u.name || '?').charAt(0).toUpperCase();
      $('acc-name').textContent = u.name;
      $('acc-email').textContent = u.email;
    }
    $('acc-note').textContent = m
      ? 'Signed in. You can see members-only photos and manage your own.'
      : u
        ? 'Your session expired. Sign in again to see members-only photos.'
        : (note || 'Sign in with any Google account to see members-only photos and upload your own.');
    $('acc-signout').classList.toggle('hidden', !u);
    const slot = $('gsi-slot');
    if (!m && RT.Auth.isConfigured()) {
      if (!slot.firstChild) RT.Auth.mountButton(slot);
    } else {
      slot.textContent = '';
    }
  }

  function openAccount(note) {
    renderAccountSheet(note);
    openSheet('account');
  }

  function setScope(s) {
    scope = s;
    $('tab-all').setAttribute('aria-selected', String(s === 'all'));
    $('tab-mine').setAttribute('aria-selected', String(s === 'mine'));
  }

  function currentIdentity() {
    const u = member();
    return u ? u.sub : '';
  }

  function onAuth() {
    paintAccountButton();
    paintBanner();
    if (!$('account').classList.contains('hidden')) renderAccountSheet();
    const idn = currentIdentity();
    if (idn === identity) return;
    const wasMember = !!identity;
    identity = idn;
    if (viewerOpen) closeViewer();
    if (!idn && scope === 'mine') setScope('all');
    reset();
    if (idn && !wasMember) {
      closeSheet('account');
      toast('Signed in as ' + member().name, 2400);
    }
  }

  // ----------------------------------------------------------------- viewer
  const viewer = $('viewer');
  const stage = $('stage');
  const img = $('v-img');
  let viewerOpen = false;
  let current = -1;
  let historyPushed = false;
  let loadToken = 0;
  let lastFocus = null;
  const dispCache = new Map();   // id -> { blob, url }  (2048 px copies)
  const inflight = new Map();

  async function fetchImageBlob(id, variant, allowRefresh) {
    const res = await RT.Api.call('image', { id, variant },
      { auth: 'optional', noRefresh: !allowRefresh, timeoutMs: 180000 });
    return RT.util.b64ToBlob(res.b64, res.mime || 'image/jpeg');
  }

  function trimCache() {
    if (dispCache.size <= 8) return;
    const keep = new Set();
    [current - 1, current, current + 1].forEach((i) => { if (items[i]) keep.add(items[i].id); });
    for (const [k, rec] of dispCache) {
      if (dispCache.size <= 8) break;
      if (keep.has(k)) continue;
      URL.revokeObjectURL(rec.url);
      dispCache.delete(k);
    }
  }

  function getDisplay(it) {
    const hit = dispCache.get(it.id);
    if (hit) return Promise.resolve(hit);
    let p = inflight.get(it.id);
    if (p) return p;
    p = fetchImageBlob(it.id, 'display', false).then((blob) => {
      const rec = { blob, url: URL.createObjectURL(blob) };
      dispCache.set(it.id, rec);
      trimCache();
      return rec;
    }).finally(() => inflight.delete(it.id));
    inflight.set(it.id, p);
    return p;
  }

  function prefetch(i) {
    const it = items[i];
    if (it && !dispCache.has(it.id)) getDisplay(it).catch(() => {});
  }

  function spin(on) {
    $('v-spin').classList.toggle('hidden', !on);
  }

  // ------------------------------------------------------------------- zoom
  const Z = { s: 1, x: 0, y: 0, max: 6 };

  function clamp(v, a, b) {
    return Math.max(a, Math.min(b, v));
  }

  function baseSize() {
    const it = items[current] || {};
    const iw = it.width || 4;
    const ih = it.height || 3;
    const f = Math.min(stage.clientWidth / iw, stage.clientHeight / ih);
    return { w: Math.max(1, Math.round(iw * f)), h: Math.max(1, Math.round(ih * f)) };
  }

  function sizeImg() {
    const b = baseSize();
    img.style.width = b.w + 'px';
    img.style.height = b.h + 'px';
  }

  function applyZ() {
    img.style.transform = 'translate(' + Z.x + 'px,' + Z.y + 'px) scale(' + Z.s + ')';
    stage.classList.toggle('zoomed', Z.s > 1.01);
  }

  function clampZ() {
    const b = baseSize();
    const mx = Math.max(0, (b.w * Z.s - stage.clientWidth) / 2);
    const my = Math.max(0, (b.h * Z.s - stage.clientHeight) / 2);
    Z.x = clamp(Z.x, -mx, mx);
    Z.y = clamp(Z.y, -my, my);
  }

  function resetZoom() {
    Z.s = 1;
    Z.x = 0;
    Z.y = 0;
    applyZ();
  }

  // Zoom keeping the point under (cx, cy) fixed
  function zoomAt(next, cx, cy) {
    const r = stage.getBoundingClientRect();
    const px = cx - (r.left + r.width / 2);
    const py = cy - (r.top + r.height / 2);
    const s = clamp(next, 1, Z.max);
    const k = s / Z.s;
    Z.x = px - (px - Z.x) * k;
    Z.y = py - (py - Z.y) * k;
    Z.s = s;
    if (Z.s <= 1.001) { Z.s = 1; Z.x = 0; Z.y = 0; }
    clampZ();
    applyZ();
  }

  function zoomBy(f) {
    const r = stage.getBoundingClientRect();
    zoomAt(Z.s * f, r.left + r.width / 2, r.top + r.height / 2);
  }

  function setupGestures() {
    const ptrs = new Map();
    let startDist = 0;
    let startS = 1;
    let pan = null;
    let swipe = null;
    let moved = false;
    let pinched = false;
    let lastTap = { t: 0, x: 0, y: 0 };

    stage.addEventListener('pointerdown', (e) => {
      stage.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (ptrs.size === 1) {
        moved = false;
        pinched = false;
        pan = { x: e.clientX, y: e.clientY, zx: Z.x, zy: Z.y };
        swipe = { x: e.clientX, y: e.clientY, t: Date.now() };
      } else if (ptrs.size === 2) {
        const [a, b] = Array.from(ptrs.values());
        startDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        startS = Z.s;
        pinched = true;
        moved = true;
        pan = null;
        swipe = null;
      }
    });

    stage.addEventListener('pointermove', (e) => {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (ptrs.size === 2) {
        const [a, b] = Array.from(ptrs.values());
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        zoomAt(startS * (d / startDist), (a.x + b.x) / 2, (a.y + b.y) / 2);
      } else if (ptrs.size === 1 && pan) {
        const dx = e.clientX - pan.x;
        const dy = e.clientY - pan.y;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
        if (Z.s > 1.01) {
          Z.x = pan.zx + dx;
          Z.y = pan.zy + dy;
          clampZ();
          applyZ();
        }
      }
    });

    const end = (e) => {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.delete(e.pointerId);
      if (ptrs.size > 0) return;
      const now = Date.now();
      if (!moved && !pinched) {
        const near = Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 32;
        if (now - lastTap.t < 320 && near) {
          lastTap.t = 0;
          if (Z.s > 1.01) zoomAt(1, e.clientX, e.clientY); else zoomAt(2.6, e.clientX, e.clientY);
        } else {
          lastTap = { t: now, x: e.clientX, y: e.clientY };
          setTimeout(() => {
            if (lastTap.t === now) viewer.classList.toggle('chrome-hidden');
          }, 330);
        }
      } else if (swipe && !pinched && Z.s <= 1.01 && e.type === 'pointerup') {
        const dx = e.clientX - swipe.x;
        const dy = e.clientY - swipe.y;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && now - swipe.t < 700) nav(dx < 0 ? 1 : -1);
      }
      pan = null;
      swipe = null;
    };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);

    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoomAt(Z.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), e.clientX, e.clientY);
    }, { passive: false });
  }

  // ---------------------------------------------------------------- viewing
  function paintChrome(it) {
    $('v-name').textContent = it.ownerName;
    $('v-sub').textContent = formatDate(it.createdAt) + ' - ' + (it.visibility === 'public' ? 'Public' : 'Members only');
    const vis = $('v-vis');
    vis.classList.toggle('hidden', !it.isOwner);
    vis.classList.toggle('public', it.visibility === 'public');
    vis.querySelector('.ic').innerHTML = icon(it.visibility === 'public' ? 'globe' : 'lock', 20);
    vis.setAttribute('aria-label', it.visibility === 'public'
      ? 'Public. Tap to make members only'
      : 'Members only. Tap to make public');
    $('v-del').classList.toggle('hidden', !it.isOwner);
    $('v-del').classList.add('danger');
    $('v-dl').setAttribute('aria-label', it.isOwner ? 'Download original' : 'Download 2048 px copy');
  }

  async function showAt(i) {
    current = i;
    const it = items[i];
    const token = ++loadToken;
    resetZoom();
    sizeImg();
    img.alt = 'Photo by ' + it.ownerName;
    const cached = dispCache.get(it.id);
    if (cached) {
      img.src = cached.url;
      img.classList.remove('lo');
      spin(false);
    } else {
      const t = thumbSrc(it.id);
      if (t) img.src = t; else img.removeAttribute('src');
      img.classList.add('lo');
      spin(true);
    }
    paintChrome(it);
    $('v-prev').disabled = i <= 0;
    $('v-next').disabled = i >= items.length - 1 && !hasMore;
    if (i >= items.length - 3) loadMore();
    if (cached) { prefetch(i + 1); return; }
    try {
      const rec = await getDisplay(it);
      if (token !== loadToken) return;
      img.src = rec.url;
      img.classList.remove('lo');
      spin(false);
      prefetch(i + 1);
    } catch (e) {
      if (token !== loadToken) return;
      spin(false);
      toast('Could not load the full photo. ' + explain(e), 4200);
    }
  }

  function openViewer(i) {
    if (i < 0 || !items[i]) return;
    lastFocus = document.activeElement;
    viewerOpen = true;
    viewer.classList.remove('hidden', 'chrome-hidden');
    document.body.classList.add('no-scroll');
    try { history.pushState({ v: 1 }, ''); historyPushed = true; } catch { historyPushed = false; }
    showAt(i);
    $('v-close').focus();
  }

  function closeViewer(fromPop) {
    if (!viewerOpen) return;
    viewerOpen = false;
    loadToken++;
    viewer.classList.add('hidden');
    document.body.classList.remove('no-scroll');
    closeSheet('details');
    img.removeAttribute('src');
    if (!fromPop && historyPushed) {
      historyPushed = false;
      history.back();
    } else {
      historyPushed = false;
    }
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch { /* element gone */ } }
  }

  function nav(d) {
    const n = current + d;
    if (n < 0) return;
    if (n >= items.length) {
      if (hasMore) { loadMore(); toast('Loading more photos...', 1600); }
      return;
    }
    showAt(n);
  }

  // ---------------------------------------------------------------- details
  function metaCell(k, v, wide) {
    const cell = document.createElement('div');
    cell.className = 'meta-cell' + (wide ? ' wide' : '');
    const kEl = document.createElement('div');
    kEl.className = 'meta-k';
    kEl.textContent = k;
    const vEl = document.createElement('div');
    vEl.className = 'meta-v';
    if (v instanceof Node) vEl.appendChild(v); else vEl.textContent = String(v);
    cell.append(kEl, vEl);
    return cell;
  }

  function showDetails() {
    const it = items[current];
    if (!it) return;
    const grid2 = $('meta');
    grid2.textContent = '';
    const d = capturedDate(it.createdAt);
    const off = (/([+-]\d{2}:\d{2}|Z)$/.exec(String(it.createdAt)) || [])[1];
    const rows = [
      ['Photographer', it.ownerName],
      ['Captured', d ? formatDate(it.createdAt) + (off ? ' (UTC' + (off === 'Z' ? '+00:00' : off) + ')' : '') : it.createdAt],
      ['Visibility', it.visibility === 'public' ? 'Public' : 'Members only'],
      ['Dimensions', it.width && it.height ? it.width + ' x ' + it.height + ' px' : 'Unknown'],
      ['Original size', RT.util.fmtBytes(it.size) || 'Unknown'],
      ['Download', it.isOwner ? 'Original' : '2048 px copy'],
      ['Zoom', it.zoom ? it.zoom + 'x' : 'Not reported'],
      ['Filter', it.filter || 'None'],
      ['Camera', it.camera || 'Unknown'],
      ['Device', it.device || 'Unknown'],
      ['ISO', it.iso || 'Not reported'],
      ['Shutter', it.shutter || 'Not reported'],
      ['Orientation', it.orientation || 'Unknown'],
      ['Color space', String(it.colorSpace || 'srgb').toLowerCase() === 'srgb' ? 'sRGB' : it.colorSpace],
      ['Copyright', it.copyright || 'None']
    ];
    rows.forEach(([k, v]) => grid2.appendChild(metaCell(k, v)));

    if (it.isOwner) {
      // Only the owner ever receives location and email from the server
      let loc = 'Not saved';
      if (typeof it.latitude === 'number' && typeof it.longitude === 'number') {
        const a = document.createElement('a');
        a.href = 'https://www.openstreetmap.org/?mlat=' + it.latitude + '&mlon=' + it.longitude +
          '#map=16/' + it.latitude + '/' + it.longitude;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = it.latitude + ', ' + it.longitude;
        loc = a;
      }
      grid2.appendChild(metaCell('Location (only you)', loc, true));
      grid2.appendChild(metaCell('Email (only you)', it.email || 'Unknown', true));
    }

    const actions = $('details-actions');
    actions.textContent = '';
    if (it.isOwner) {
      const vis = document.createElement('button');
      vis.type = 'button';
      vis.className = 'btn-secondary';
      vis.textContent = it.visibility === 'public' ? 'Make members only' : 'Make public';
      vis.addEventListener('click', () => { closeSheet('details'); changeVisibility(it); });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn-danger';
      del.textContent = 'Delete';
      del.addEventListener('click', () => { closeSheet('details'); deletePhoto(it); });
      actions.append(vis, del);
    }
    openSheet('details');
  }

  // ---------------------------------------------------------- owner actions
  async function changeVisibility(it) {
    const to = it.visibility === 'public' ? 'members' : 'public';
    if (to === 'public') {
      const ok = await confirmDialog({
        title: 'Make this photo public?',
        text: 'Anyone can see it and download the 2048 px copy, even without signing in. Your location and email stay private.',
        ok: 'Make public'
      });
      if (!ok) return;
    }
    const prev = it.visibility;
    const paint = () => {
      refreshTile(it);
      if (items[current] === it) paintChrome(it);
    };
    it.visibility = to;
    paint();
    try {
      await RT.Api.call('setVisibility', { id: it.id, visibility: to }, { auth: 'required' });
      toast(to === 'public' ? 'Photo is now public' : 'Photo is now members only', 2400);
    } catch (e) {
      it.visibility = prev;
      paint();
      toast(explain(e), 4200);
      if (e.code === 'auth') openAccount();
    }
  }

  async function deletePhoto(it) {
    const ok = await confirmDialog({
      title: 'Delete this photo?',
      text: 'The original and the smaller copies are removed permanently. This cannot be undone.',
      ok: 'Delete',
      danger: true
    });
    if (!ok) return;
    toast('Deleting...', 1800);
    try {
      await RT.Api.call('delete', { id: it.id }, { auth: 'required', timeoutMs: 180000 });
    } catch (e) {
      toast('Could not delete. ' + explain(e), 4200);
      if (e.code === 'auth') openAccount();
      return;
    }
    const idx = items.indexOf(it);
    items.splice(idx, 1);
    seen.delete(it.id);
    const t = tileFor(it.id);
    if (t) t.remove();
    const rec = dispCache.get(it.id);
    if (rec) { URL.revokeObjectURL(rec.url); dispCache.delete(it.id); }
    toast('Photo deleted', 2200);
    if (viewerOpen) {
      if (!items.length) closeViewer();
      else showAt(Math.min(idx, items.length - 1));
    }
    if (!items.length && !hasMore) {
      showState(scope === 'mine'
        ? 'You have not uploaded any photos yet. Take one with the camera.'
        : 'No photos to show yet.');
    }
  }

  async function downloadCurrent() {
    const it = items[current];
    if (!it) return;
    const variant = it.isOwner ? 'original' : 'display';
    toast(variant === 'original' ? 'Preparing the original...' : 'Preparing the 2048 px copy...', 2600);
    try {
      const cached = dispCache.get(it.id);
      const blob = (variant === 'display' && cached) ? cached.blob : await fetchImageBlob(it.id, variant, true);
      saveBlob(blob, fileName(it));
    } catch (e) {
      toast('Download failed. ' + explain(e), 4200);
    }
  }

  // ----------------------------------------------------------------- wiring
  function wire() {
    $('tab-all').addEventListener('click', () => {
      if (scope === 'all') return;
      setScope('all');
      reset();
    });
    $('tab-mine').addEventListener('click', () => {
      if (scope === 'mine') return;
      if (!member()) { openAccount('Sign in to see your photos.'); return; }
      setScope('mine');
      reset();
    });
    $('account-btn').addEventListener('click', () => openAccount());
    $('banner-btn').addEventListener('click', () => openAccount());
    $('acc-signout').addEventListener('click', () => {
      RT.Auth.signOut();
      closeSheet('account');
      toast('Signed out', 2000);
    });

    $('v-close').addEventListener('click', () => closeViewer());
    $('v-prev').addEventListener('click', () => nav(-1));
    $('v-next').addEventListener('click', () => nav(1));
    $('v-info').addEventListener('click', showDetails);
    $('v-dl').addEventListener('click', downloadCurrent);
    $('v-vis').addEventListener('click', () => { if (items[current]) changeVisibility(items[current]); });
    $('v-del').addEventListener('click', () => { if (items[current]) deletePhoto(items[current]); });
    $('z-in').addEventListener('click', () => zoomBy(1.4));
    $('z-out').addEventListener('click', () => zoomBy(1 / 1.4));
    $('z-reset').addEventListener('click', resetZoom);

    document.querySelectorAll('[data-close]').forEach((b) => {
      b.addEventListener('click', () => closeSheet(b.dataset.close));
    });
    document.querySelectorAll('.sheet-backdrop').forEach((bd) => {
      if (bd.id === 'confirm') return;
      bd.addEventListener('click', (e) => { if (e.target === bd) bd.classList.add('hidden'); });
    });

    window.addEventListener('popstate', () => {
      if (viewerOpen) { historyPushed = false; closeViewer(true); }
    });
    window.addEventListener('resize', () => {
      if (!viewerOpen) return;
      sizeImg();
      clampZ();
      applyZ();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const c = $('confirm');
        if (!c.classList.contains('hidden') && c.cancelConfirm) { c.cancelConfirm(); return; }
        const open = document.querySelector('.sheet-backdrop:not(.hidden)');
        if (open) { open.classList.add('hidden'); return; }
        if (viewerOpen) closeViewer();
        return;
      }
      if (!viewerOpen || anySheetOpen()) return;
      if (e.key === 'ArrowLeft') nav(-1);
      else if (e.key === 'ArrowRight') nav(1);
      else if (e.key === '+' || e.key === '=') zoomBy(1.4);
      else if (e.key === '-') zoomBy(1 / 1.4);
      else if (e.key === '0') resetZoom();
    });

    setupGestures();
  }

  // ------------------------------------------------------------------- boot
  function boot() {
    hydrateIcons();
    if (!RT) {
      showState('The gallery could not start. Check that core.js loads.');
      return;
    }
    RT.Auth.init();
    identity = currentIdentity();
    RT.Auth.onChange(onAuth);
    paintAccountButton();
    paintBanner();
    wire();
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((ents) => {
        if (ents[0].isIntersecting) loadMore();
      }, { rootMargin: '800px 0px' }).observe(sentinel);
    } else {
      window.addEventListener('scroll', checkSentinel, { passive: true });
    }
    loadMore();
  }

  boot();
})();
