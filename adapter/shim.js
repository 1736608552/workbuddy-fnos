/*
 * WorkBuddy NAS browser shim.
 *
 * The desktop renderer expects the Electron preload to expose
 * `window.workbuddyDesktop` plus a handful of `__wb*` globals, and it asks the
 * preload for a MessagePort connected to the daemon.  In the NAS build there is
 * no preload, so this script provides the same surface and bridges the
 * MessagePort traffic to the adapter server over WebSocket.
 */
(function () {
  'use strict';

  // LAN HTTP origins (e.g. http://<NAS-IP>:28471) are not secure contexts,
  // so browsers do not expose crypto.randomUUID there.  The renderer calls it
  // directly for loginSessionId and other IDs; without this the login click
  // throws before any request is sent.
  (function ensureRandomUUID() {
    try {
      var c = window.crypto || (window.crypto = {});
      if (typeof c.randomUUID === 'function') return;
      c.randomUUID = function () {
        var b = new Uint8Array(16);
        if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
        else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        var h = Array.prototype.map.call(b, function (x) {
          return x.toString(16).padStart(2, '0');
        }).join('');
        return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
      };
    } catch (e) {}
  })();

  var APP_VERSION = '5.11.8';
  var pathToken = (location.pathname.split('/')[1] || '');
  var TOKEN = new URLSearchParams(location.search).get('token') || pathToken;
  var WS_BASE = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/_wb/ws';
  if (TOKEN) WS_BASE += '?token=' + encodeURIComponent(TOKEN);

  function wsUrl(mode) {
    return WS_BASE + (WS_BASE.indexOf('?') >= 0 ? '&' : '?') + 'mode=' + mode;
  }

  function uid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'wb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function machineId() {
    var key = 'workbuddy.nas.machineId';
    try {
      var v = localStorage.getItem(key);
      if (!v) { v = uid(); localStorage.setItem(key, v); }
      return v;
    } catch (e) { return 'nas-machine'; }
  }

  // -------------------------------------------------------------------------
  // Event bus (preload's `host.events` / `__wbOn` / `ipcRenderer.on`)
  // -------------------------------------------------------------------------
  var hostEventHandlers = new Map();   // event -> Set(handler)
  var wbEventHandlers = new Map();     // channel -> Set(handler)
  var ipcEventHandlers = new Map();    // channel -> Set(handler)
  var wbEventBridgeCallbacks = new Set();

  function addHandler(map, key, handler) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(handler);
    return function () { map.get(key) && map.get(key).delete(handler); };
  }
  function emit(map, key, payload) {
    var set = map.get(key);
    if (!set) return;
    for (var handler of Array.from(set)) {
      try { handler(payload); } catch (e) { console.error('[wb-shim] event handler failed', key, e); }
    }
  }

  function showAuthBanner(url) {
    window.__wbAuthUrl = url;
    try {
      // Best-effort: the event arrives after the click, so popup blockers may
      // reject this.  The banner stays available either way.
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {}
    var id = 'wb-auth-banner';
    var old = document.getElementById(id);
    if (old) old.remove();
    var box = document.createElement('div');
    box.id = id;
    box.style.cssText = [
      'position:fixed', 'top:14px', 'left:50%', 'transform:translateX(-50%)',
      'z-index:2147483647', 'max-width:min(720px,92vw)', 'box-sizing:border-box',
      'padding:12px 16px', 'border-radius:10px', 'background:#0f6f5c', 'color:#fff',
      'font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'box-shadow:0 8px 28px rgba(0,0,0,.28)', 'display:flex', 'gap:12px',
      'align-items:center', 'flex-wrap:wrap'
    ].join(';');
    var text = document.createElement('span');
    text.textContent = 'WorkBuddy 需要登录。若浏览器没有自动打开，请点击右侧按钮完成登录。';
    var link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '打开登录页';
    link.style.cssText = 'color:#fff;font-weight:600;text-decoration:underline;white-space:nowrap';
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.style.cssText = 'margin-left:auto;background:rgba(255,255,255,.16);border:0;color:#fff;padding:4px 10px;border-radius:6px;cursor:pointer';
    close.onclick = function () { box.remove(); };
    box.appendChild(text);
    box.appendChild(link);
    box.appendChild(close);
    document.body.appendChild(box);
  }

  function emitDaemonEvent(channel, result) {
    if (channel === 'authUrlChanged' && result && result.authUrl) showAuthBanner(result.authUrl);
    if (channel === 'desktopHost:openExternal' && result && result.url) showAuthBanner(result.url);
    if (channel === 'wb:event') {
      var event = result && result.event;
      var payload = result && result.payload;
      if (event === 'authUrlChanged' && payload && payload.authUrl) showAuthBanner(payload.authUrl);
      if (typeof event === 'string') {
        for (var cb of Array.from(wbEventBridgeCallbacks)) {
          try { cb(event, payload); } catch (e) { console.error('[wb-shim] event bridge failed', e); }
        }
        emit(wbEventHandlers, event, payload);
        emit(hostEventHandlers, event, payload);
        emit(hostEventHandlers, 'workbuddy:event:' + event, payload);
        emit(ipcEventHandlers, event, payload);
      }
      return;
    }
    emit(wbEventHandlers, channel, result);
    emit(hostEventHandlers, channel, result);
    emit(ipcEventHandlers, channel, result);
  }

  // -------------------------------------------------------------------------
  // Host invoke (preload's `ipcRenderer.invoke('wb:invoke', ...)`)
  // -------------------------------------------------------------------------
  var hostWs = null;
  var hostReady = false;
  var hostSeq = 0;
  var hostPending = new Map();
  var hostQueue = [];

  function ensureHostWs() {
    if (hostWs && (hostWs.readyState === 0 || hostWs.readyState === 1)) return;
    hostReady = false;
    hostWs = new WebSocket(wsUrl('host'));
    hostWs.onopen = function () {
      hostReady = true;
      var q = hostQueue.splice(0);
      for (var item of q) {
        try { hostWs.send(JSON.stringify(item)); } catch (e) { itemReject(item, e); }
      }
    };
    hostWs.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'hostResult') {
        var pending = hostPending.get(msg.id);
        if (!pending) return;
        hostPending.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error && msg.error.message ? msg.error.message : 'host invoke failed'));
        return;
      }
      if (msg.kind === 'hostEvent' && msg.envelope) {
        emitDaemonEvent(msg.envelope.channel, msg.envelope.result);
      }
    };
    hostWs.onclose = function () {
      hostReady = false;
      for (var [id, p] of hostPending) {
        p.reject(new Error('host bridge closed'));
        hostPending.delete(id);
      }
    };
    hostWs.onerror = function () { /* onclose handles cleanup */ };
  }

  function itemReject(item, err) {
    var p = hostPending.get(item.id);
    if (p) { hostPending.delete(item.id); p.reject(err); }
  }

  function pickAndUploadLocalFiles(options) {
    return new Promise(function (resolve) {
      try {
        var input = document.createElement('input');
        input.type = 'file';
        input.multiple = !options || !options.properties || options.properties.indexOf('multiSelections') >= 0 || options.multiple !== false;
        if (options && options.properties && options.properties.indexOf('openDirectory') >= 0) input.webkitdirectory = true;
        if (options && Array.isArray(options.filters)) {
          var exts = [];
          for (var i = 0; i < options.filters.length; i++) {
            var f = options.filters[i];
            if (f && Array.isArray(f.extensions)) exts = exts.concat(f.extensions);
          }
          if (exts.length) input.accept = exts.map(function (e) { return '.' + e; }).join(',');
        }
        input.onchange = function () {
          var files = Array.from(input.files || []);
          if (!files.length) return resolve({ canceled: true, files: [], filePaths: [] });
          Promise.all(files.map(function (file) {
            return fetch('/_wb/upload-attachment', {
              method: 'POST',
              headers: { 'X-File-Name': encodeURIComponent(file.name || 'attachment.bin') },
              body: file
            }).then(function (r) { return r.json(); }).then(function (j) {
              if (!j || !j.ok || !j.filePath) throw new Error((j && j.error) || 'upload failed');
              return j.filePath;
            });
          })).then(function (paths) {
            resolve({ canceled: false, files: paths, filePaths: paths });
          }).catch(function (err) {
            debug.errors.push('upload-attachment: ' + (err && err.message ? err.message : String(err)));
            resolve({ canceled: true, files: [], filePaths: [] });
          });
        };
        input.click();
      } catch (e) {
        resolve({ canceled: true, files: [], filePaths: [] });
      }
    });
  }

  function hostInvoke(channel, context) {
    var args = Array.prototype.slice.call(arguments, 2);
    if (channel === 'window:saveLocale' || channel === 'app:setLocale' || channel === 'app:setMenuLocale') {
      try {
        var loc = args[0];
        if (typeof loc === 'string' && loc) localStorage.setItem('workbuddy.locale', loc);
      } catch (e) {}
      return Promise.resolve({ ok: true });
    }
    if (channel === 'dialog:pickFile') {
      return pickAndUploadLocalFiles(args[0] || {});
    }
    ensureHostWs();
    var id = 'host-' + (++hostSeq) + '-' + uid();
    return new Promise(function (resolve, reject) {
      hostPending.set(id, { resolve: resolve, reject: reject });
      var msg = { kind: 'hostInvoke', id: id, channel: channel, context: context, args: args };
      var text = JSON.stringify(msg);
      if (hostReady && hostWs && hostWs.readyState === 1) {
        try { hostWs.send(text); } catch (e) { hostPending.delete(id); reject(e); }
      } else {
        hostQueue.push(msg);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Daemon transport (MessagePort <-> WebSocket)
  // -------------------------------------------------------------------------
  function connectDaemonPort(port) {
    var ws = new WebSocket(wsUrl('transport'));
    var sessionId = null;
    var opened = false;
    var closed = false;

    function close(reason) {
      if (closed) return;
      closed = true;
      try { ws.close(); } catch (e) {}
      try { port.postMessage({ sessionId: sessionId || '', kind: 'close', code: 1000, reason: reason || 'transport closed' }); } catch (e) {}
      try { port.close(); } catch (e) {}
    }

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'open') {
        sessionId = msg.sessionId;
        opened = true;
        try { port.postMessage({ sessionId: sessionId, kind: 'open' }); } catch (e) { close('port closed'); }
        return;
      }
      if (!opened) return;
      if (msg.kind === 'message' || msg.kind === 'close' || msg.kind === 'error') {
        try { port.postMessage(msg); } catch (e) { close('port closed'); }
      }
    };
    ws.onclose = function () {
      if (opened) close('daemon bridge closed');
    };
    ws.onerror = function () {
      if (!opened) close('daemon bridge unavailable');
    };
    port.onmessage = function (event) {
      if (closed) return;
      var data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.kind === 'close') { close('client closed'); return; }
      if (data.kind === 'message') {
        // The daemon's auth:logout handler can take 16-100s (telemetry report,
        // harness teardown, file-lock persistence).  The renderer blocks on it
        // behind the "logging out" spinner, so acknowledge immediately with an
        // empty success frame while the real request still flows to the daemon.
        var logoutReplied = false;
        try {
          var frameText = data.json !== undefined ? data.json : (typeof data.text === 'string' ? data.text : null);
          if (frameText && frameText.indexOf('auth:logout') >= 0) {
            var fr = JSON.parse(frameText);
            if (fr && fr.id && fr.channel === 'auth:logout' && (fr.type === 'request' || fr.type === 'invoke')) {
              logoutReplied = true;
              setTimeout(function () {
                if (closed) return;
                try {
                  port.postMessage({
                    kind: 'message',
                    json: JSON.stringify({ id: fr.id, type: 'response', channel: 'auth:logout', result: true })
                  });
                } catch (e2) {}
              }, 0);
            }
          }
        } catch (e) { /* fall through: normal forwarding */ }
        var payload = { kind: 'message' };
        if (data.json !== undefined) payload.json = data.json;
        else if (data.text !== undefined) payload.text = data.text;
        else if (data.binaryBase64 !== undefined) payload.binaryBase64 = data.binaryBase64;
        try {
          if (ws.readyState === 1) ws.send(JSON.stringify(payload));
          else if (logoutReplied) { /* daemon will still get it once the socket opens */ }
        } catch (e) { close('send failed'); }
      }
    };
    port.start && port.start();
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.type !== 'workbuddy:open-local-daemon-transport-port') return;
    var port = event.ports && event.ports[0];
    if (port) connectDaemonPort(port);
  });

  // -------------------------------------------------------------------------
  // Clipboard / dialog helpers
  // -------------------------------------------------------------------------
  var nativeClipboardReadText = navigator.clipboard && navigator.clipboard.readText ? navigator.clipboard.readText.bind(navigator.clipboard) : null;
  var nativeClipboardWriteText = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText.bind(navigator.clipboard) : null;

  var debug = window.__wbDebug = { openUrls: [], errors: [], clipboard: [] };
  var _reportedErrorCount = 0;
  function reportClientError(kind, detail) {
    if (_reportedErrorCount >= 20) return;
    _reportedErrorCount += 1;
    try {
      var payload = JSON.stringify({
        kind: kind,
        url: String(window.location && window.location.pathname || ''),
        detail: String(detail || '').slice(0, 2000)
      });
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/_wb/client-error', new Blob([payload], { type: 'application/json' }));
      } else {
        fetch('/_wb/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, keepalive: true }).catch(function () {});
      }
    } catch (e) {}
  }
  try {
    var origConsoleError = console.error;
    console.error = function () {
      try {
        var msg = Array.prototype.slice.call(arguments).map(function (a) {
          if (a && a.stack) return a.stack;
          if (typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
          return String(a);
        }).join(' ');
        if (/Error|ViewErrorBoundary|layout_view_error|Uncaught|Cannot read|is not a function/i.test(msg)) {
          debug.errors.push('console.error: ' + msg.slice(0, 800));
          reportClientError('console.error', msg);
        }
      } catch (e) {}
      return origConsoleError.apply(console, arguments);
    };
  } catch (e) {}
  window.addEventListener('error', function (e) {
    var msg = String((e.error && e.error.stack) || e.message || e.error || 'error');
    debug.errors.push(msg);
    reportClientError('window.error', msg);
  });
  window.addEventListener('unhandledrejection', function (e) {
    var msg = 'unhandledrejection: ' + String(e.reason && (e.reason.stack || e.reason.message) || e.reason);
    debug.errors.push(msg);
    reportClientError('unhandledrejection', msg);
  });
  try {
    if (localStorage.getItem('wb_cache_bust_ver') !== '5.11.8-4') {
      fetch('/assets/renderer-BcKdw8vs.js', { cache: 'reload' }).then(function () {
        localStorage.setItem('wb_cache_bust_ver', '5.11.8-4');
        location.reload();
      }).catch(function () {});
    }
  } catch (e) {}

  function clipboardReadText() {
    if (nativeClipboardReadText) return nativeClipboardReadText().catch(function () { return ''; });
    return Promise.resolve('');
  }
  function clipboardWriteText(text) {
    debug.clipboard.push(String(text == null ? '' : text));
    if (nativeClipboardWriteText) {
      return nativeClipboardWriteText(String(text == null ? '' : text)).catch(function () {});
    }
    try {
      var ta = document.createElement('textarea');
      ta.value = String(text == null ? '' : text);
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    } catch (e) {}
    return Promise.resolve();
  }
  var nativeWindowOpen = window.open.bind(window);
  // -------------------------------------------------------------------------
  // Same-origin iframe proxy for workbuddy.cn pages.
  //
  // The growth-plan modal and subscription panel render www.workbuddy.cn in
  // a cross-site iframe.  Browsers refuse to store the site's SameSite=Lax
  // session cookie in third-party contexts, so login inside those iframes
  // can never persist.  Rewriting their src into the adapter's own origin
  // makes the cookie first-party and everything works.
  //
  // Two different rewrites, because the upstream SPA cares about the path:
  //
  //   * Page routes keep their native path ("/profile/credits-usage").
  //     The upstream bundle mounts React Router with basename="/profile"
  //     and even tests location.pathname === "/profile/growth-center"
  //     verbatim, so any prefix we add makes the router match nothing
  //     and the panel renders blank.
  //   * Everything else (API paths) is funnelled through /wbx, the
  //     namespace the server proxies with the account credentials.
  // -------------------------------------------------------------------------
  (function patchIframeSrc() {
    var WB_NATIVE_PAGE = /^\/profile(\/|$)/;
    function rewriteWbUrl(u) {
      try {
        if (typeof u !== 'string' || !u || u.indexOf('/wbx/') === 0) return null;
        var x = new URL(u, location.href);
        var isWb = x.protocol === 'https:' && /(^|\.)workbuddy\.cn$/i.test(x.hostname);
        var isLocalRelative = x.origin === location.origin && u.charAt(0) === '/' && u.charAt(1) !== '/';
        if (!isWb && !isLocalRelative) return null;
        // Page routes: keep the upstream path untouched so the SPA's router
        // (basename "/profile") resolves them.
        if (WB_NATIVE_PAGE.test(x.pathname)) return x.pathname + x.search + (x.hash || '');
        return '/wbx' + x.pathname + x.search + (x.hash || '');
      } catch (e) {}
      return null;
    }
    try {
      var proto = HTMLIFrameElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'src');
      if (desc && desc.set) {
        Object.defineProperty(proto, 'src', {
          get: desc.get,
          set: function (v) {
            var w = rewriteWbUrl(String(v == null ? '' : v));
            if (w) { debug.errors.push('[iframe-upgraded] ' + w); reportClientError('iframe-nav', w); }
            desc.set.call(this, w || v);
          }
        });
      }
    } catch (e) {}
    // React channel (the one that actually matters).
    //
    // React sets iframe props via `setAttribute('src', url)` and it does so
    // BEFORE the node is inserted into the document.  A MutationObserver on
    // document.documentElement therefore never observes that mutation (the
    // node is not in the tree yet), and the browser has already started the
    // cross-site navigation by the time the node is attached.  Patching
    // Element.prototype.setAttribute is the only place where the URL can be
    // rewritten *before* the navigation begins.
    try {
      var nativeSetAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (name, value) {
        try {
          if (String(name).toLowerCase() === 'src' && this && this.tagName === 'IFRAME') {
            var w = rewriteWbUrl(String(value == null ? '' : value));
            if (w) {
              debug.errors.push('[iframe-setattr] ' + w);
              reportClientError('iframe-nav', w);
              return nativeSetAttribute.call(this, name, w);
            }
          }
        } catch (e) {}
        return nativeSetAttribute.apply(this, arguments);
      };
    } catch (e) {}
    // Same trick for the attribute-setter on the iframe element itself
    // (some code paths use iframe.setAttribute directly).
    try {
      var nativeIframeSetAttribute = HTMLIFrameElement.prototype.setAttribute;
      HTMLIFrameElement.prototype.setAttribute = function (name, value) {
        try {
          if (String(name).toLowerCase() === 'src') {
            var w = rewriteWbUrl(String(value == null ? '' : value));
            if (w) {
              debug.errors.push('[iframe-setattr2] ' + w);
              return nativeIframeSetAttribute.call(this, name, w);
            }
          }
        } catch (e) {}
        return nativeIframeSetAttribute.apply(this, arguments);
      };
    } catch (e) {}
    // Attribute-channel fallback: React and friends sometimes set iframe src
    // via setAttribute, which bypasses the property setter above.
    try {
      var mo = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var el = muts[i].target;
          if (!el || el.tagName !== 'IFRAME') continue;
          var u = el.getAttribute('src') || '';
          var w = rewriteWbUrl(u);
          if (w && w !== u) el.setAttribute('src', w);
        }
      });
      mo.observe(document.documentElement || document, { subtree: true, attributes: true, attributeFilter: ['src'] });
    } catch (e) {}
  })();
  // -------------------------------------------------------------------------
  // postMessage origin repair (parent side).
  //
  // The upstream panel reports "buy credits / upgrade plan / bind Buddy One"
  // back to the desktop client with
  //
  //   window.parent.postMessage({type:"wb:upgrade"|"wb:credits"|…}, "*")
  //
  // and the 5.11.6 renderer only accepts the event when
  //
  //   isTrustedOrigin(origin) => origin.endsWith(".workbuddy.cn")
  //
  // Because the panel is served from OUR origin (same-origin reverse proxy),
  // the event origin is "http://192.168.1.52:28473" and every callback is
  // silently dropped — the buttons would look dead.
  //
  // Fix: wrap the window's "message" listeners and present the upstream
  // origin for events that come from one of our proxied iframes.  The
  // source check (t.source === iframe.contentWindow) still applies, so no
  // unrelated message can spoof its way through.
  // -------------------------------------------------------------------------
  (function patchMessageOrigin() {
    var UP = 'https://www.workbuddy.cn';
    try {
      var origAdd = window.addEventListener.bind(window);
      window.addEventListener = function (type, fn, opts) {
        if (type !== 'message' || typeof fn !== 'function') {
          return origAdd(type, fn, opts);
        }
        var wrapped = function (ev) {
          try {
            if (ev && ev.origin && ev.origin !== UP && ev.origin.indexOf(location.origin) === 0) {
              // Only rewrite when the sender is one of our iframes.
              var src = ev.source;
              var isFrame = false;
              try { isFrame = !!(src && src !== window && src.frameElement); } catch (e) {}
              if (isFrame) {
                var clone = Object.create(ev);
                try {
                  Object.defineProperty(clone, 'origin', { get: function () { return UP; } });
                } catch (e) {}
                return fn.call(this, clone);
              }
            }
          } catch (e) {}
          return fn.call(this, ev);
        };
        return origAdd(type, wrapped, opts);
      };
    } catch (e) {}
  })();
  // -------------------------------------------------------------------------
  // Auto-login upgrade for www.workbuddy.cn targets.
  //
  // The 5.6.2 desktop client opens growth/activity pages with a one-time
  // deviceCode (wb:account:createBrowserLogin → /console/client-login?code=…
  // &target=…) so the browser silently earns a session cookie.  The 5.11.6
  // web renderer lost that path (its environment gate falls back to a bare
  // window.open), so every activity link landed on the QR-login wall.
  //
  // Fix at the single choke point every open path funnels into: intercept
  // workbuddy.cn targets, mint a fresh code server-side, and navigate the
  // already-opened window (opened synchronously inside the user gesture so
  // popup blockers stay happy) to the code-exchange URL.
  // -------------------------------------------------------------------------
  function isWorkBuddyTarget(u) {
    if (typeof u !== 'string' || !u) return false;
    if (u.charAt(0) === '/') return u.charAt(1) !== '/'; // relative path, not protocol-relative
    try {
      var x = new URL(u, location.href);
      return x.protocol === 'https:' && /(^|\.)workbuddy\.cn$/i.test(x.hostname);
    } catch (e) { return false; }
  }
  function workBuddyTargetPath(u) {
    if (u.charAt(0) === '/') return u;
    try {
      var x = new URL(u, location.href);
      if (x.pathname.indexOf('/console/client-login') === 0) return null; // already an exchange URL
      return x.pathname + x.search;
    } catch (e) { return null; }
  }
  function mintLoginUrl(targetPath) {
    var q = '/_wb/fresh-login?format=json&target=' + encodeURIComponent(targetPath || '/profile/growth-center');
    return fetch(q, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('fresh-login http ' + r.status);
      return r.json();
    }).then(function (j) {
      if (!j || !j.url) throw new Error('fresh-login: no url');
      return j.url;
    });
  }
  window.open = function (url, target, features) {
    debug.openUrls.push(String(url));
    if (String(url).indexOf('workbuddy.cn') >= 0 || String(url).indexOf('growth') >= 0 || String(url).indexOf('profile') >= 0) {
      reportClientError('window.open', String(url));
    }
    var tgt = target || '_blank';
    if (isWorkBuddyTarget(url)) {
      var path = workBuddyTargetPath(url);
      if (path) {
        // Occupy the popup synchronously (inside the user gesture), then
        // redirect it once the one-time code arrives.
        var win = null;
        try { win = nativeWindowOpen('about:blank', tgt, features); } catch (e) {}
        mintLoginUrl(path).then(function (codeUrl) {
          debug.openUrls.push('[login-upgraded] ' + path);
          if (win && !win.closed) { try { win.location.href = codeUrl; return; } catch (e) {} }
          try { nativeWindowOpen(codeUrl, tgt, features); } catch (e) {}
        }).catch(function (e) {
          debug.errors.push('login-upgrade failed, fallback: ' + e.message);
          if (win && !win.closed) { try { win.location.href = url; return; } catch (e2) {} }
          try { nativeWindowOpen(url, tgt, features); } catch (e2) {}
        });
        return win || null;
      }
    }
    try { return nativeWindowOpen(url, target, features); } catch (e) { debug.errors.push('window.open: ' + e.message); return null; }
  };

  function downloadDataUrl(dataUrl, name) {
    try {
      var a = document.createElement('a');
      a.href = dataUrl;
      a.download = name || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      return true;
    } catch (e) { return false; }
  }

  var currentWindow = {
    minimize: function () { return Promise.resolve(); },
    maximize: function () { return Promise.resolve(); },
    close: function () { window.close(); return Promise.resolve(); },
    isMaximized: function () { return Promise.resolve(false); },
    isFullscreen: function () { return Promise.resolve(!!document.fullscreenElement); },
    isDevToolsOpened: function () { return Promise.resolve(false); },
    setFullscreen: function (flag) {
      try {
        if (flag && document.documentElement.requestFullscreen) return document.documentElement.requestFullscreen().then(function () {});
        if (!flag && document.exitFullscreen) return document.exitFullscreen().catch(function () {});
      } catch (e) {}
      return Promise.resolve();
    },
    saveFileAs: function () { return Promise.resolve(false); },
    printContent: function () { try { window.print(); } catch (e) {} return Promise.resolve(); },
    toggleFullscreen: function () {
      return currentWindow.setFullscreen(!document.fullscreenElement).then(function () { return !!document.fullscreenElement; });
    },
    openStartupAnalysis: function () { return Promise.resolve(); },
    startDrag: function () { return Promise.resolve(); },
    stopDrag: function () { return Promise.resolve(); },
    onMaximizeChange: function (handler) { return function () {}; },
    onFocusChange: function (handler) {
      var on = function () { handler(true); };
      var off = function () { handler(false); };
      window.addEventListener('focus', on); window.addEventListener('blur', off);
      return function () { window.removeEventListener('focus', on); window.removeEventListener('blur', off); };
    },
    onFullscreenChange: function (handler) {
      var fn = function () { handler(!!document.fullscreenElement); };
      document.addEventListener('fullscreenchange', fn);
      return function () { document.removeEventListener('fullscreenchange', fn); };
    },
    onDevToolsOpenedChange: function (handler) { return function () {}; }
  };

  function ipcInvoke(channel) {
    var args = Array.prototype.slice.call(arguments, 1);
    switch (channel) {
      case '__bootstrap': return Promise.resolve({});
      case 'app:getOpenUrlRendererGeneration': return Promise.resolve(0);
      case 'app:consumePendingOpenUrls': return Promise.resolve([]);
      case 'app:consumePendingWechatChatHistoryChips': return Promise.resolve([]);
      case 'app:ackWechatChatHistoryChip': return Promise.resolve(true);
      case 'workbuddy:machineId': return Promise.resolve(machineId());
      case 'workbuddy:network:isOnline': return Promise.resolve(navigator.onLine);
      case 'workbuddy:window:isMaximized': return Promise.resolve(false);
      case 'workbuddy:window:isFullscreen': return Promise.resolve(!!document.fullscreenElement);
      case 'workbuddy:window:isDevToolsOpened': return Promise.resolve(false);
      case 'workbuddy:window:toggleFullscreen': return currentWindow.toggleFullscreen();
      case 'workbuddy:clipboard:readText': return clipboardReadText();
      case 'workbuddy:clipboard:writeText': return clipboardWriteText(args[0]);
      case 'workbuddy:clipboard:readImage': return Promise.resolve(null);
      case 'workbuddy:clipboard:writeImage': return Promise.resolve(true);
      case 'workbuddy:clipboard:write': return clipboardWriteText(args[0] && args[0].text);
      case 'workbuddy:notification:isSupported': return Promise.resolve(typeof Notification !== 'undefined');
      case 'workbuddy:notification:requestRegistration': return Promise.resolve(true);
      case 'workbuddy:notification:send': {
        try {
          var n = args[0] || {};
          if (typeof Notification !== 'undefined') new Notification(n.title || 'WorkBuddy', { body: n.body || '' });
        } catch (e) {}
        return Promise.resolve(true);
      }
      case 'workbuddy:local-model:list': return Promise.resolve([]);
      case 'workbuddy:local-model:llama-status': return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' });
      case 'workbuddy:local-model:deployment-plan': return Promise.resolve({ hardwareEligible: false, engine: { ready: false, needsUpdate: false, keepAlive: false, variant: 'cpu', arch: 'x64', currentVersion: '', launchArgsPreview: [] }, models: [] });
      case 'workbuddy:local-model:start-download':
      case 'workbuddy:local-model:pause-download':
      case 'workbuddy:local-model:toggle-enabled':
      case 'workbuddy:local-model:start-llama-download':
      case 'workbuddy:local-model:delete-llama':
      case 'workbuddy:local-model:delete-model':
      case 'workbuddy:local-model:set-engine-keep-alive': return Promise.resolve(true);
      case 'workbuddy:renderer:getPerformanceMetrics': return Promise.resolve({});
      case 'workbuddy:window:saveFileAs': return Promise.resolve(false);
      case 'workbuddy:window:printContent': return currentWindow.printContent();
      case 'workbuddy:opener:openUrl':
      case 'workbuddy:opener:openUrlInBrowser': {
        try { window.open(String(args[0] || ''), '_blank', 'noopener,noreferrer'); } catch (e) {}
        return Promise.resolve(true);
      }
      case 'dialog:saveImage': return Promise.resolve(downloadDataUrl(args[0], args[1]));
      case 'workbuddy:local-daemon-transport:port': return Promise.resolve();
      default:
        if (channel === 'wb:invoke') return hostInvoke.apply(null, args);
        return Promise.resolve(null);
    }
  }

  var ipcRenderer = {
    invoke: ipcInvoke,
    send: function (channel) {
      if (channel === 'renderer:ready') console.info('[wb-shim] renderer:ready');
    },
    sendSync: function (channel) {
      if (channel === 'app:getOpenUrlRendererGeneration') return 0;
      if (channel === 'workbuddy:window:isMaximized') return false;
      if (channel === 'workbuddy:window:isFullscreen') return false;
      if (channel === 'workbuddy:window:isDevToolsOpened') return false;
      if (channel === 'workbuddy:host-platform:get-sync') {
        return { platform: 'linux', arch: 'x64', hostArch: 'x64', appVersion: APP_VERSION, configDir: '/data/.workbuddy', isDev: false, probe: { resolvedBy: 'browser' } };
      }
      return null;
    },
    postMessage: function (channel, message, transfer) {
      if (channel === 'workbuddy:local-daemon-transport:port' && transfer && transfer[0]) connectDaemonPort(transfer[0]);
    },
    on: function (channel, listener) { return addHandler(ipcEventHandlers, channel, function (payload) { listener({}, payload); }); },
    once: function (channel, listener) {
      var off = addHandler(ipcEventHandlers, channel, function (payload) { off(); listener({}, payload); });
      return off;
    },
    removeListener: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    },
    off: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    }
  };

  var desktopHost = {
    platform: 'linux',
    appVersion: APP_VERSION,
    configDir: '/data/.workbuddy',
    isDev: false,
    machineId: function () { return Promise.resolve(machineId()); },
    network: {
      isOnline: function () { return Promise.resolve(navigator.onLine); },
      onStateChanged: function (handler) {
        var on = function () { handler(true); };
        var off = function () { handler(false); };
        window.addEventListener('online', on); window.addEventListener('offline', off);
        return function () { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
      }
    },
    app: {
      getBootstrapInfo: function () { return Promise.resolve({}); },
      getPendingDisplayLanguageMigration: function () { return Promise.resolve(null); },
      completeDisplayLanguageMigration: function () { return Promise.resolve(); },
      consumePendingOpenUrls: function () { return Promise.resolve([]); },
      consumePendingWechatChatHistoryChips: function () { return Promise.resolve([]); },
      ackWechatChatHistoryChip: function () { return Promise.resolve(true); }
    },
    invoke: function (command, args) { return Promise.resolve(null); },
    events: {
      on: function (event, handler) {
        return addHandler(hostEventHandlers, event, handler);
      }
    },
    window: { getCurrentWindow: function () { return currentWindow; } },
    opener: {
      openUrl: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); },
      openUrlInBrowser: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); }
    },
    browserData: { clear: function () { return Promise.resolve(); } },
    browserDeviceEmulation: { set: function () { return Promise.resolve(); } },
    localFile: { open: function () { return Promise.resolve(null); } },
    dialog: {
      open: function (options) { return pickAndUploadLocalFiles(options || {}); },
      showMessageBox: function (options) {
        var buttons = options && Array.isArray(options.buttons) ? options.buttons : [];
        var text = (options && options.message) || '';
        var response = 0;
        try {
          if (buttons.length > 1 && typeof window.confirm === 'function') response = window.confirm(text) ? 0 : Math.max(0, buttons.length - 1);
        } catch (e) {}
        return Promise.resolve({ response: response, checkboxChecked: false });
      },
      saveImage: function (dataUrl, name) { return Promise.resolve(downloadDataUrl(dataUrl, name)); }
    },
    clipboard: {
      readText: clipboardReadText,
      readImage: function () { return Promise.resolve(null); },
      writeText: clipboardWriteText,
      writeImage: function () { return Promise.resolve(true); },
      write: function (payload) { return clipboardWriteText(payload && payload.text); }
    },
    notification: {
      isSupported: function () { return Promise.resolve(typeof Notification !== 'undefined'); },
      requestRegistration: function () { return Promise.resolve(true); },
      sendNotification: function (payload) {
        try { if (typeof Notification !== 'undefined') new Notification((payload && payload.title) || 'WorkBuddy', { body: (payload && payload.body) || '' }); } catch (e) {}
        return Promise.resolve(true);
      }
    },
    globalShortcut: {
      updateToggleWindow: function () { return Promise.resolve(true); },
      onRegistrationStatus: function (handler) { return function () {}; }
    },
    localModels: {
      list: function () { return Promise.resolve([]); },
      startDownload: function () { return Promise.resolve(); },
      pauseDownload: function () { return Promise.resolve(); },
      toggleEnabled: function () { return Promise.resolve(); },
      onProgress: function (handler) { return function () {}; },
      getLlamaStatus: function () { return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' }); },
      startLlamaDownload: function () { return Promise.resolve(); },
      deleteLlamaServer: function () { return Promise.resolve(); },
      deleteModel: function () { return Promise.resolve(); },
      getDeploymentPlan: function () { return Promise.resolve({ hardwareEligible: false, engine: { ready: false, needsUpdate: false, keepAlive: false, variant: 'cpu', arch: 'x64', currentVersion: '', launchArgsPreview: [] }, models: [] }); },
      setEngineKeepAlive: function () { return Promise.resolve(); },
      onPlanUpdate: function (handler) { return function () {}; }
    },
    performance: { getRendererMetrics: function () { return Promise.resolve({}); } },
    ipcRenderer: ipcRenderer
  };

  // -------------------------------------------------------------------------
  // Globals exposed by the preload
  // -------------------------------------------------------------------------
  window.workbuddyDesktop = desktopHost;
  window.vscode = { webUtils: { getPathForFile: function () { return ''; } } };
  window.__hostPlatform = Object.freeze({ platform: 'linux', arch: 'x64', hostArch: 'x64' });
  window.__hostPlatformProbe = Object.freeze({ resolvedBy: 'browser' });
  window.__WORKBUDDY_VERSION__ = APP_VERSION;
  window.__workbuddyStartupPerfD = { drain: function () { return []; } };
  window.__workbuddyDevtoolsTerminal = { attach: function () { return function () {}; } };
  window.__workbuddyResourceMonitor = { on: function () { return function () {}; } };

  window.__wbInvoke = function (channel, context) {
    var callArgs = Array.prototype.slice.call(arguments);
    return hostInvoke.apply(null, callArgs).catch(function (err) {
      throw err instanceof Error ? err : new Error(String(err));
    });
  };
  window.__wbOn = function (channel, listener) {
    return addHandler(wbEventHandlers, channel, listener);
  };
  window.__wbOff = function (channel, listener) {
    var set = wbEventHandlers.get(channel);
    if (set) set.delete(listener);
  };
  window.__wbEventBridge = function (callback) {
    wbEventBridgeCallbacks.add(callback);
    return function () { wbEventBridgeCallbacks.delete(callback); };
  };
  window.__wbBrowserPreviewSurfaceAck = function () {};
  window.__setShortcutRecordingState = function () {};
  window.__openStartupAnalysis = function () {};
  window.__getStartupTraceid = function () { return Promise.resolve(''); };
  window.__signalStartupFirstPaint = function () { return Promise.resolve(); };
  window.__signalFirstLocalListRendered = function () { return Promise.resolve(); };
  window.__signalConversationIntent = function () { return Promise.resolve(false); };
  window.__onRemoteWindowCloseRequest = function () { return function () {}; };
  window.__markRemoteWindowCloseReady = function () { return Promise.resolve(); };
  window.__confirmRemoteWindowClose = function () { return Promise.resolve(); };
  window.__cancelRemoteWindowClose = function () { return Promise.resolve(); };
  window.__getTdocImportPreloadUrl = function () { return Promise.resolve(''); };
  window.__getTdocPreviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getHostWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getLexiangWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getClientMenuPreloadUrl = function () { return Promise.resolve(''); };
  window.__setTencentDocsLanguage = function () { return Promise.resolve(); };
  window.__setTencentDocsTheme = function () { return Promise.resolve(); };

  // The renderer patches navigator.clipboard to the host bridge in Electron.
  try {
    if (navigator.clipboard) {
      navigator.clipboard.writeText = function (text) { return clipboardWriteText(text); };
    }
  } catch (e) {}

  // Connect the host event channel early so daemon events are not missed.
  ensureHostWs();

  // Hide the Electron-only window controls (minimize / maximize / close).
  // In fnOS the app lives in an iframe, so these buttons have no meaning.
  try {
    var wbStyle = document.createElement('style');
    wbStyle.id = 'wb-nas-style';
    wbStyle.textContent = '#workbuddy-window-controls-container{display:none!important}';
    (document.head || document.documentElement).appendChild(wbStyle);
  } catch (e) {}

  // -------------------------------------------------------------------------
  // 5.11.6 compatibility stubs (parallel test instance)
  // Missing preload globals exposed by WorkBuddy 5.11.6 that the NAS shim
  // does not implement.  Desktop-only features (wechat/wecom integration,
  // doc-preview registration, tab drag, telemetry) degrade to safe no-ops.
  // -------------------------------------------------------------------------
  var universalStub = new Proxy(function () { return Promise.resolve(null); }, {
    get: function (t, p) {
      if (p === 'then' || p === 'catch' || p === 'finally') return undefined;
      if (p === Symbol.toPrimitive) return function () { return ''; };
      return universalStub;
    }
  });
  var __stubEvent = function () { return function () {}; };
  var __stubAsync = function () { return Promise.resolve(null); };
  var wb5116stubs = {
    __checkWechatInstalledAsync__: __stubAsync,
    __checkWechatInstalled__: __stubAsync,
    __checkWechatRunning__: __stubAsync,
    __consumeTencentDocsRendererEvents: __stubEvent,
    __debugCrashTest: __stubAsync,
    __ensureBuddyAppHttpsHandler: __stubAsync,
    __getOneidWebviewPreloadUrl: function () { return Promise.resolve(''); },
    __getWechatVersion__: function () { return ''; },
    __launchWechat__: __stubAsync,
    __openTencentDocsDebugPanel: __stubAsync,
    __readBuddyAppLocalDirectoryCatalog: function () { return Promise.resolve({ items: [] }); },
    __readBuddyAppLocalZip: __stubAsync,
    __reportRendererJsError: function (err) {
      try { reportClientError('rendererJsError', err && (err.stack || err.message || JSON.stringify(err)) || String(err)); } catch (e) {}
    },
    __resolveClientMenuOneidSso: __stubAsync,
    __watchBuddyAppDebugDirectory: __stubEvent,
    __wbBrowserTabs: null, // replaced by real impl below (snapshot must return {revision,pages})
    __wbDocumentSurface: universalStub,
    __wbHostMenuCommand: __stubAsync,
    __wbIframeWindowSystemClose: function () {},
    __wbTabDrag: universalStub,
    __wecomPicker__: universalStub,
    __workbuddyArtifactOpen: __stubAsync,
    __workbuddyCloseTabShortcut: {
      setArmed: function () {},
      onRequestClose: function () { return function () {}; },
      onRequestNew: function () { return function () {}; },
      onRequestCycle: function () { return function () {}; }
    },
    __workbuddyLayoutProfileWindow: __stubAsync,
    __workbuddyLongTaskStack: function () { return []; },
    __workbuddyOnProfileWindowPlacement: __stubEvent,
    __workbuddyPageAvatarSupported: function () { return false; },
    __workbuddyPrepareWecomDocLogin: __stubAsync,
    __workbuddyRegisterOnlineDocPreview: function () { return function () {}; },
    __workbuddyRegisterSandboxDocPreview: function () { return function () {}; },
    __workbuddyRenderLog: function () {},
    __workbuddyRendererLogWrite: function () {},
    __workbuddyResumeWecomDocLogin: __stubAsync,
    __workbuddyStartDragLocalFile: function () {},
    __workbuddyTelemetry: function () { return function () {}; },
    __workbuddyTrajectoryDevtools: universalStub,
    __workbuddyUnregisterOnlineDocPreview: function () {},
    __workbuddyUnregisterSandboxDocPreview: function () {},
    __workbuddyUpdateDocsFeatureList: function () {},
    __workbuddyUpdateSandboxDocPreview: function () {},
    mqq: universalStub
  };
  // Native browser tabs host: 5.11.6 renderer reads snapshot().revision
  // directly, so the stub MUST return a well-formed snapshot, never null.
  var browserTabsHost = {
    invoke: function (msg) {
      if (msg && msg.type === 'snapshot') {
        return Promise.resolve({ revision: 0, pages: [], groups: [] });
      }
      return Promise.resolve(null);
    },
    command: function () { return Promise.resolve(null); },
    layout: function () { return Promise.resolve(null); }
  };
  window.__wbBrowserTabs = browserTabsHost;
  for (var wbKey in wb5116stubs) {
    if (wbKey === '__wbBrowserTabs') continue;
    if (!(wbKey in window)) {
      try { window[wbKey] = wb5116stubs[wbKey]; } catch (e) {}
    }
  }
  // New desktopHost keys in 5.11.8 renderer calls
  ['image', 'forcedProductFeatures', 'attachmentStaging'].forEach(function (dhKey) {
    try { if (!desktopHost[dhKey]) desktopHost[dhKey] = universalStub; } catch (e) {}
  });

  // Rewrite Electron local-file:// & wb-extension:// URLs for browser compatibility
  function rewriteLocalFileUrl(val) {
    if (typeof val !== 'string') return val;
    if (val.indexOf('wb-extension://') === 0) {
      return '/_wb/ext/' + val.slice('wb-extension://'.length);
    }
    if (val.indexOf('local-file://') !== 0) return val;
    var rest = val.slice('local-file://'.length);
    if (rest.indexOf('local/') === 0) rest = rest.slice('local'.length);
    else if (rest.indexOf('localhost/') === 0) rest = rest.slice('localhost'.length);
    try { rest = decodeURIComponent(rest); } catch (e) {}
    if (!rest.startsWith('/')) rest = '/' + rest;
    return '/_wb/local-file?path=' + encodeURIComponent(rest);
  }
  try {
    var imgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    if (imgSrcDesc && imgSrcDesc.set) {
      Object.defineProperty(HTMLImageElement.prototype, 'src', {
        configurable: true,
        enumerable: imgSrcDesc.enumerable,
        get: imgSrcDesc.get,
        set: function (v) { return imgSrcDesc.set.call(this, rewriteLocalFileUrl(v)); }
      });
    }
    var iframeSrcDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
    if (iframeSrcDesc && iframeSrcDesc.set) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        configurable: true,
        enumerable: iframeSrcDesc.enumerable,
        get: iframeSrcDesc.get,
        set: function (v) { return iframeSrcDesc.set.call(this, rewriteLocalFileUrl(v)); }
      });
    }
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      if ((this.tagName === 'IMG' || this.tagName === 'IFRAME') && typeof name === 'string' && name.toLowerCase() === 'src') {
        value = rewriteLocalFileUrl(value);
      }
      return origSetAttr.call(this, name, value);
    };
    var fixImg = function (el) {
      if (el && (el.tagName === 'IMG' || el.tagName === 'IFRAME')) {
        var raw = el.getAttribute('src');
        if (raw && (raw.indexOf('local-file://') === 0 || raw.indexOf('wb-extension://') === 0)) {
          origSetAttr.call(el, 'src', rewriteLocalFileUrl(raw));
        }
      }
    };
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var m = muts[i];
          if (m.type === 'attributes' && m.attributeName === 'src') fixImg(m.target);
          else if (m.addedNodes) {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var n = m.addedNodes[j];
              if (n.nodeType === 1) {
                fixImg(n);
                if (n.querySelectorAll) {
                  var imgs = n.querySelectorAll('img[src^="local-file://"],img[src^="wb-extension://"],iframe[src^="wb-extension://"]');
                  for (var k = 0; k < imgs.length; k++) fixImg(imgs[k]);
                }
              }
            }
          }
        }
      }).observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
    }
  } catch (e) {}

  console.info('[wb-shim] WorkBuddy NAS bridge installed (5.11.8-3)');
})();
