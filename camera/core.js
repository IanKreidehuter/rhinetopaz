// Shared by the camera and the gallery:
//   RT.Auth - Google Sign-In session (ID token kept in localStorage, refreshed on demand)
//   RT.Api  - Apps Script JSON client (POST as text/plain, no CORS preflight)
//   RT.util - small helpers
// The same Api contract can be reused by a future native app.
window.RT = (function () {
  'use strict';

  const CFG = window.CameraConfig || {};
  const SESSION_KEY = 'rt_session';
  const GIS_SRC = 'https://accounts.google.com/gsi/client';

  function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* blocked */ } }
  function safeDel(k) { try { localStorage.removeItem(k); } catch { /* blocked */ } }
  const nowSec = () => Math.floor(Date.now() / 1000);

  function makeError(code, message, retryable) {
    const e = new Error(message || code);
    e.code = code;
    e.retryable = !!retryable;
    return e;
  }

  // ---------------------------------------------------------------- util
  const util = {
    fmtBytes(n) {
      if (!n && n !== 0) return '';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1048576).toFixed(2) + ' MB';
    },
    bufToB64(buf, mime) {
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => {
          const s = String(r.result);
          resolve(s.slice(s.indexOf(',') + 1));
        };
        r.onerror = () => reject(makeError('encode', 'Could not read image data', false));
        r.readAsDataURL(new Blob([buf], { type: mime || 'image/jpeg' }));
      });
    },
    async b64ToBlob(b64, mime) {
      const res = await fetch('data:' + (mime || 'image/jpeg') + ';base64,' + b64);
      return res.blob();
    },
    parseJwt(token) {
      try {
        const p = String(token).split('.');
        if (p.length !== 3) return null;
        let s = p[1].replace(/-/g, '+').replace(/_/g, '/');
        while (s.length % 4) s += '=';
        const bin = atob(s);
        const txt = decodeURIComponent(Array.prototype.map.call(bin, (c) =>
          '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join(''));
        return JSON.parse(txt);
      } catch {
        return null;
      }
    }
  };

  // ---------------------------------------------------------------- Auth
  const listeners = new Set();
  let session = null;       // { token, exp, sub, name, email, picture }
  let gisPromise = null;
  let waiter = null;
  let refreshing = null;

  function loadSession() {
    const raw = safeGet(SESSION_KEY);
    if (!raw) return null;
    try {
      const s = JSON.parse(raw);
      if (s && s.token && s.sub) return s;
    } catch { /* ignore */ }
    return null;
  }

  function currentUser() {
    if (!session) return null;
    return {
      sub: session.sub,
      name: session.name,
      email: session.email,
      picture: session.picture,
      expired: session.exp - nowSec() <= 30
    };
  }

  function emit() {
    const u = currentUser();
    listeners.forEach((fn) => { try { fn(u); } catch { /* listener error */ } });
  }

  function handleCredential(resp) {
    const token = resp && resp.credential;
    const c = token && util.parseJwt(token);
    if (!c || !c.sub || (CFG.googleClientId && c.aud !== CFG.googleClientId)) {
      if (waiter) waiter(null);
      return;
    }
    session = {
      token,
      exp: Number(c.exp) || 0,
      sub: String(c.sub),
      name: c.name || String(c.email || '').split('@')[0] || 'Member',
      email: c.email || '',
      picture: c.picture || ''
    };
    safeSet(SESSION_KEY, JSON.stringify(session));
    if (waiter) waiter(token);
    emit();
  }

  function loadGis() {
    if (gisPromise) return gisPromise;
    gisPromise = new Promise((resolve, reject) => {
      if (!CFG.googleClientId) {
        reject(makeError('config', 'googleClientId is not set in config.js', false));
        return;
      }
      if (window.google && google.accounts && google.accounts.id) { resolve(); return; }
      const s = document.createElement('script');
      s.src = GIS_SRC;
      s.async = true;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => reject(makeError('gis', 'Google Sign-In could not load. Check your connection.', true));
      document.head.appendChild(s);
    }).then(() => {
      google.accounts.id.initialize({
        client_id: CFG.googleClientId,
        callback: handleCredential,
        auto_select: true,
        cancel_on_tap_outside: false,
        itp_support: true
      });
    }).catch((e) => {
      gisPromise = null;
      throw e;
    });
    return gisPromise;
  }

  // Ask Google for a fresh ID token without user interaction (works when the
  // Google account is still signed in on this device). Resolves null on failure.
  function refresh(timeoutMs) {
    if (refreshing) return refreshing;
    refreshing = new Promise((resolve) => {
      let timer = 0;
      const done = (tok) => {
        clearTimeout(timer);
        waiter = null;
        resolve(tok || null);
      };
      timer = setTimeout(() => done(null), timeoutMs || 8000);
      loadGis().then(() => {
        waiter = done;
        try { google.accounts.id.prompt(); } catch { done(null); }
      }).catch(() => done(null));
    }).finally(() => { refreshing = null; });
    return refreshing;
  }

  async function getToken() {
    if (!session) return null;
    if (session.exp - nowSec() > 90) return session.token;
    return refresh();
  }

  const Auth = {
    isConfigured() { return !!CFG.googleClientId; },
    user: currentUser,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    init() {
      session = loadSession();
      emit();
      if (session && CFG.googleClientId && session.exp - nowSec() <= 90) {
        refresh().then(emit);
      }
    },
    getToken,
    // Valid token right now, or null. Never waits for a refresh (used for reads).
    peekToken() {
      return session && session.exp - nowSec() > 90 ? session.token : null;
    },
    refresh,
    // Server said the token is bad: keep the profile, force a new token next time.
    markExpired() {
      if (!session) return;
      session.exp = 0;
      safeSet(SESSION_KEY, JSON.stringify(session));
      emit();
    },
    async mountButton(el, opts) {
      el.textContent = '';
      try {
        await loadGis();
      } catch (e) {
        el.textContent = e.message;
        return false;
      }
      const w = Math.max(200, Math.min(el.clientWidth || 280, 400));
      google.accounts.id.renderButton(el, Object.assign({
        type: 'standard', theme: 'filled_black', size: 'large',
        shape: 'pill', text: 'signin_with', logo_alignment: 'left', width: w
      }, opts || {}));
      return true;
    },
    signOut() {
      session = null;
      safeDel(SESSION_KEY);
      try { if (window.google && google.accounts) google.accounts.id.disableAutoSelect(); } catch { /* ignore */ }
      emit();
    }
  };

  // ----------------------------------------------------------------- Api
  // Contract: POST text/plain JSON { action, idToken?, ...payload }
  //           -> { ok:true, data } | { ok:false, error:{ code, message, retryable } }
  function rawCall(action, payload, token, opts) {
    return new Promise((resolve, reject) => {
      if (!CFG.appsScriptUrl) {
        reject(makeError('config', 'appsScriptUrl is not set in config.js', false));
        return;
      }
      const body = JSON.stringify(Object.assign({}, payload || {}, { action, idToken: token || undefined }));
      const xhr = new XMLHttpRequest();
      xhr.open('POST', CFG.appsScriptUrl, true);
      xhr.setRequestHeader('Content-Type', 'text/plain;charset=utf-8');
      xhr.timeout = opts.timeoutMs || 60000;
      if (opts.onUploadProgress && xhr.upload) {
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) opts.onUploadProgress(e.loaded / e.total); };
        xhr.upload.onload = () => { if (opts.onUploadDone) opts.onUploadDone(); };
      }
      xhr.onload = () => {
        let json = null;
        try { json = JSON.parse(xhr.responseText); } catch { /* not json */ }
        if (!json) {
          reject(makeError('bad_response',
            'The backend did not return JSON. Check the Apps Script deployment (Execute as: Me, Who has access: Anyone).', true));
          return;
        }
        if (json.ok) { resolve(json.data); return; }
        const er = json.error || {};
        reject(makeError(er.code || 'server_error', er.message || 'Server error', !!er.retryable));
      };
      xhr.onerror = () => reject(makeError('network', 'Network error. Check your connection.', true));
      xhr.ontimeout = () => reject(makeError('timeout', 'The server took too long to respond.', true));
      xhr.send(body);
    });
  }

  // opts.auth: 'required' | 'optional' (default) | 'none'
  async function call(action, payload, opts) {
    opts = opts || {};
    const mode = opts.auth || 'optional';
    let token = null;
    if (mode !== 'none') token = opts.noRefresh ? Auth.peekToken() : await getToken();
    if (mode === 'required' && !token) throw makeError('auth', 'Sign in required', false);
    try {
      return await rawCall(action, payload, token, opts);
    } catch (e) {
      // An expired/rejected token on a read: fall back to the signed-out view once.
      if (e.code === 'auth' && token && mode === 'optional') {
        Auth.markExpired();
        return rawCall(action, payload, null, opts);
      }
      throw e;
    }
  }

  return { Auth, Api: { call }, util, makeError };
})();
