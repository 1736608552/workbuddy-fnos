#!/usr/bin/env node
/**
 * WorkBuddy NAS adapter
 * ---------------------
 * Runs the WorkBuddy daemon (pure Node process from the Linux desktop build) and
 * exposes its renderer as a web UI, so the app can live inside fnOS without a
 * desktop/X11/VNC stack.
 *
 * Architecture:
 *   browser (renderer + shim.js)
 *       │  WebSocket /ws  (daemon transport, same frame format used by preload)
 *       ▼
 *   this server ── JSON-RPC over stdio ──> main/daemon-app-server-entry.js --stdio
 *
 * The daemon is started with the system Node.js 22 runtime (the same runtime
 * fnOS provides as `nodejs_v22`).  Its native better-sqlite3 binary is rebuilt
 * for the Node 22 ABI; nothing from Electron's GUI stack is required.
 */
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.WB_ROOT || path.resolve(__dirname, '..');
const APP_DIR = process.env.WB_APP_DIR || path.join(ROOT, 'build/app');
const RES_DIR = process.env.WB_RES_DIR || path.join(ROOT, 'build/root/opt/WorkBuddy/resources');
const ELECTRON_BIN = process.env.WB_NODE_BIN || process.execPath;
const DAEMON_ENTRY = path.join(__dirname, 'daemon-entry.cjs');
const DATA_DIR = process.env.WB_DATA_DIR || path.join(ROOT, 'build/data');
const PORT = Number(process.env.WB_PORT || 28471);
const TOKEN = process.env.WB_TOKEN || '';
const RENDERER_DIR = path.join(APP_DIR, 'renderer');
const SHIM_PATH = path.join(__dirname, 'shim.js');
const LOG_DIR = path.join(DATA_DIR, 'logs');

// ---------------------------------------------------------------------------
// Logout fast-path helpers
//
// The daemon's FileAuthenticationStorage stores the session at
//   <data>/.local/share/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info
// and watches that directory with fs.watch.  Writing a `<file>.logged-out`
// marker makes the daemon reconcile on its own: the in-memory session is
// cleared and auth:statusChanged is emitted — exactly what the desktop main
// process produces.  While the marker exists the session-family queries are
// answered as logged-out so the renderer renders the QR login page instead of
// racing against a stale account.
// ---------------------------------------------------------------------------
const AUTH_FILE = path.join(
  DATA_DIR,
  '.local/share/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info'
);
const LOGOUT_MARKER = AUTH_FILE + '.logged-out';
// Same-origin proxy target for activity/profile pages embedded in client iframes.
// 国内版默认 www.workbuddy.cn；国际版设 WB_UPSTREAM_ORIGIN=https://www.workbuddy.ai
const WB_PROXY_ORIGIN = (process.env.WB_UPSTREAM_ORIGIN || 'https://www.workbuddy.cn').replace(/\/+$/, '');
const WB_UPSTREAM_HOST = new URL(WB_PROXY_ORIGIN).hostname;
// Injected at the very top of proxied HTML: rewrites absolute upstream
// API calls (fetch/XHR) into the /wbx namespace so they stay same-origin
// and keep riding the first-party session cookie.
const WBX_FETCH_HOOK = `<script>(function(){
  var WB = '__WB_PROXY_ORIGIN__';
  function rw(u){
    if (typeof u === 'string' && u.indexOf(WB) === 0) return '/wbx' + u.slice(WB.length);
    if (typeof u === 'string' && u.charAt(0) === '/' && u.indexOf('/wbx/') !== 0 && u.charAt(1) !== '/') return '/wbx' + u;
    return u;
  }
  try {
    var of = window.fetch;
    window.fetch = function(u, o){
      if (o && typeof o === 'object' && o.redirect === undefined) o = Object.assign({}, o, { redirect: 'follow' });
      return of.call(this, rw(u), o);
    };
  } catch(e){}
  try {
    var oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(m, u){
      arguments[1] = rw(u);
      return oo.apply(this, arguments);
    };
  } catch(e){}
})();</script>`;
// The proxied page lives on our own origin, so postMessage events it sends
// up to the desktop renderer carry an origin like "http://192.168.1.52:28473".
// The upstream page guards its message channel with
// `isTrustedOrigin(e) => e.endsWith('.workbuddy.cn')` and would silently
// drop every "buy credits / upgrade plan" callback.  Rewrite the origin
// seen by the message event back to the upstream origin.
const WBX_ORIGIN_HOOK = `<script>(function(){
  try {
    var UP = '__WB_PROXY_ORIGIN__';
      var origAdd = window.addEventListener.bind(window);
    window.addEventListener = function(type, fn, opts){
      if (type === 'message' && typeof fn === 'function') {
        var wrapped = function(ev){
          try {
            if (ev && ev.origin && ev.origin !== UP && ev.origin.indexOf(location.origin) === 0) {
              var clone = Object.create(ev);
              try { Object.defineProperty(clone, 'origin', { get: function(){ return UP; } }); } catch (e) {}
              return fn.call(this, clone);
            }
          } catch (e) {}
          return fn.call(this, ev);
        };
        return origAdd(type, wrapped, opts);
      }
      return origAdd(type, fn, opts);
    };
  } catch(e){}
})();</script>`;
// The upstream user-center SPA decides which runtime it is embedded in by
// reading the URL query string (config-sJViT0yz.js):
//
//   ?platform=workbuddy&token=<accessToken>&fromSource=…&theme=…&lang=…
//
// qe() copies those into sessionStorage:
//
//   growth-center-platform = "workbuddy" | "miniProgram"
//   growth-center-token    = <accessToken>
//   growth-center-fromSource / growth-center-theme / growth-center-lang
//
// ee() then reports "workbuddy" / "miniprogram" / "web", and the axios
// request interceptor adds `X-Client-Platform: workbuddy`.
//
// CRITICAL: qe() only runs when location.pathname is EXACTLY
// "/profile/growth-center" (upstream ht()).  For every other route of the
// SPA — /profile/credits-usage, /profile/plans-usage — qe() bails out
// immediately and ee() falls back to "web".  We therefore write the
// sessionStorage keys ourselves.
//
// The Bearer token is only attached by the upstream interceptor in
// "miniprogram" mode; in "workbuddy" mode the SPA relies purely on the
// session cookie (withCredentials).  The reverse proxy injects the
// Authorization header server-side as well, so both paths are covered.
//
// The brand ("workbuddy" vs "codebuddy") is decided by Ul(): the hostname
// must contain ".workbuddy." — our adapter host does not.  Ul() honours
// ?brand=… when the host looks like a local/dev host (192.168.* is
// allowed), so we add it explicitly; Ar() then mounts the growth-center
// routes and UB() renders the "WorkBuddy" branding.
const WBX_SESSION_BOOT = `<script>(function(){
  try {
    var t = window.__WBX_TOKEN__;
    var p = new URLSearchParams(location.search);
    // Keep every parameter the caller already supplied — "embed=1" decides
    // whether the SPA renders in embed mode (mj()/zB()/Xce() all test
    // it), "theme" picks the colour scheme and "lang" the locale.
    // Only fill in what is missing.
    if (!p.get('platform')) p.set('platform', 'workbuddy');
    if (!p.get('brand')) p.set('brand', 'workbuddy');
    if (t && !p.get('token')) p.set('token', t);
    if (!p.get('fromSource')) p.set('fromSource', 'workbuddy');
    if (!p.get('source')) p.set('source', 'workbuddy');
    var q = p.toString();
    history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
    // Mirror what upstream qe() stores, for the routes where qe() bails out.
    try {
      sessionStorage.setItem('growth-center-platform', 'workbuddy');
      sessionStorage.setItem('growth-center-fromSource', 'workbuddy');
      if (t) sessionStorage.setItem('growth-center-token', t);
    } catch (e) {}
    // Ul() falls back to the hostname when neither ?brand= nor
    // localStorage carries an override; pin it so the WorkBuddy brand
    // (and with it the growth-center routes) is used.
    try { localStorage.setItem('cb_brand_override', 'workbuddy'); } catch (e) {}
  } catch(e){}
})();</script>`;
const LOGOUT_SESSION_CHANNELS = new Set([
  'auth:getAccount',
  'auth:getToken',
  'auth:getUserInfo',
  'auth:refreshSession',
  'auth:getAccountUsage',
]);

function logoutMarkerActive() {
  try { return fs.existsSync(LOGOUT_MARKER); } catch { return false; }
}

function writeLogoutMarker() {
  try {
    if (!fs.existsSync(AUTH_FILE)) {
      // no session file on disk — just make sure the marker exists so the
      // renderer renders the login page
      if (!logoutMarkerActive()) {
        fs.mkdirSync(path.dirname(LOGOUT_MARKER), { recursive: true });
        fs.writeFileSync(LOGOUT_MARKER, new Date().toISOString(), 'utf8');
        log('logout marker written (no auth file):', LOGOUT_MARKER);
      }
      return;
    }
    if (!logoutMarkerActive()) {
      fs.mkdirSync(path.dirname(LOGOUT_MARKER), { recursive: true });
      fs.writeFileSync(LOGOUT_MARKER, new Date().toISOString(), 'utf8');
      log('logout marker written:', LOGOUT_MARKER);
    }
    // CRITICAL: also move the auth file away. The daemon's real logout flow
    // (which deletes the file) is bypassed by this fast-path, so without this
    // the session file survives on disk and auth-restore brings the account
    // back on every daemon restart / marker clear — the "cannot log out" loop.
    if (!fs.existsSync(AUTH_FILE)) return;
    const backup = AUTH_FILE + '.bak-logout-' + Date.now();
    fs.renameSync(AUTH_FILE, backup);
    log('auth file moved aside for logout:', backup);
  } catch (err) {
    log('write logout marker failed:', err.message);
  }
}
// The renderer may hand the daemon a workspace name (e.g. a timestamp folder)
// instead of its absolute path. Resolve it against the app's workspace roots.
const WORKSPACE_ROOTS = [
  path.join(DATA_DIR, 'workbuddy'),
  path.join(DATA_DIR, 'workspace'),
  DATA_DIR,
];

function resolveWorkspacePath(value) {
  if (typeof value !== 'string' || value.length === 0 || path.isAbsolute(value)) return value;
  for (const root of WORKSPACE_ROOTS) {
    const candidate = path.join(root, value);
    try { if (fs.existsSync(candidate)) return candidate; } catch {}
  }
  return value;
}

function rewriteWorkspacePaths(value) {
  if (Array.isArray(value)) return value.map(rewriteWorkspacePaths);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = key === 'cwd' ? resolveWorkspacePath(child) : rewriteWorkspacePaths(child);
    }
    return out;
  }
  return value;
}

function normalizeWorkspaceArgs(channel, args) {
  let out = rewriteWorkspacePaths(Array.isArray(args) ? args : []);
  if (channel === 'workspace:checkPathExists' && typeof out[0] === 'string') {
    out[0] = resolveWorkspacePath(out[0]);
  }
  if (channel === 'workspace:checkPathsExist' && Array.isArray(out[0])) {
    out[0] = out[0].map(resolveWorkspacePath);
  }
  return out;
}

// Desktop main-process-only control channels. The daemon intentionally has no
// handler for them; in the web adapter they are acknowledged locally.
function isLocalNoopChannel(channel) {
  return channel === 'wb:$bridge:subscribeEvent'
    || channel === 'wb:$bridge:unsubscribeEvent'
    || channel === 'wb:windows:postMessage'
    || channel === 'wb:mcp:log'
    || channel === 'window:saveLocale'
    || channel === 'app:setLocale'
    || channel === 'app:setMenuLocale'
    || channel === 'system:hasCodeBuddy'
    || channel === 'update:getState'
    || channel === 'window:setPreventSleepWhileRunning'
    || channel === 'window:setPowerSaveBlocker'
    || channel === 'app:getAutoLaunchEnabled';
}

fs.mkdirSync(LOG_DIR, { recursive: true });
const logFile = path.join(LOG_DIR, 'adapter.log');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(logFile, line + '\n'); } catch {}
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
};

const LOCAL_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.svg', '.webp', '.gif', '.ico']);
const recentClientErrors = [];
const COMPRESSIBLE_EXTS = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.wasm']);
const compressedCache = new Map();
function sendCompressedBuffer(req, res, buf, ext, cacheControl) {
  const mime = MIME[ext] || 'application/octet-stream';
  const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
  let enc = null;
  if (COMPRESSIBLE_EXTS.has(ext) && buf.length >= 1024) {
    if (accept.includes('br')) enc = 'br';
    else if (accept.includes('gzip')) enc = 'gzip';
  }
  const headers = { 'Content-Type': mime, 'Vary': 'Accept-Encoding' };
  if (cacheControl) headers['Cache-Control'] = cacheControl;
  if (!enc) {
    headers['Content-Length'] = buf.length;
    res.writeHead(200, headers);
    res.end(buf);
    return;
  }
  const out = enc === 'br'
    ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
    : zlib.gzipSync(buf, { level: 6 });
  headers['Content-Encoding'] = enc;
  headers['Content-Length'] = out.length;
  res.writeHead(200, headers);
  res.end(out);
}

const { WebSocketServer } = createRequire(path.join(APP_DIR, 'package.json'))('ws');

// ---------------------------------------------------------------------------
// Daemon bridge
// ---------------------------------------------------------------------------
class DaemonBridge {
  constructor() {
    this.child = null;
    this.ready = false;
    this.pending = new Map();   // internalId -> {client, originalId, channel, kind}
    this.rawPending = new Map(); // internalId -> {resolve, reject}
    this.readyWaiters = [];
    this.clients = new Set();   // transport clients
    this.hostClients = new Set();
    this.queue = [];
    this.seq = 0;
    this.machineId = randomUUID();
    this.start();
  }

  start() {
    const env = {
      ...process.env,
      WB_APP_DIR: APP_DIR,
      HOME: process.env.WB_HOME || DATA_DIR,
      WORKBUDDY_CONFIG_DIR: path.join(DATA_DIR, '.workbuddy'),
      WORKBUDDY_USER_DATA_DIR: path.join(DATA_DIR, '.workbuddy/app'),
      WORKBUDDY_APP_NAME: 'workbuddy',
      WORKBUDDY_APP_VERSION: '5.11.8',
      WORKBUDDY_APP_PATH: APP_DIR,
      WORKBUDDY_RESOURCES_PATH: RES_DIR,
      WORKBUDDY_PRODUCT_NAME: 'WorkBuddy',
      WORKBUDDY_APPLICATION_NAME: 'WorkBuddy',
      WORKBUDDY_PROMPT_TEMPLATES_DIR: path.join(RES_DIR, 'app.asar.unpacked/resources/templates'),
      WORKBUDDY_LOCALE: process.env.WB_LOCALE || 'zh-CN',
      WORKBUDDY_MENU_LOCALE: process.env.WB_LOCALE || 'zh-CN',
      WORKBUDDY_IS_PACKAGED: '1',
      WORKBUDDY_FS_PROTECTION_ROLE: 'daemon',
    };
    log('starting daemon:', ELECTRON_BIN, DAEMON_ENTRY);
    this.child = spawn(ELECTRON_BIN, [DAEMON_ENTRY, '--stdio'], {
      cwd: process.env.WB_WORKSPACE || APP_DIR,
      env,
      // 5.11.6: fd3/fd4 must NOT be pipes — the daemon attaches its catalog
      // stdio on fd3 and blocks initialization waiting for catalog data.
      // Plain 3-fd spawn keeps it on the parent-RPC-only path.
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    let buf = '';
    this.child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.onLine(line);
      }
    });
    this.child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (process.env.WB_DEBUG) log('[daemon]', line.slice(0, 800));
      }
    });
    this.child.on('exit', (code, signal) => {
      log(`daemon exited code=${code} signal=${signal}`);
      this.ready = false;
      for (const { reject } of this.rawPending.values()) reject(new Error('daemon exited'));
      this.rawPending.clear();
      for (const resolve of this.readyWaiters.splice(0)) resolve();
      this.child = null;
      setTimeout(() => this.start(), 2000).unref?.();
    });
    this.child.on('error', (err) => log('daemon spawn error:', err.message));
  }

  send(frame) {
    if (!this.child?.stdin?.writable) {
      if (process.env.WB_DEBUG) log('[send-blocked]', frame.type, frame.id ?? '', 'writable=', this.child?.stdin?.writable, 'destroyed=', this.child?.stdin?.destroyed, 'childPid=', this.child?.pid, 'childKilled=', this.child?.killed, 'exitCode=', this.child?.exitCode);
      return false;
    }
    if (process.env.WB_DEBUG) log('[frame-to-daemon]', frame.type, frame.id ?? '', String(frame.channel ?? '').slice(0, 80));
    try {
      this.child.stdin.write(JSON.stringify(frame) + '\n');
      return true;
    } catch (err) {
      log('daemon write failed:', err.message);
      return false;
    }
  }

  invoke(channel, args, client, originalId, kind = 'daemon') {
    if (process.env.WB_DEBUG) log('[invoke]', channel, 'ready=', this.ready, 'kind=', kind);
    const id = `wb-${++this.seq}`;
    // Pass through verbatim: the 5.11.6 renderer speaks both bare channels
    // (transport layer, e.g. securityCenter:getState) and wb:invoke-wrapped
    // WBBridge methods (wb:storage.user:get etc).  The daemon dispatcher
    // routes both — rewriting here only breaks contracts.
    const frame = { type: 'rpc-request', id, channel, args };
    if (!this.ready) {
      this.queue.push({ frame, client, originalId, channel, kind });
      return;
    }
    this.pending.set(id, { client, originalId, channel, kind });
    if (!this.send(frame)) {
      this.pending.delete(id);
      client.sendError(originalId, 'daemon is not running');
    }
  }

  async request(channel, args) {
    if (!this.ready) {
      await new Promise((resolve) => this.readyWaiters.push(resolve));
    }
    const id = `raw-${++this.seq}`;
    return new Promise((resolve, reject) => {
      this.rawPending.set(id, { resolve, reject });
      if (!this.send({ type: 'rpc-request', id, channel, args })) {
        this.rawPending.delete(id);
        reject(new Error('daemon is not running'));
      }
    });
  }

  flush() {
    const q = this.queue.splice(0);
    for (const item of q) {
      this.pending.set(item.frame.id, item);
      if (!this.send(item.frame)) {
        this.pending.delete(item.frame.id);
        item.client.sendError(item.originalId, 'daemon is not running');
      }
    }
  }

  // 5.11.6 stdio wire protocol (daemon encodeDaemonStdioFrameLine):
  //   rpc-response with result: JSON(header) + '\x1F' + JSON(result) + '\n'
  //   everything else:          JSON(frame) + '\n'
  // Parse per the daemon's own parseLine: whole-line JSON first, then the
  // \x1F-split envelope whose second segment is the result payload.
  splitWireLine(line) {
    const sep = line.indexOf('\x1f');
    if (sep >= 0) {
      try {
        const header = JSON.parse(line.slice(0, sep));
        const result = JSON.parse(line.slice(sep + 1));
        return [header, result];
      } catch { return null; }
    }
    const values = [];
    let i = 0;
    while (i < line.length) {
      while (i < line.length && /\s/.test(line[i])) i++;
      if (i >= line.length) break;
      if (line[i] !== '{' && line[i] !== '[' && line[i] !== '"') return null;
      let depth = 0, inStr = false, esc = false;
      const start = i;
      for (; i < line.length; i++) {
        const c = line[i];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') { inStr = true; continue; }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') {
          depth--;
          if (depth === 0) { i++; break; }
        }
      }
      try { values.push(JSON.parse(line.slice(start, i))); } catch { return null; }
    }
    return values.length ? values : null;
  }

  onLine(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      const values = this.splitWireLine(line);
      if (!values) return;
      if (values.length === 2 && values[0]?.type === 'rpc-response') {
        frame = { ...values[0], result: values[1] };
      } else {
        for (const v of values) this.onLine(JSON.stringify(v));
        return;
      }
    }
    if (process.env.WB_DEBUG) log('[frame-from-daemon]', frame.type, frame.id ?? '', String(frame.channel ?? frame.error?.message ?? '').slice(0, 120));
    const type = frame.type;
    if (type === 'ready') {
      this.ready = true;
      log('daemon ready pid=' + frame.pid);
      this.flush();
      for (const resolve of this.readyWaiters.splice(0)) resolve();
      // The Electron main process sends this once the window is ready; the
      // daemon only registers builtin extensions until then.  Without it the
      // resident edge-sync extension (device presence / cloud sync) never
      // starts, so the NAS instance does not appear online in the mobile app.
      setTimeout(() => {
        // 5.6.2 used extensions:activateByEvent(['onStartup']); 5.11.6 removed
        // activationEvents entirely — resident services start only after the
        // renderer (Electron main) calls extensions:startupFinished, which
        // flips autoStartAllowed(p=true) and forks resident servers
        // (edge-sync = device presence heartbeat for the mobile app).
        // The web shim renderer never sends it, so we do, after login state
        // has been restored (auth-restore) — hence the longer delay.
        const fire = () => this.request('extensions:startupFinished', [])
          .then(() => log('extensions:startupFinished dispatched — resident services activating'))
          .catch((err) => log('extensions:startupFinished failed:', err.message));
        setTimeout(fire, 8000).unref?.();
      }, 1200).unref?.();
      return;
    }
    if (type === 'rpc-request') {
      // 5.11.6 protocol change: the daemon also calls back into the host over
      // stdio (desktopHost:* capability queries) and blocks init until they
      // are answered.  onHostRequest already replies via this.send(), which
      // writes to daemon stdin — exactly what the daemon expects.
      this.onHostRequest(frame);
      return;
    }
    if (type === 'rpc-response' || type === 'rpc-error') {
      const raw = this.rawPending.get(frame.id);
      if (raw) {
        this.rawPending.delete(frame.id);
        if (type === 'rpc-response') raw.resolve(frame.result);
        else raw.reject(new Error(frame.error?.message || 'daemon rpc error'));
        return;
      }
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      if (pending.kind === 'host') {
        if (type === 'rpc-response') pending.client.sendHostResult(pending.originalId, true, frame.result);
        else pending.client.sendHostResult(pending.originalId, false, frame.error);
      } else if (type === 'rpc-response') {
        pending.client.sendTransport({
          id: pending.originalId,
          type: 'response',
          channel: frame.channel ?? pending.channel,
          result: frame.result,
        });
      } else {
        pending.client.sendTransport({
          id: pending.originalId,
          type: 'error',
          channel: frame.channel ?? pending.channel,
          error: frame.error ?? { code: -32000, message: 'daemon error' },
        });
      }
      return;
    }
    if (type === 'rpc-event') {
      const envelope = {
        id: randomUUID(),
        type: 'event',
        channel: frame.channel,
        result: frame.result,
      };
      for (const client of this.clients) client.sendTransport(envelope);
      for (const client of this.hostClients) client.sendHostEvent(envelope);
      return;
    }
    if (type === 'rpc-request') {
      this.onHostRequest(frame);
      return;
    }
  }

  onHostRequest(frame) {
    const channel = String(frame.channel || '');
    let result = null;
    switch (channel) {
      case 'desktopHost:resolveProxy':
        result = 'DIRECT';
        break;
      case 'desktopHost:tencentDocsEngineOriginChanged':
      case 'desktopHost:monitorReportMetric':
      // 5.11.6 new channels — safe defaults, no handler noise
      case 'desktopHost:getEffectiveProxyMode':
      case 'desktopHost:getKerberosProxyStatus':
      case 'desktopHost:getTuringDeviceToken':
        result = null;
        break;
      case 'desktopHost:getMachineId':
        result = this.machineId;
        break;
      case 'desktopHost:openExternal': {
        const url = Array.isArray(frame.args) ? frame.args[0] : frame.args;
        if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
          const envelope = { id: randomUUID(), type: 'event', channel: 'desktopHost:openExternal', result: { url } };
          for (const client of this.hostClients) client.sendHostEvent(envelope);
          result = true;
        } else {
          result = false;
        }
        break;
      }
      default:
        log('unhandled host rpc-request:', channel, JSON.stringify(frame.args ?? []).slice(0, 300));
        result = null;
    }
    this.send({ type: 'rpc-response', id: frame.id, result });
  }
}

// ---------------------------------------------------------------------------
// Conversation event subscriptions
//
// The desktop main process aggregates renderer subscription payloads
// ({event, active, conversationId}) and forwards the normalized form
// ({event, activeConversationIds}) to the daemon.  Without this layer the
// renderer's subscription call is rejected and message sending never starts.
// ---------------------------------------------------------------------------
class ConversationSubscriptions {
  constructor(bridge) {
    this.bridge = bridge;
    this.states = new Map();
    this.syncChain = Promise.resolve();
  }

  stateFor(client) {
    let st = this.states.get(client);
    if (!st) {
      st = { requestUpdates: new Set(), currentIds: new Set(), currentReported: false, listChanged: false };
      this.states.set(client, st);
    }
    return st;
  }

  async update(client, value) {
    if (!value || typeof value !== 'object' || typeof value.active !== 'boolean') {
      throw new Error('invalid conversation event subscription');
    }
    const st = this.stateFor(client);
    if (value.event === 'listChanged') {
      st.listChanged = value.active;
    } else if (value.event === 'current') {
      const ids = Array.isArray(value.conversationIds)
        ? value.conversationIds
        : (typeof value.conversationId === 'string' ? [value.conversationId] : null);
      if (!ids || !ids.every((id) => typeof id === 'string')) {
        throw new Error('invalid conversation event subscription');
      }
      st.currentReported = true;
      if (value.active && ids.length > 0) st.currentIds = new Set(ids);
      else st.currentIds.clear();
    } else if (value.event === 'requestUpdate') {
      if (typeof value.conversationId !== 'string') {
        throw new Error('invalid conversation event subscription');
      }
      if (value.active) st.requestUpdates.add(value.conversationId);
      else st.requestUpdates.delete(value.conversationId);
    } else {
      throw new Error('invalid conversation event subscription');
    }
    await this.sync();
  }

  remove(client) {
    this.states.delete(client);
    return this.sync();
  }

  sync() {
    const run = () => this.doSync();
    this.syncChain = this.syncChain.then(run, run);
    return this.syncChain;
  }

  async doSync() {
    const active = new Set();
    const current = new Set();
    let listChanged = false;
    let currentReported = false;
    for (const st of this.states.values()) {
      for (const id of st.requestUpdates) active.add(id);
      for (const id of st.currentIds) current.add(id);
      listChanged = listChanged || st.listChanged;
      currentReported = currentReported || st.currentReported;
    }
    for (const id of current) active.add(id);
    const channel = 'wb:internal:conversation-event-subscription';
    const jobs = [
      this.bridge.request(channel, [{ event: 'requestUpdate', activeConversationIds: [...active] }]),
      this.bridge.request(channel, [{ event: 'listChanged', active: listChanged }]),
    ];
    if (currentReported) {
      jobs.push(this.bridge.request(channel, [{ event: 'current', currentConversationIds: [...current] }]));
    }
    await Promise.all(jobs);
  }
}

// ---------------------------------------------------------------------------
// Transport client (one per browser page / MessagePort)
// ---------------------------------------------------------------------------
class TransportClient {
  constructor(ws) {
    this.ws = ws;
    this.sessionId = 'local-daemon-' + randomUUID();
  }
  send(obj) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }
  sendTransport(json) {
    this.send({ sessionId: this.sessionId, kind: 'message', json });
  }
  sendError(id, message) {
    this.sendTransport({ id, type: 'error', error: { code: -32000, message } });
  }
  sendHostResult(id, ok, value) {
    this.send({ kind: 'hostResult', id, ok, ...(ok ? { result: value } : { error: value }) });
  }
  sendHostEvent(envelope) {
    this.send({ kind: 'hostEvent', envelope });
  }
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------------------
const bridge = new DaemonBridge();
const conversationSubs = new ConversationSubscriptions(bridge);
const wss = new WebSocketServer({ noServer: true });

function tokenOk(req, url) {
  if (!TOKEN) return true;
  if (url.searchParams.get('token') === TOKEN) return true;
  const cookie = req.headers.cookie || '';
  return cookie.split(';').some((c) => c.trim() === `workbuddy_token=${TOKEN}`);
}

async function serveIndex(res, withCookie) {
  let html = await fsp.readFile(path.join(RENDERER_DIR, 'index.html'), 'utf8');
  const shim = `<script src="/_wb/shim.js"></script>`;
  if (html.includes('<head>')) html = html.replace('<head>', `<head>\n  ${shim}`);
  else html = shim + html;
  const headers = { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' };
  if (withCookie && TOKEN) {
    headers['Set-Cookie'] = `workbuddy_token=${encodeURIComponent(TOKEN)}; Path=/; SameSite=Lax`;
  }
  res.writeHead(200, headers);
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let entryToken = false;
  if (TOKEN) {
    const parts = url.pathname.split('/');
    let seg = '';
    try { seg = decodeURIComponent(parts[1] || ''); } catch {}
    if (seg === TOKEN) {
      entryToken = true;
      const rest = url.pathname.slice(('/' + parts[1]).length);
      url.pathname = rest && rest.startsWith('/') ? rest : '/' + rest;
    }
  }
  if (url.pathname === '/_wb/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ready: bridge.ready }));
    return;
  }
  // ---------------------------------------------------------------
  // Fresh browser-login bridge.  The web client's growth/activity pages
  // need www.workbuddy.cn session cookies, which only the server-side
  // one-time deviceCode exchange (wb:account:createBrowserLogin →
  // /console/client-login?code=…&target=…) can establish in the user's
  // browser.  Codes expire in 5 minutes, so instead of handing the user
  // a perishable link, expose a stable local endpoint that mints a
  // fresh code on every visit and 302-redirects into the exchange flow.
  // ---------------------------------------------------------------
  if (url.pathname === '/_wb/fresh-login') {
    if (!bridge.ready) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('daemon not ready, retry in a few seconds');
      return;
    }
    let target = url.searchParams.get('target') || '/profile/growth-center';
    if (!target.startsWith('/') || target.includes('//')) target = '/profile/growth-center';
    try {
      const r = await bridge.request('wb:account:createBrowserLogin', [{}, { target }]);
      const loginUrl = r?.url;
      if (!loginUrl || typeof loginUrl !== 'string') {
        throw new Error('daemon returned no url: ' + JSON.stringify(r).slice(0, 200));
      }
      log('fresh-login: minted code url for target', target);
      if (url.searchParams.get('format') === 'json') {
        // JSON mode for the browser shim: fetch() cannot follow a cross-origin
        // redirect (no CORS on workbuddy.cn), so hand back the URL directly.
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ url: loginUrl }));
        return;
      }
      res.writeHead(302, { Location: loginUrl });
      res.end('Redirecting to WorkBuddy login…');
    } catch (e) {
      log('fresh-login failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('fresh-login failed: ' + e.message);
    }
    return;
  }
  // ---------------------------------------------------------------
  // Same-origin reverse proxy for www.workbuddy.cn.
  //
  // Cross-site iframes (the growth-plan modal, the subscription panel)
  // can never persist www.workbuddy.cn session cookies: the server sets
  // SameSite=Lax; Secure, which browsers refuse to store/send in
  // third-party contexts.  Serving the same pages from OUR origin fixes
  // this: cookies land on the adapter host as first-party host-only
  // cookies, and the proxied page's same-origin API calls just work.
  //
  // Three namespaces:
  //
  //   /profile/*   the upstream SPA's own routes, served at their
  //                NATIVE path.  The upstream bundle mounts its router
  //                with basename="/profile" — a prefixed path such as
  //                "/wbx/profile/credits-usage" matches no route, so
  //                React Router renders nothing and the panel stays
  //                blank.  Native paths keep the router working.
  //   /wbx/*       the upstream SPA's API calls (rewritten by the
  //                injected fetch/XHR hook) and any other upstream
  //                resource that is not a page route.
  //
  // The upstream axios instances have NO baseURL, so the SPA requests
  // "/billing/…", "/console/account", "/api/v1/copilot/…" relative to the
  // document origin.  The injected fetch/XHR hook rewrites every such
  // request into the /wbx namespace, where the server proxies it upstream
  // with the account credentials.  That keeps the upstream API traffic
  // completely separate from the local renderer's own paths — the local
  // app uses "/api/*", "/admin/*", "/portal/*", "/activity/growth/*" and
  // "/console/as/*" for its own daemon-bridged traffic, and those must
  // keep resolving locally.
  //
  // HTML is patched (RUN_ENV=prod, https asset URLs, fetch/XHR hook,
  // message-origin hook, session bootstrap), 302 Locations are
  // re-anchored, Set-Cookie loses Domain/Secure.
  // ---------------------------------------------------------------
  const WBX_PREFIX = '/wbx';
  const WB_NATIVE_PREFIXES = ['/profile'];
  const isNativeUpstream =
    WB_NATIVE_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(p + '/'));
  const isWbxUpstream = url.pathname === WBX_PREFIX || url.pathname.startsWith(WBX_PREFIX + '/');
  if (isWbxUpstream || isNativeUpstream) {
    const innerPath = isWbxUpstream
      ? url.pathname.slice(WBX_PREFIX.length) || '/'
      : url.pathname;
    const target = WB_PROXY_ORIGIN + innerPath + url.search;
    try {
      const bodyBuf = ['GET', 'HEAD'].includes(req.method)
        ? undefined
        : await new Promise((resolve) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => resolve(Buffer.concat(chunks)));
            req.on('error', () => resolve(undefined));
          });
      const fwdHeaders = {};
      for (const k of ['user-agent', 'accept', 'accept-language', 'content-type', 'cookie', 'origin', 'referer']) {
        if (req.headers[k]) fwdHeaders[k] = req.headers[k];
      }
      // Cross-origin API calls from the proxied page must not carry a
      // www.workbuddy.cn Origin/Referer, or the upstream API gateway routes
      // them to a different backend (GET + Authorization ends up on a
      // service that answers 404 for /billing/meter/*).
      if (fwdHeaders.origin) fwdHeaders.origin = WB_PROXY_ORIGIN;
      if (fwdHeaders.referer) {
        fwdHeaders.referer = fwdHeaders.referer.replace(/^https?:\/\/[^/]+/, WB_PROXY_ORIGIN);
      }
      // Credential injection: session cookie rides along automatically
      // (host-only cookie on our origin); add the bearer token as a
      // belt-and-braces fallback for endpoints that prefer headers.
      try {
        if (fs.existsSync(AUTH_FILE)) {
          const auth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
          const at = auth?.auth?.accessToken;
          if (at) {
            fwdHeaders['authorization'] = 'Bearer ' + at;
            const uid = auth?.auth?.account?.uid || auth?.auth?.uid;
            if (uid) fwdHeaders['x-user-id'] = String(uid);
          }
        }
      } catch {}
      const upstream = await fetch(target, {
        method: req.method,
        headers: fwdHeaders,
        body: bodyBuf,
        redirect: 'manual',
      });
      const strip = new Set(['set-cookie', 'location', 'content-encoding', 'content-length', 'transfer-encoding', 'content-security-policy', 'x-frame-options']);
      const out = {};
      upstream.headers.forEach((v, k) => { if (!strip.has(k.toLowerCase())) out[k] = v; });
      const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
      if (setCookies.length) {
        // Third-party-context-proof cookies: host-only on our origin.
        // SameSite=None without Secure is rejected by the browser, and
        // SameSite=None would still be refused inside a cross-site iframe —
        // so both are normalised to SameSite=Lax (same-origin proxy ⇒ the
        // cookie is first-party anyway).
        out['set-cookie'] = setCookies.map((c) =>
          c
            .replace(/;\s*domain=[^;]+/gi, '')
            .replace(/;\s*secure/gi, '')
            .replace(/;\s*samesite=none/gi, '')
            .replace(/;\s*samesite=[a-z]+/gi, '; SameSite=Lax')
        );
      }
      const loc = upstream.headers.get('location');
      if (loc && upstream.status >= 300 && upstream.status < 400) {
        // Re-anchor redirects inside our own origin so the session cookie
        // (host-only on the adapter) keeps riding along.
        let newLoc;
        try { newLoc = new URL(loc, WB_PROXY_ORIGIN); } catch { newLoc = null; }
        const p = newLoc ? newLoc.pathname + newLoc.search : loc;
        if (isWbxUpstream) {
          // A redirect that points at one of the SPA's own page routes
          // must land on the NATIVE path — the upstream router is mounted
          // with basename="/profile", so "/wbx/profile/growth-center"
          // would match no route and render a blank page.  The client
          // login exchange (…/console/client-login → /profile/…) is the
          // common case here.
          const nativePage = WB_NATIVE_PREFIXES.some(
            (pp) => p === pp || p.startsWith(pp + '/')
          );
          if (nativePage) {
            out.location = p;
          } else {
            out.location = p.startsWith(WBX_PREFIX + '/') ? p : WBX_PREFIX + p;
          }
        } else {
          // Native mode: keep the upstream path as-is — /profile/* and the
          // API prefixes are proxied directly, so the SPA's own router
          // stays consistent.
          out.location = p;
        }
        log('upstream redirect', req.method, innerPath, '→', upstream.status, out.location);
        if (innerPath.includes('profile') || innerPath.includes('client-login') || innerPath.includes('growth')) {
          recentClientErrors.push({ kind: 'proxy-redirect', url: innerPath, detail: `${upstream.status} -> ${out.location}`, ts: new Date().toISOString() });
          if (recentClientErrors.length > 50) recentClientErrors.shift();
        }
        res.writeHead(upstream.status, out);
        res.end();
        return;
      }
      const ctype = upstream.headers.get('content-type') || '';
      if (ctype.includes('text/html')) {
        let html = await upstream.text();
        html = html.replace("window.RUN_ENV = 'dev'", "window.RUN_ENV = 'prod'");
        // The upstream HTML references its bundle with a protocol-relative
        // URL ("//assets.workbuddy.cn/…").  On an http:// page that resolves
        // to http://assets.… and only then redirects to https, which the
        // browser treats as a cross-origin redirect for a crossorigin
        // module script.  Pin it to https so the module graph loads
        // directly.
        // 国际版 assets 主机可能与 www 不同，但都在同一主域下，沿用 upstream 主机名。
        const assetsRe = new RegExp('(["\'(])(\\/\\/' + WB_UPSTREAM_HOST.replace(/\./g, '\\.') + ')', 'g');
        html = html.replace(assetsRe, '$1https://' + WB_UPSTREAM_HOST);
        html = html.replace(/(?:https?:)?\/\/assets\.workbuddy\.cn\/web\/usercenter\//g, '/_wb/uc-cdn/web/usercenter/');
        // Expose the access token to the boot script so the SPA can switch
        // into "workbuddy" mode and sign its own API calls with a Bearer
        // header (this is exactly what the desktop client does).
        let token = '';
        try {
          if (fs.existsSync(AUTH_FILE)) {
            const auth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
            token = auth?.auth?.accessToken || '';
          }
        } catch {}
        const boot = token
          ? WBX_SESSION_BOOT.replace('window.__WBX_TOKEN__', JSON.stringify(token))
          : WBX_SESSION_BOOT.replace('window.__WBX_TOKEN__', '""');
        // Native mode keeps the upstream document's own base — the router
        // mounts with basename="/profile" and the upstream asset URLs are
        // absolute, so no <base> override is needed (and adding one would
        // only break relative resolution).  The /wbx namespace keeps its
        // <base> because there the document lives one level deeper.
        const base = isWbxUpstream ? '<base href="' + WBX_PREFIX + '/">' : '';
        const inject = (base + WBX_FETCH_HOOK + WBX_ORIGIN_HOOK + boot)
          .replace(/__WB_PROXY_ORIGIN__/g, WB_PROXY_ORIGIN);
        html = html.replace(/<head(\s[^>]*)?>/i, (m) => m + inject);
        out['content-type'] = 'text/html; charset=utf-8';
        out['cache-control'] = 'no-store';
        log('upstream html', req.method, innerPath, '→', upstream.status);
        res.writeHead(upstream.status, out);
        res.end(html);
        return;
      }
      out['cache-control'] = out['cache-control'] || 'no-store';
      log('upstream proxy', req.method, innerPath, '→', upstream.status);
      res.writeHead(upstream.status, out);
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
      log('upstream proxy failed:', innerPath, e.message);
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('upstream proxy failed: ' + e.message);
    }
    return;
  }
  const isStaticAsset = url.pathname.startsWith('/assets/') || url.pathname.startsWith('/skeleton/') || url.pathname.startsWith('/_wb/ext/') || url.pathname.startsWith('/_wb/uc-cdn/');
  if (!isStaticAsset && !entryToken && !tokenOk(req, url)) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('unauthorized — open WorkBuddy from the fnOS desktop entry');
    return;
  }
  if (url.pathname.startsWith('/_wb/uc-cdn/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const relPath = url.pathname.slice('/_wb/uc-cdn'.length);
    if (!relPath.startsWith('/web/usercenter/') || relPath.includes('..')) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    try {
      globalThis.__wbUcCache = globalThis.__wbUcCache || new Map();
      const cacheKey = relPath + url.search;
      let cached = globalThis.__wbUcCache.get(cacheKey);
      const ext = path.extname(relPath).toLowerCase();
      if (!cached) {
        const upRes = await fetch(`https://assets.workbuddy.cn${relPath}${url.search}`, {
          signal: AbortSignal.timeout(25000),
          headers: { 'User-Agent': req.headers['user-agent'] || 'WorkBuddy/5.11.8' }
        });
        if (!upRes.ok) {
          res.writeHead(upRes.status); res.end('upstream ' + upRes.status); return;
        }
        let buf = Buffer.from(await upRes.arrayBuffer());
        if (ext === '.js' && /\/assets\/index-[^/]+\.js$/.test(relPath)) {
          let js = buf.toString('utf8');
          js = js.replace(/window\.location\.hostname\.includes\((['"`])\.workbuddy\.\1\)/g, 'true');
          buf = Buffer.from(js, 'utf8');
        }
        cached = { buf, ct: upRes.headers.get('content-type') || MIME[ext] || 'application/octet-stream' };
        if (globalThis.__wbUcCache.size > 100) globalThis.__wbUcCache.clear();
        globalThis.__wbUcCache.set(cacheKey, cached);
      }
      if (COMPRESSIBLE_EXTS.has(ext) && req.method === 'GET') {
        sendCompressedBuffer(req, res, cached.buf, ext, 'public, max-age=3600');
      } else {
        res.writeHead(200, { 'Content-Type': cached.ct, 'Content-Length': cached.buf.length, 'Cache-Control': 'public, max-age=3600' });
        res.end(req.method === 'HEAD' ? undefined : cached.buf);
      }
    } catch (e) {
      res.writeHead(502); res.end('uc-cdn proxy failed: ' + (e && e.message ? e.message : String(e)));
    }
    return;
  }
  if (url.pathname.startsWith('/_wb/ext/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const rawRel = decodeURIComponent(url.pathname.slice('/_wb/ext/'.length)).replace(/^\/+/, '');
    const extRoot = path.resolve(RES_DIR, 'resources', 'extensions');
    const target = path.resolve(extRoot, rawRel);
    if (!target.startsWith(extRoot + path.sep)) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    try {
      const stat = await fsp.stat(target);
      if (!stat.isFile()) { res.writeHead(404); res.end('not found'); return; }
      const ext = path.extname(target).toLowerCase();
      sendCompressedBuffer(req, res, await fsp.readFile(target), ext, 'public, max-age=3600');
    } catch {
      res.writeHead(404); res.end('not found');
    }
    return;
  }
  if (url.pathname === '/_wb/local-file' && (req.method === 'GET' || req.method === 'HEAD')) {
    const rawPath = url.searchParams.get('path') || '';
    if (!rawPath || rawPath.includes('\0')) {
      res.writeHead(400); res.end('bad path'); return;
    }
    let decodedPath = rawPath;
    try { decodedPath = decodeURIComponent(rawPath); } catch {}
    const resolved = path.resolve(decodedPath);
    const allowedRoots = [path.resolve(DATA_DIR), path.resolve(APP_DIR)];
    const inAllowedRoot = allowedRoots.some((root) => resolved.startsWith(root + path.sep));
    const ext = path.extname(resolved).toLowerCase();
    if (!inAllowedRoot || !LOCAL_IMAGE_EXTS.has(ext)) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    try {
      const data = await fsp.readFile(resolved);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      res.writeHead(404); res.end('not found');
    }
    return;
  }
  if (url.pathname === '/_wb/client-error' && req.method === 'POST') {
    try {
      const chunks = [];
      let total = 0;
      for await (const c of req) {
        total += c.length;
        if (total > 16384) break;
        chunks.push(c);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      let entry;
      try { entry = JSON.parse(body); } catch { entry = { message: body }; }
      entry.ts = new Date().toISOString();
      recentClientErrors.push(entry);
      if (recentClientErrors.length > 50) recentClientErrors.shift();
      log('[client-error]', JSON.stringify(entry).slice(0, 800));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    } catch {
      res.writeHead(500); res.end('{"ok":false}');
    }
    return;
  }
  if (url.pathname === '/_wb/client-errors' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, errors: recentClientErrors }, null, 2));
    return;
  }
  if (url.pathname === '/_wb/upload-attachment' && req.method === 'POST') {
    try {
      const rawName = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : 'attachment.bin';
      const baseName = path.basename(rawName).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_') || 'attachment.bin';
      const uploadRoot = path.join(process.env.WB_WORKSPACE || path.join(DATA_DIR, 'workspace'), '.wb-uploads');
      await fsp.mkdir(uploadRoot, { recursive: true });
      const targetPath = path.join(uploadRoot, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${baseName}`);
      const MAX_BYTES = 100 * 1024 * 1024;
      let total = 0;
      const chunks = [];
      for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'file too large (max 100MB)' }));
          return;
        }
        chunks.push(chunk);
      }
      await fsp.writeFile(targetPath, Buffer.concat(chunks));
      log('upload-attachment saved:', targetPath, total);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, filePath: targetPath, size: total }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
    }
    return;
  }
  if (url.pathname === '/_wb/shim.js') {
    try {
      let js = (await fsp.readFile(SHIM_PATH)).toString('utf8');
      // 国际版适配：把浏览器端硬编码的国内版域名/主机名换成配置值。
      // server 侧读 env，shim.js 是浏览器脚本读不到 env，故在此动态替换。
      js = js
        .replace(/https:\/\/www\.workbuddy\.cn/g, '__WB_ORIGIN__')
        .replace(/www\.workbuddy\.cn/g, '__WB_HOST__')      // 注释里的 www. 前缀
        .replace(/workbuddy\\\.cn/g, '__WB_HOST_RE__')      // 正则里的 workbuddy\.cn
        .replace(/workbuddy\.cn/g, '__WB_HOST__')
        .replace(/__WB_ORIGIN__/g, WB_PROXY_ORIGIN)
        .replace(/__WB_HOST_RE__/g, WB_UPSTREAM_HOST.replace(/\./g, '\\.'))
        .replace(/__WB_HOST__/g, WB_UPSTREAM_HOST);
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
      res.end(js);
    } catch (err) {
      res.writeHead(500); res.end(String(err));
    }
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    try { await serveIndex(res, entryToken); } catch (err) { res.writeHead(500); res.end(String(err)); }
    return;
  }
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.resolve(RENDERER_DIR, rel);
  if (!file.startsWith(path.resolve(RENDERER_DIR) + path.sep) && file !== path.resolve(RENDERER_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const stat = await fsp.stat(file);
    if (stat.isFile()) {
      const ext = path.extname(file).toLowerCase();
      const isPatchedBundle = url.pathname === '/assets/renderer-BcKdw8vs.js';
      const cacheCtrl = isPatchedBundle
        ? 'no-store'
        : (url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
      if (COMPRESSIBLE_EXTS.has(ext) && stat.size < 16 * 1024 * 1024) {
        const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
        const enc = stat.size >= 1024 ? (accept.includes('br') ? 'br' : (accept.includes('gzip') ? 'gzip' : 'raw')) : 'raw';
        const cacheKey = `${file}:${stat.mtimeMs}:${enc}`;
        let payload = compressedCache.get(cacheKey);
        if (!payload) {
          const rawBuf = await fsp.readFile(file);
          if (enc === 'br') payload = zlib.brotliCompressSync(rawBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
          else if (enc === 'gzip') payload = zlib.gzipSync(rawBuf, { level: 6 });
          else payload = rawBuf;
          if (compressedCache.size > 400) compressedCache.clear();
          compressedCache.set(cacheKey, payload);
        }
        const headers = {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Content-Length': payload.length,
          'Cache-Control': cacheCtrl,
          'Vary': 'Accept-Encoding',
        };
        if (enc !== 'raw') headers['Content-Encoding'] = enc;
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : payload);
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': cacheCtrl,
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(file).pipe(res);
      return;
    }
  } catch {}
  // SPA fallback for extension-less routes.
  if (!path.extname(url.pathname)) {
    try { await serveIndex(res, entryToken); return; } catch {}
  }
  res.writeHead(404); res.end('not found');
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (!tokenOk(req, url)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (url.pathname !== '/_wb/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://localhost`);
  const hostMode = url.searchParams.get('mode') === 'host';
  const client = new TransportClient(ws);
  if (hostMode) {
    bridge.hostClients.add(client);
  } else {
    bridge.clients.add(client);
    client.send({ sessionId: client.sessionId, kind: 'open' });
  }
  log(`ws connected mode=${hostMode ? 'host' : 'transport'} session=${client.sessionId}`);
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'close') { ws.close(); return; }
    if (msg.kind === 'message') {
      const frame = msg.json ?? msg.text;
      let env;
      try { env = typeof frame === 'string' ? JSON.parse(frame) : frame; } catch { return; }
      if (!env || env.type !== 'request') return;
      if (isLocalNoopChannel(env.channel)) {
        client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result: undefined });
        return;
      }
      if (env.channel === 'wb:internal:conversation-event-subscription') {
        const value = Array.isArray(env.args) ? env.args[0] : undefined;
        conversationSubs.update(client, value).then(() => {
          client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result: undefined });
        }).catch((err) => {
          client.sendTransport({
            id: env.id,
            type: 'error',
            channel: env.channel,
            error: { code: -32602, message: err.message || 'invalid conversation event subscription' },
          });
        });
        return;
      }
      const normalized = normalizeWorkspaceArgs(env.channel, env.args);
      if (typeof env.channel === 'string' && env.channel.startsWith('workspace:')) {
        log('workspace request', env.channel, JSON.stringify(normalized).slice(0, 500));
      }
      // ---------------------------------------------------------------
      // Logout fast-path (transport branch — the renderer sends auth:*
      // over the MessagePort transport, kind=daemon).  The daemon's
      // auth:logout chain is slow (file locks, telemetry) and the
      // renderer re-bootstraps mid-logout, so the session-persistence
      // revision check can silently skip the file cleanup — leaving the
      // daemon "logged in" while the UI logs out, then a white screen
      // when the re-init races against auth:getAccount returning the
      // stale account.  Instead:
      //   1. write the `.logged-out` marker immediately — the daemon's
      //      FileAuthenticationStorage fs.watch reconciles it on its own
      //      (clears the in-memory session, emits auth:statusChanged);
      //   2. answer the renderer right away;
      //   3. while the marker exists, answer the session-family queries
      //      as logged-out so the renderer renders the QR login page.
      // A later successful login clears the marker (auth:login guard
      // below) and FileAuthenticationStorage.store retires any leftover.
      // ---------------------------------------------------------------
      if (env.channel === 'auth:logout') {
        writeLogoutMarker();
        client.sendTransport({
          id: env.id,
          type: 'response',
          channel: 'auth:logout',
          result: true,
        });
        log('auth:logout fast-path (transport): marker written, immediate ack sent');
        return;
      }
      if (env.channel === 'auth:login' || env.channel === 'auth:loginWithHandoff') {
        try { if (fs.existsSync(LOGOUT_MARKER)) fs.unlinkSync(LOGOUT_MARKER); } catch {}
        log('auth login attempt (transport) — logout marker cleared');
      }
      if (LOGOUT_SESSION_CHANNELS.has(env.channel) && logoutMarkerActive()) {
        client.sendTransport({
          id: env.id,
          type: 'response',
          channel: env.channel,
          result: null,
        });
        log('auth logged-out fast-path (transport):', env.channel, '→ null (marker present)');
        return;
      }
      // ---------------------------------------------------------------
      // wb-bridge [ctx, ...params] envelope fix (5.11.6 renderer bug).
      // The daemon's WB-SDK dispatcher registers every wb.* facade method
      // as handle(channel, (ctx, ...params) => invokeMethodChannel(ch, ctx,
      // params)) — args[0] is ALWAYS consumed as the bridge context. The
      // 5.11.6 renderer's wb singleton proxy sends createBrowserLogin with
      // a bare [params] frame (no ctx), so the facade receives zero
      // arguments, validateBrowserLoginTarget throws INVALID_ARGUMENT, and
      // the renderer silently falls back to a bare growth-center URL
      // without the one-time device code — the user gets a QR login page
      // on EVERY growth-plan / gas-station / invite open (5.6.2 sends the
      // proper envelope and never shows the login wall). Re-envelope here.
      // ---------------------------------------------------------------
      if (env.channel === 'wb:account:createBrowserLogin') {
        const a = Array.isArray(normalized) ? normalized : [];
        if (a.length === 1 && a[0] && typeof a[0] === 'object' && !Array.isArray(a[0])) {
          normalized.unshift({});
          log('wb envelope fix: createBrowserLogin args re-wrapped [ctx, params]');
        }
      }
      bridge.invoke(env.channel, normalized, client, env.id, 'daemon');
      return;
    }
    if (msg.kind === 'hostInvoke') {
      const inner = msg.channel;
      const ctx = rewriteWorkspacePaths(msg.context);
      const args = normalizeWorkspaceArgs(inner, msg.args);
      // ---------------------------------------------------------------
      // Logout fast-path.  The daemon's auth:logout chain is slow (file
      // locks, telemetry) and, when the renderer re-bootstraps mid-logout,
      // the session-persistence revision check silently skips the file
      // cleanup — leaving the daemon "logged in" while the UI shows a
      // logged-out spinner, and a white screen after the re-init races
      // against auth:getAccount returning the stale account.  Instead:
      //   1. write the `.logged-out` marker immediately — the daemon's
      //      FileAuthenticationStorage fs.watch reconciles it on its own
      //      (clears the in-memory session, emits auth:statusChanged);
      //   2. answer the renderer right away;
      //   3. while the marker exists, report the session-family queries
      //      as logged-out so the renderer renders the login page.
      // A later successful login stores a fresh session and retires the
      // marker (FileAuthenticationStorage.store → retireLogoutMarker).
      // ---------------------------------------------------------------
      if (inner === 'auth:logout') {
        writeLogoutMarker();
        client.sendHostResult(msg.id, true, true);
        log('auth:logout fast-path: marker written, immediate ack sent');
        return;
      }
      if (inner === 'auth:login' || inner === 'auth:loginWithHandoff') {
        // A fresh login attempt means the user is actively signing in again;
        // drop our logged-out marker so the session queries flow normally.
        try { if (fs.existsSync(LOGOUT_MARKER)) fs.unlinkSync(LOGOUT_MARKER); } catch {}
        log('auth login attempt — logout marker cleared');
      }
      if (
        LOGOUT_SESSION_CHANNELS.has(inner) &&
        logoutMarkerActive()
      ) {
        client.sendHostResult(msg.id, true, null);
        log('auth logged-out fast-path:', inner, '→ null (marker present)');
        return;
      }
      if (isLocalNoopChannel(inner)) {
        client.sendHostResult(msg.id, true, undefined);
        return;
      }
      if (typeof inner === 'string' && inner.startsWith('workspace:')) {
        const ctxJson = JSON.stringify(ctx);
        log('workspace hostInvoke', inner, 'ctx=', (ctxJson === undefined ? 'undefined' : ctxJson).slice(0, 300), 'args=', JSON.stringify(args).slice(0, 500));
      }
      if (inner === 'wb:internal:conversation-event-subscription') {
        conversationSubs.update(client, args[0]).then(() => {
          client.sendHostResult(msg.id, true, undefined);
        }).catch((err) => {
          client.sendHostResult(msg.id, false, { code: 'INVALID_ARGUMENT', message: err.message || 'invalid conversation event subscription' });
        });
        return;
      }
      // Mirror the desktop main process: namespaced SDK channels go through the
      // daemon's `wb:invoke` method channel, everything else is a direct RPC.
      if (typeof inner === 'string' && inner.startsWith('wb:')) {
        bridge.invoke('wb:invoke', [inner, ctx, ...args], client, msg.id, 'host');
      } else {
        bridge.invoke(inner, args, client, msg.id, 'host');
      }
      return;
    }
  });
  ws.on('close', () => {
    bridge.clients.delete(client);
    bridge.hostClients.delete(client);
    conversationSubs.remove(client).catch((err) => log('conversation subscription cleanup failed:', err.message));
    log('ws closed', client.sessionId);
  });
  ws.on('error', () => {});
});

// ---------------------------------------------------------------------------
// Stale proper-lockfile lock cleanup
//
// The daemon's credential file locks (`<file>.workbuddy.lock` directories) are
// occasionally left behind after logout/persistence chains finish, and every
// later auth operation then waits out the 10s stale timeout before it can
// acquire the lock (observed: logout taking 16-100s instead of ~3s).  An empty
// lock directory whose mtime is older than a minute cannot be held by anyone
// (the holder would keep touching it), so it is safe to remove at startup and
// periodically.
// ---------------------------------------------------------------------------
function cleanupStaleCredentialLocks() {
  const cutoff = Date.now() - 60_000;
  const stack = [[DATA_DIR, 0]];
  let removed = 0;
  while (stack.length) {
    const [dir, depth] = stack.pop();
    if (depth > 8) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.endsWith('.workbuddy.lock')) {
          try {
            const inner = fs.readdirSync(full);
            const st = fs.statSync(full);
            if (inner.length === 0 && st.mtimeMs < cutoff) {
              fs.rmdirSync(full);
              removed++;
            }
          } catch { /* occupied or vanished — leave it */ }
        } else {
          stack.push([full, depth + 1]);
        }
      }
    }
  }
  if (removed) log(`removed ${removed} stale credential lock dir(s)`);
}

server.listen(PORT, '0.0.0.0', () => {
  log(`WorkBuddy NAS adapter listening on http://0.0.0.0:${PORT}`);
  log(`app=${APP_DIR}`);
  log(`renderer=${RENDERER_DIR}`);
  log(`data=${DATA_DIR}`);
  cleanupStaleCredentialLocks();
  setInterval(cleanupStaleCredentialLocks, 5 * 60_000).unref?.();
});
