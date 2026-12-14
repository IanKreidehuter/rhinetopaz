// Automatic upload queue.
// Every photo is stored in IndexedDB first (original, 2048 px and 400 px copies), then
// uploaded one at a time with progress. Anything that fails stays queued and retries
// with back-off, on reconnect, on sign-in, and when the page becomes visible again.
// Videos never enter this queue; they stay on the phone.
window.RT.Uploader = (function () {
  'use strict';

  const RT = window.RT;
  const CFG = window.CameraConfig || {};
  const UP = CFG.upload || {};
  const DELAYS = (UP.retryDelaysMs && UP.retryDelaysMs.length) ? UP.retryDelaysMs : [5000, 15000, 60000];
  const MAX_BYTES = (CFG.maxUploadRawMB || 32) * 1024 * 1024;
  // Server answers that will never succeed on retry
  const PERMANENT = new Set(['bad_request', 'too_large', 'has_metadata', 'forbidden']);

  // ------------------------------------------------------------ storage
  const memQ = new Map();
  const memB = new Map();
  let dbPromise = null;

  function openDb() {
    const open = new Promise((resolve, reject) => {
      if (!window.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
      const req = indexedDB.open('rt-camera', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('queue', { keyPath: 'id' });
        req.result.createObjectStore('blobs', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('IndexedDB timeout')), 4000));
    return Promise.race([open, timeout]);
  }

  function db() {
    if (!dbPromise) dbPromise = openDb().catch(() => null);
    return dbPromise;
  }

  function run(mode, fn, memFn) {
    return db().then((d) => {
      if (!d) return memFn();
      return new Promise((resolve, reject) => {
        const t = d.transaction(['queue', 'blobs'], mode);
        let out;
        const r = fn(t.objectStore('queue'), t.objectStore('blobs'));
        if (r) r.onsuccess = () => { out = r.result; };
        t.oncomplete = () => resolve(out);
        t.onabort = t.onerror = () => reject(t.error || new Error('IndexedDB error'));
      });
    });
  }

  const store = {
    add(row, blobs) {
      return run('readwrite',
        (q, b) => { b.put(Object.assign({ id: row.id }, blobs)); return q.put(row); },
        () => { memB.set(row.id, blobs); memQ.set(row.id, row); });
    },
    putRow(row) {
      return run('readwrite', (q) => q.put(row), () => { memQ.set(row.id, row); });
    },
    rows() {
      return run('readonly', (q) => q.getAll(), () => Array.from(memQ.values()));
    },
    row(id) {
      return run('readonly', (q) => q.get(id), () => memQ.get(id));
    },
    blobs(id) {
      return run('readonly', (q, b) => b.get(id), () => memB.get(id));
    },
    remove(id) {
      return run('readwrite', (q, b) => { b.delete(id); return q.delete(id); },
        () => { memQ.delete(id); memB.delete(id); });
    }
  };

  // -------------------------------------------------------------- state
  const live = new Map();     // id -> { id, status, progress, error, attempts, nextAt, ownerSub, createdAtMs }
  const held = new Set();     // ids waiting for their GPS fix
  const subs = new Set();
  let pumping = false;
  let timer = 0;

  function emit(ev) {
    subs.forEach((fn) => { try { fn(ev); } catch { /* subscriber error */ } });
  }

  function setLive(id, patch) {
    const s = Object.assign(live.get(id) || { id }, patch);
    live.set(id, s);
    emit(Object.assign({}, s));
  }

  function isConfigured() {
    return !!(CFG.appsScriptUrl && CFG.googleClientId);
  }

  function summary() {
    const now = Date.now();
    const out = { pending: 0, uploading: 0, waitingAuth: 0, failed: 0, retrying: 0, configured: isConfigured(), lastError: '' };
    live.forEach((s) => {
      if (s.error) out.lastError = s.error;
      if (s.status === 'failed') { out.failed++; return; }
      out.pending++;
      if (s.status === 'uploading') out.uploading++;
      if (s.status === 'waiting-auth') out.waitingAuth++;
      if (s.status === 'queued' && s.nextAt > now) out.retrying++;
    });
    return out;
  }

  // ------------------------------------------------------------ enqueue
  async function enqueue(meta, blobs, opts) {
    opts = opts || {};
    const total = blobs.original.size +
      (blobs.display !== blobs.original ? blobs.display.size : 0) +
      (blobs.thumb !== blobs.display && blobs.thumb !== blobs.original ? blobs.thumb.size : 0);

    if (total > MAX_BYTES) {
      const msg = 'Too large to upload (' + RT.util.fmtBytes(total) + '). Kept on this phone only.';
      emit({ id: meta.id, status: 'failed', progress: 0, error: msg, attempts: 0 });
      return { ok: false, error: msg };
    }

    const bufs = {
      original: await blobs.original.arrayBuffer(),
      display: blobs.display === blobs.original ? null : await blobs.display.arrayBuffer(),
      thumb: (blobs.thumb === blobs.display || blobs.thumb === blobs.original) ? null : await blobs.thumb.arrayBuffer()
    };
    const row = {
      id: meta.id,
      ownerSub: opts.ownerSub || null,
      createdAtMs: Date.now(),
      status: 'queued',
      attempts: 0,
      nextAt: 0,
      error: '',
      meta,
      bytes: total
    };
    await store.add(row, bufs);
    if (opts.hold) held.add(meta.id);
    setLive(meta.id, {
      status: 'queued', progress: 0, error: '', attempts: 0, nextAt: 0,
      ownerSub: row.ownerSub, createdAtMs: row.createdAtMs
    });
    if (!opts.hold) pump();
    return { ok: true };
  }

  // Called when the GPS fix settled (or failed); merges the result and lets the upload start.
  async function release(id, patch) {
    held.delete(id);
    try {
      const row = await store.row(id);
      if (row && patch) {
        row.meta = Object.assign({}, row.meta, patch);
        await store.putRow(row);
      }
    } catch { /* keep going without the patch */ }
    pump();
  }

  // --------------------------------------------------------------- pump
  function schedule() {
    clearTimeout(timer);
    const now = Date.now();
    let soonest = Infinity;
    live.forEach((s) => {
      if (s.status === 'queued' && !held.has(s.id) && s.nextAt > now) soonest = Math.min(soonest, s.nextAt);
    });
    if (soonest < Infinity) timer = setTimeout(pump, Math.max(500, soonest - now + 50));
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    clearTimeout(timer);
    try {
      if (!isConfigured()) return;
      for (;;) {
        if (!navigator.onLine) break;
        const cand = Array.from(live.values()).filter((s) => !held.has(s.id) && s.status !== 'failed');
        if (!cand.length) break;
        const user = RT.Auth.user();
        if (!user) {
          cand.forEach((s) => { if (s.status !== 'waiting-auth') setLive(s.id, { status: 'waiting-auth', progress: 0 }); });
          break;
        }
        const now = Date.now();
        const mine = cand.filter((s) => !s.ownerSub || s.ownerSub === user.sub);
        cand.filter((s) => s.ownerSub && s.ownerSub !== user.sub).forEach((s) => {
          if (s.status !== 'waiting-auth') {
            setLive(s.id, { status: 'waiting-auth', error: 'This photo belongs to another Google account.' });
          }
        });
        const next = mine
          .filter((s) => (s.nextAt || 0) <= now)
          .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0))[0];
        if (!next) break;
        const r = await uploadOne(next.id);
        if (r === 'auth') break;
      }
    } finally {
      pumping = false;
      schedule();
    }
  }

  async function uploadOne(id) {
    let row = null;
    let blobs = null;
    try {
      row = await store.row(id);
      blobs = await store.blobs(id);
    } catch { /* treated as missing below */ }
    if (!row || !blobs) {
      live.delete(id);
      try { await store.remove(id); } catch { /* ignore */ }
      emit({ id, status: 'gone' });
      return 'skip';
    }

    setLive(id, { status: 'uploading', progress: 0, error: '' });
    const token = await RT.Auth.getToken();
    if (!token) {
      setLive(id, { status: 'waiting-auth', progress: 0, error: 'Sign in to finish uploading.' });
      return 'auth';
    }

    let creep = 0;
    try {
      const original = await RT.util.bufToB64(blobs.original);
      const display = blobs.display ? await RT.util.bufToB64(blobs.display) : null;
      const thumb = blobs.thumb ? await RT.util.bufToB64(blobs.thumb) : null;

      const res = await RT.Api.call('upload', { meta: row.meta, images: { original, display, thumb } }, {
        auth: 'required',
        timeoutMs: UP.requestTimeoutMs || 300000,
        onUploadProgress: (p) => setLive(id, { progress: Math.min(0.9, p * 0.9) }),
        onUploadDone: () => {
          // Bytes are sent; the server is now writing to GitHub. Creep toward 98%.
          creep = setInterval(() => {
            const cur = (live.get(id) || {}).progress || 0.9;
            setLive(id, { progress: cur + (0.98 - cur) * 0.08 });
          }, 450);
        }
      });
      clearInterval(creep);
      await store.remove(id);
      // Remove first so subscribers (pill, counts) already see the finished state.
      const doneEv = Object.assign({}, live.get(id), {
        id, status: 'done', progress: 1, error: '', duplicate: !!(res && res.duplicate)
      });
      live.delete(id);
      emit(doneEv);
      return 'ok';
    } catch (e) {
      clearInterval(creep);
      const msg = (e && e.message) || 'Upload failed';

      if (e.code === 'auth') {
        RT.Auth.markExpired();
        setLive(id, { status: 'waiting-auth', progress: 0, error: 'Sign-in was rejected: ' + msg });
        return 'auth';
      }
      if (PERMANENT.has(e.code)) {
        row.status = 'failed';
        row.error = msg;
        try { await store.putRow(row); } catch { /* ignore */ }
        setLive(id, { status: 'failed', progress: 0, error: msg });
        return 'fail';
      }
      if (e.code === 'network' && !navigator.onLine) {
        setLive(id, { status: 'queued', progress: 0, error: 'Offline. Will upload when back online.', nextAt: 0 });
        return 'retry';
      }
      row.attempts = (row.attempts || 0) + 1;
      row.nextAt = Date.now() + DELAYS[Math.min(row.attempts - 1, DELAYS.length - 1)];
      row.status = 'queued';
      row.error = msg;
      try { await store.putRow(row); } catch { /* ignore */ }
      setLive(id, { status: 'queued', progress: 0, error: msg, attempts: row.attempts, nextAt: row.nextAt });
      return 'retry';
    }
  }

  // ------------------------------------------------------------- actions
  async function retryNow() {
    for (const s of Array.from(live.values())) {
      if (s.status === 'queued' && s.nextAt) {
        try {
          const row = await store.row(s.id);
          if (row) { row.nextAt = 0; await store.putRow(row); }
        } catch { /* ignore */ }
        setLive(s.id, { nextAt: 0 });
      }
    }
    pump();
  }

  async function retryFailed() {
    for (const s of Array.from(live.values())) {
      if (s.status !== 'failed') continue;
      try {
        const row = await store.row(s.id);
        if (row) { row.status = 'queued'; row.attempts = 0; row.nextAt = 0; row.error = ''; await store.putRow(row); }
      } catch { /* ignore */ }
      setLive(s.id, { status: 'queued', attempts: 0, nextAt: 0, error: '' });
    }
    pump();
  }

  async function discardFailed() {
    for (const s of Array.from(live.values())) {
      if (s.status !== 'failed') continue;
      try { await store.remove(s.id); } catch { /* ignore */ }
      live.delete(s.id);
      emit({ id: s.id, status: 'gone' });
    }
  }

  async function init() {
    let rows = [];
    try { rows = await store.rows(); } catch { rows = []; }
    rows.forEach((r) => {
      live.set(r.id, {
        id: r.id,
        status: r.status === 'failed' ? 'failed' : 'queued',
        progress: 0,
        error: r.error || '',
        attempts: r.attempts || 0,
        nextAt: r.nextAt || 0,
        ownerSub: r.ownerSub || null,
        createdAtMs: r.createdAtMs || 0
      });
    });
    window.addEventListener('online', pump);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) pump(); });
    RT.Auth.onChange(() => pump());
    emit({ id: '', status: 'init' });
    pump();
  }

  return {
    init,
    enqueue,
    release,
    pump,
    retryNow,
    retryFailed,
    discardFailed,
    summary,
    isConfigured,
    state: (id) => live.get(id) || null,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    }
  };
})();
