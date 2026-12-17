// Gangs Launcher v0.1 — Electron main process
// Security: contextIsolation on, nodeIntegration off, all privileged work via IPC.
// Microsoft login: official OAuth popup via msmc only. Passwords are never seen,
// collected, or stored by this app.
const { app, BrowserWindow, ipcMain, shell, safeStorage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const os = require('os');

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
let mainWindow = null;
let mcToken = null;          // msmc Minecraft token object (in memory only)
let account = null;          // { name, uuid }
// Built-in GoldClaim kits endpoint. Read-only availability only: the
// launcher sends the logged-in player's Minecraft UUID and no
// credentials/tokens. Blank Settings override means this address.
const DEFAULT_KITS_API_URL = 'http://tgma.dedimc.io:25598/kits';
let launchLog = [];

// One launcher at a time: double-clicking the desktop icon (or a cat on
// the keyboard) must focus the existing window, not spawn a second
// launcher that could double-install / double-launch.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

// ---- Operation guard (button-spam / cat-on-keyboard proofing) ----
// Exactly one major operation at a time: login, install, launch prep,
// skin upload/apply, Java download. Renderer disables buttons too, but
// main is the authority — IPC can be spammed faster than UI updates.
let opInProgress = null; // { name, label }
function beginOp(name, label) {
  if (opInProgress)
    throw new Error(`${opInProgress.label} is already in progress — wait for it to finish, then try again.`);
  opInProgress = { name, label };
}
function endOp(name) {
  if (opInProgress && opInProgress.name === name) {
    opInProgress = null;
    // A downloaded launcher update may have been waiting for this op.
    if (typeof maybeNotifyUpdateReady === 'function') maybeNotifyUpdateReady();
  }
}
async function withOp(name, label, fn) {
  beginOp(name, label);
  try { return await fn(); } finally { endOp(name); }
}
let gameChild = null; // running Minecraft process, if any
function gameRunning() {
  return !!(gameChild && gameChild.exitCode === null && !gameChild.killed);
}

function userDir() { return app.getPath('userData'); }
function instanceDir() { return path.join(userDir(), 'instance'); }
function settingsPath() { return path.join(userDir(), 'settings.json'); }
function tokenPath() { return path.join(userDir(), 'refresh-token.bin'); }
function logPath() { return path.join(userDir(), 'launcher.log'); }

let logLineCount = 0;
function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}`;
  launchLog.push(msg); if (launchLog.length > 500) launchLog.shift();
  try {
    fs.mkdirSync(userDir(), { recursive: true });
    // Rotate occasionally so a chatty game log can't fill the disk.
    if (++logLineCount % 200 === 0) {
      try {
        if (fs.statSync(logPath()).size > 2 * 1048576)
          fs.renameSync(logPath(), logPath() + '.old');
      } catch {}
    }
    fs.appendFileSync(logPath(), msg + '\n');
  } catch {}
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('launcher:log', msg);
}
function progress(stage, percent, detail) {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send('launcher:progress', { stage, percent, detail });
}


// ---- Launcher self-auto-update (electron-updater + GitHub Releases) ----
// Players on v0.1.3+ never manually redownload: check the
// Thegangsmoddedadventure/gangs-launcher GitHub Releases feed on startup
// (and every few hours), download in the background, then prompt with a
// gang-themed restart dialog. "Later" still installs on quit
// (autoInstallOnAppQuit). The prompt/install NEVER interrupts a running
// game or a critical operation (install/launch/login/skin/Java) — it
// waits and re-offers when things go quiet.
// Release process requirement: every GitHub release from v0.1.3 on must
// attach THREE assets — Gangs-Launcher-Setup.exe, latest.yml and
// Gangs-Launcher-Setup.exe.blockmap — or auto-update cannot see/verify
// the update. electron-builder emits all three into dist/ because
// package.json build.publish points at the GitHub repo.
// Unsigned installer: build.win.verifyUpdateCodeSignature is false,
// otherwise electron-updater rejects every update because there is no
// code-signing certificate to verify against. Integrity comes from the
// SHA-512 in latest.yml over HTTPS from GitHub. Windows SmartScreen may
// still show its unknown-publisher warning during the update install.
const UPDATE_FEED = { provider: 'github', owner: 'Thegangsmoddedadventure', repo: 'gangs-launcher' };
let autoUpdater = null;
let updateState = { state: 'idle', version: null, percent: null, message: '' };
let updateCheckPromise = null;
let updatePromptSentFor = null; // version we already prompted for
let updateInstalling = false;

function updateBusyReason() {
  if (gameRunning()) return 'Minecraft is running';
  if (opInProgress) return `${opInProgress.label} is in progress`;
  return null;
}
function sendUpdateState(prompt = false) {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send('launcher:update', {
      ...updateState,
      currentVersion: app.getVersion(),
      prompt,
      deferredReason: prompt ? null : updateBusyReason(),
    });
}
function setUpdateState(state, patch = {}) {
  updateState = { ...updateState, ...patch, state };
  sendUpdateState(false);
}
// Offer the restart prompt only when nothing important is happening.
function maybeNotifyUpdateReady() {
  if (updateState.state !== 'downloaded' || updateInstalling) return;
  if (updatePromptSentFor === updateState.version) return;
  const busy = updateBusyReason();
  if (busy) {
    log(`Launcher update v${updateState.version} downloaded; prompt deferred (${busy}).`);
    sendUpdateState(false);
    return;
  }
  updatePromptSentFor = updateState.version;
  sendUpdateState(true);
}
function initAutoUpdater() {
  if (!app.isPackaged) {
    setUpdateState('dev', { message: 'Launcher self-update is off in dev mode (not packaged).' });
    log('Launcher self-update skipped: dev mode (not packaged).');
    return null;
  }
  if (process.platform !== 'win32') {
    setUpdateState('unsupported', { message: 'Launcher self-update is Windows-only for now.' });
    log(`Launcher self-update skipped: platform ${process.platform}.`);
    return null;
  }
  if (autoUpdater) return autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    setUpdateState('error', { message: 'Launcher update check unavailable.' });
    log(`electron-updater failed to load: ${e.message}`);
    return null;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  try { autoUpdater.setFeedURL(UPDATE_FEED); } catch (e) { log(`Update feed setup failed: ${e.message}`); }
  autoUpdater.on('checking-for-update', () => {
    setUpdateState('checking', { message: 'Checking for launcher updates…' });
  });
  autoUpdater.on('update-available', (info) => {
    log(`Launcher update available: v${info && info.version} (current v${app.getVersion()}). Downloading in background.`);
    setUpdateState('available', { version: info && info.version, percent: 0,
      message: `Launcher v${info && info.version} found — downloading in the background…` });
  });
  autoUpdater.on('update-not-available', () => {
    log(`Launcher is up to date (v${app.getVersion()}).`);
    setUpdateState('not-available', { version: null, percent: null,
      message: `Launcher v${app.getVersion()} is up to date.` });
  });
  autoUpdater.on('download-progress', (prog) => {
    const percent = prog && Number.isFinite(prog.percent) ? Math.round(prog.percent) : null;
    setUpdateState('downloading', { percent,
      message: `Downloading launcher update${updateState.version ? ' v' + updateState.version : ''}… ${percent === null ? '' : percent + '%'}`.trim() });
  });
  autoUpdater.on('update-downloaded', (info) => {
    log(`Launcher update v${info && info.version} downloaded and ready.`);
    setUpdateState('downloaded', { version: info && info.version, percent: 100,
      message: `Launcher v${info && info.version} is ready — restart to update.` });
    maybeNotifyUpdateReady();
  });
  autoUpdater.on('error', (e) => {
    // Offline / GitHub down / missing latest.yml: quiet status, no modal,
    // no crash. Next startup or manual check retries.
    const msg = (e && e.message) || String(e);
    log(`Launcher update check failed (will retry later): ${msg}`);
    setUpdateState('error', { percent: null,
      message: 'Could not check for launcher updates right now — will retry later.' });
  });
  return autoUpdater;
}
async function checkForLauncherUpdate() {
  const updater = initAutoUpdater();
  if (!updater) return { ...updateState, currentVersion: app.getVersion() };
  if (updateState.state === 'downloaded') { maybeNotifyUpdateReady(); return { ...updateState, currentVersion: app.getVersion() }; }
  if (updateCheckPromise) return updateCheckPromise; // spam guard
  updateCheckPromise = (async () => {
    try { await updater.checkForUpdates(); }
    catch (e) { log(`Launcher update check failed (will retry later): ${(e && e.message) || e}`); }
    finally { updateCheckPromise = null; }
    return { ...updateState, currentVersion: app.getVersion() };
  })();
  return updateCheckPromise;
}
function installLauncherUpdate() {
  if (!autoUpdater || updateState.state !== 'downloaded')
    throw new Error('No launcher update is downloaded yet.');
  const busy = updateBusyReason();
  if (busy) throw new Error(`${busy} — close/finish that first, then update. The update stays downloaded.`);
  if (updateInstalling) throw new Error('Launcher update install is already starting.');
  updateInstalling = true;
  log(`Restarting to install launcher v${updateState.version}…`);
  // Silent NSIS install + relaunch. SmartScreen may still appear because
  // the installer is unsigned — that is expected, More info → Run anyway.
  setImmediate(() => {
    try { autoUpdater.quitAndInstall(true, true); }
    catch (e) {
      updateInstalling = false;
      log(`quitAndInstall failed: ${e.message}`);
      setUpdateState('error', { message: 'Could not start the launcher update install. It will try again when you close the launcher.' });
    }
  });
  return { installing: true, version: updateState.version };
}

// --- error serializer start ---
// msmc 5.0.5 does NOT throw Error objects: per its docs it throws either
// { response: <fetch Response>, ts: <lexcode> } when a fetch fails, or the
// raw lexcode string (e.g. "error.auth.minecraft.login"). Reading e.message
// on those gives undefined — that is exactly what Joe's login test showed
// ("ERROR auth:login: undefined" + a blank alert) after the code was
// captured and Xbox sign-in succeeded. describeError() turns every shape
// we can receive into a readable, redacted, non-empty string.
// Only whitelisted fields are read — never serialize a whole error object,
// which could carry tokens or Xbox display claims.
const MSMC_LEXICON = {
  'error': 'An unknown error has occurred',
  'error.auth': 'An unknown authentication error has occurred',
  'error.auth.microsoft': 'Failed to log in to Microsoft account',
  'error.auth.xboxLive': 'Failed to log in to Xbox Live',
  'error.auth.xsts': 'Unknown error occurred when attempting to obtain an Xbox Live Security Token',
  'error.auth.xsts.userNotFound': "The given Microsoft account doesn't have an Xbox account",
  'error.auth.xsts.bannedCountry': 'The given Microsoft account is from a country where Xbox Live is not available',
  'error.auth.xsts.child': 'The account is a child (under 18) and cannot proceed unless added to a Family account by an adult',
  'error.auth.minecraft': 'Unknown error occurred when attempting to log in to Minecraft',
  'error.auth.minecraft.login': 'Failed to authenticate with Mojang with the given Xbox account',
  'error.auth.minecraft.profile': 'Failed to fetch Minecraft profile',
  'error.auth.minecraft.entitlements': 'Failed to fetch player entitlements',
  'error.gui': 'An unknown GUI framework error has occurred',
  'error.gui.closed': 'GUI closed by user',
};
function redactSecrets(value) {
  return String(value)
    .replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g, '[redacted-id]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/((?:access_token|refresh_token|id_token|client_id|client_secret|uhs|code|token)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1[redacted]');
}
function cleanErrorText(value, max = 500) {
  const text = redactSecrets(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) + '…' : text;
}
function errorStatus(e, depth = 0) {
  if (!e || typeof e !== 'object' || depth > 4) return null;
  for (const key of ['status', 'statusCode']) {
    const n = Number(e[key]);
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }
  for (const key of ['response', 'res', 'data', 'body', 'cause', 'error']) {
    const found = errorStatus(e[key], depth + 1);
    if (found) return found;
  }
  return null;
}
function errorTextParts(e, parts, depth = 0) {
  if (e == null || depth > 4) return;
  if (typeof e === 'string') {
    const translated = MSMC_LEXICON[e];
    parts.push(translated ? `${translated} (${e})` : e);
    return;
  }
  if (typeof e !== 'object') { parts.push(String(e)); return; }
  if (e instanceof Error && e.message) parts.push(e.message);
  // msmc lexcode: e.ts (fetch failures) or a lexcode in name/code.
  for (const key of ['ts', 'name', 'code']) {
    const v = e[key];
    if (typeof v === 'string' && MSMC_LEXICON[v]) parts.push(`${MSMC_LEXICON[v]} (${v})`);
  }
  for (const key of ['errorMessage', 'error_description', 'message', 'detail', 'details', 'reason']) {
    if (typeof e[key] === 'string' && e[key].trim()) parts.push(e[key]);
  }
  if (typeof e.error === 'string' && e.error.trim() && !MSMC_LEXICON[e.error]) parts.push(e.error);
  // Response-like objects (fetch Response, or plain {status, statusText}).
  const response = (e.response && typeof e.response === 'object') ? e.response
    : (e.res && typeof e.res === 'object') ? e.res : null;
  const status = errorStatus(e);
  if (status) {
    const statusText = (response && response.statusText) || e.statusText || '';
    parts.push(`HTTP ${status}${statusText ? ' ' + statusText : ''}`);
  }
  for (const key of ['data', 'body', 'error', 'cause']) {
    const v = e[key];
    if (typeof v === 'string' && v.trim()) parts.push(v);
    else if (v && typeof v === 'object') errorTextParts(v, parts, depth + 1);
  }
  if (typeof e.path === 'string' && e.path.trim()) parts.push(`path: ${e.path}`);
}
async function readResponseBodyText(e) {
  const response = e && typeof e === 'object'
    ? ((e.response && typeof e.response === 'object') ? e.response
      : (e.res && typeof e.res === 'object') ? e.res : null)
    : null;
  if (!response || typeof response.text !== 'function' || response.bodyUsed) return '';
  try {
    const readable = typeof response.clone === 'function' ? response.clone() : response;
    const text = await readable.text();
    if (!text) return '';
    try {
      const json = JSON.parse(text);
      const parts = [];
      errorTextParts(json, parts);
      if (parts.length) return parts.join(' — ');
    } catch {}
    return text;
  } catch { return ''; }
}
async function describeError(e) {
  try {
    if (e == null)
      return 'Unknown error (no error details were provided). See Help / Logs.';
    const parts = [];
    errorTextParts(e, parts);
    const bodyText = await readResponseBodyText(e);
    if (bodyText) parts.push(bodyText);
    const seen = new Set();
    const unique = parts
      .map((p) => cleanErrorText(p))
      .filter((p) => p && p !== 'undefined' && p !== 'null' && !seen.has(p) && seen.add(p));
    if (unique.length) return cleanErrorText(unique.join(' — '), 800);
    if (typeof e === 'object') {
      const keys = Object.keys(e).slice(0, 12).join(', ');
      return `Unknown error (error object had no readable message${keys ? '; fields: ' + cleanErrorText(keys, 200) : ''}). See Help / Logs.`;
    }
    return 'Unknown error. See Help / Logs.';
  } catch {
    return 'Unknown error (error details could not be read). See Help / Logs.';
  }
}
const MOJANG_APPROVAL_MESSAGE =
  'Microsoft/Xbox login worked, but Minecraft sign-in was refused ' +
  '(Invalid app registration). Mojang approval for Minecraft API access ' +
  'for this launcher app is still pending. No code fix is needed — ' +
  'players should stay on Prism until that approval lands.';
// --- error serializer end ---

// --- settings sanitize start ---
function maxRamGb() {
  const totalGb = Math.floor(os.totalmem() / 1073741824);
  return Math.max(2, Math.min(16, totalGb - 1));
}
function sanitizeSettings(raw, { strict = false } = {}) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  let ramGb = parseInt(src.ramGb, 10);
  if (!Number.isFinite(ramGb)) ramGb = 4;
  ramGb = Math.max(2, Math.min(maxRamGb(), ramGb));
  const javaPath = typeof src.javaPath === 'string' ? src.javaPath.trim().slice(0, 500) : '';
  let kitsApiUrl = typeof src.kitsApiUrl === 'string' ? src.kitsApiUrl.trim().slice(0, 500) : '';
  if (!kitsApiUrl) {
    // Blank (including settings saved by older versions) = built-in
    // GoldClaim endpoint, so existing players get kits automatically.
    kitsApiUrl = DEFAULT_KITS_API_URL;
  } else {
    let ok = false;
    try {
      const parsed = new URL(kitsApiUrl);
      ok = (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username && !parsed.password;
    } catch {}
    if (!ok) {
      if (strict) throw new Error('Kits API URL must be a full http:// or https:// address without a username/password, or left blank for the built-in Gangs server address.');
      kitsApiUrl = DEFAULT_KITS_API_URL;
    }
  }
  return { ramGb, javaPath, kitsApiUrl };
}
// --- settings sanitize end ---
function loadSettings() {
  const defaults = { ramGb: 4, javaPath: '', kitsApiUrl: CONFIG.kitsApiUrl || DEFAULT_KITS_API_URL };
  try { return sanitizeSettings({ ...defaults, ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) }); }
  catch { return sanitizeSettings(defaults); }
}
function saveSettings(s) {
  const clean = sanitizeSettings(s, { strict: true });
  fs.mkdirSync(userDir(), { recursive: true });
  const tmp = settingsPath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, settingsPath());
  return clean;
}

// ---- token storage: OS keychain via safeStorage when available ----
function storeRefreshToken(token) {
  if (!token) return { stored: false, warning: 'No refresh token returned by Microsoft login.' };
  fs.mkdirSync(userDir(), { recursive: true });
  if (safeStorage.isEncryptionAvailable()) {
    fs.writeFileSync(tokenPath(), safeStorage.encryptString(token));
    return { stored: true, warning: null };
  }
  // Fallback is clearly marked: plain local file. User is warned in the UI.
  fs.writeFileSync(tokenPath(), Buffer.from('PLAINTEXT-FALLBACK:' + token, 'utf8'), { mode: 0o600 });
  return { stored: true, warning: 'OS secure storage unavailable — refresh token saved in a local file. Keep this PC private.' };
}
function readRefreshToken() {
  try {
    const buf = fs.readFileSync(tokenPath());
    if (buf.toString('utf8').startsWith('PLAINTEXT-FALLBACK:'))
      return buf.toString('utf8').slice('PLAINTEXT-FALLBACK:'.length);
    if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(buf);
  } catch {}
  return null;
}

// ---- downloads with progress + sha256 reporting ----
// Every network call has a timeout and a size cap: offline / flaky /
// hung servers must fail in plain English, never hang the launcher.
function friendlyNetworkError(e, what) {
  const code = e && e.code;
  const msg = String((e && e.message) || e || '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
    return new Error(`${what}: could not find the server (DNS). Check your internet connection and try again.`);
  if (code === 'ETIMEDOUT' || /timed out/i.test(msg))
    return new Error(`${what}: the connection timed out. Check your internet connection and try again.`);
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'EPIPE')
    return new Error(`${what}: the connection dropped. Check your internet connection and try again.`);
  if (/certificate|CERT_|not yet valid|expired/i.test(msg))
    return new Error(`${what}: secure connection failed (${msg}). If your PC clock/date is wrong, fix it and try again.`);
  if (code === 'ENOSPC')
    return new Error(`${what}: your disk is full. Free up some space and try again.`);
  if (code === 'EACCES' || code === 'EPERM')
    return new Error(`${what}: Windows blocked writing the file (permission/antivirus). Try again, or allow Gangs Launcher in your antivirus.`);
  return e instanceof Error ? e : new Error(String(e));
}
function download(url, dest, stage) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); }
    catch (e) { return done(reject, friendlyNetworkError(e, stage)); }
    const hash = crypto.createHash('sha256');
    const MAX_BYTES = 300 * 1048576;
    const get = (u, redirects) => {
      let parsed;
      try { parsed = new URL(u); } catch { return done(reject, new Error(`${stage}: invalid download address.`)); }
      if (parsed.protocol !== 'https:')
        return done(reject, new Error(`${stage}: refusing non-https download.`));
      const req = https.get(parsed, { headers: { 'User-Agent': 'Gangs-Launcher/0.1' } }, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
          res.resume();
          return get(new URL(res.headers.location, parsed).toString(), redirects + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return done(reject, new Error(`${stage} failed (HTTP ${res.statusCode}). The server may be down — try again in a few minutes.`));
        }
        const file = fs.createWriteStream(dest);
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let received = 0;
        let idleTimer = null;
        const armIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => req.destroy(new Error('Download timed out (no data for 45 seconds).')), 45000);
        };
        const fail = (e) => {
          clearTimeout(idleTimer);
          file.destroy();
          try { fs.rmSync(dest, { force: true }); } catch {}
          done(reject, friendlyNetworkError(e, stage));
        };
        armIdle();
        res.on('data', (chunk) => {
          armIdle();
          received += chunk.length;
          if (received > MAX_BYTES) { req.destroy(new Error('Download was unexpectedly large and was stopped.')); return; }
          hash.update(chunk);
          if (total) progress(stage, Math.round((received / total) * 100), `${(received/1048576).toFixed(1)} / ${(total/1048576).toFixed(1)} MB`);
        });
        res.on('error', fail);
        file.on('error', fail);
        res.pipe(file);
        file.on('finish', () => file.close(() => {
          clearTimeout(idleTimer);
          if (total && received !== total)
            return fail(new Error(`Download incomplete (${received} of ${total} bytes). Try again.`));
          done(resolve, { path: dest, sha256: hash.digest('hex'), bytes: received });
        }));
      });
      req.setTimeout(30000, () => req.destroy(new Error('Download timed out.')));
      req.on('error', (e) => done(reject, friendlyNetworkError(e, stage)));
    };
    get(url, 0);
  });
}
function fetchBuffer(url, { timeoutMs = 15000, maxBytes = 2 * 1048576 } = {}) {
  return new Promise((resolve, reject) => {
    const get = (u, redirects) => {
      let parsed;
      try { parsed = new URL(u); } catch { return reject(new Error('Invalid https address.')); }
      if (parsed.protocol !== 'https:') return reject(new Error('Only https addresses are allowed.'));
      const req = https.get(parsed, { headers: { 'User-Agent': 'Gangs-Launcher/0.1' } }, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 3) {
          res.resume();
          return get(new URL(res.headers.location, parsed).toString(), redirects + 1);
        }
        const chunks = []; let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total > maxBytes) { req.destroy(new Error('Response was too large.')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          if (res.statusCode !== 200)
            return reject(new Error(`HTTP ${res.statusCode} from ${parsed.hostname}`));
          resolve(Buffer.concat(chunks));
        });
        res.on('error', (e) => reject(friendlyNetworkError(e, 'Network request')));
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('Request timed out.')));
      req.on('error', (e) => reject(friendlyNetworkError(e, 'Network request')));
    };
    get(url, 0);
  });
}
async function fetchJson(url) {
  const buf = await fetchBuffer(url);
  try { return JSON.parse(buf.toString('utf8')); }
  catch { throw new Error('Server returned data the launcher could not read (not valid JSON).'); }
}
async function fetchText(url) {
  return (await fetchBuffer(url)).toString('utf8');
}

// ---- Java: exact 17 only, with a portable bundled-runtime fallback ----
// Minecraft 1.20.1 mods crash on newer Java (a player's system Java 26
// killed the game before its window opened, while Prism worked because
// it manages its own Java 17). So, like Prism: if no Java 17 is available,
// download a portable Temurin JRE 17 into the launcher's own userData
// folder. This is NOT a system install — nothing outside the launcher
// folder is touched, and the player's other Java versions stay untouched.
// Resolution order: Settings javaPath (must be 17) -> system java (if 17)
// -> previously downloaded runtime -> download runtime (once, ~42 MB).
const ADOPTIUM_ASSETS_URL =
  'https://api.adoptium.net/v3/assets/latest/17/hotspot?architecture=x64&image_type=jre&os=windows&vendor=eclipse';
function runtimeDir() { return path.join(userDir(), 'runtime'); }
function bundledJavaRoot() { return path.join(runtimeDir(), 'jre-17'); }
function bundledJavaExe() { return path.join(bundledJavaRoot(), 'bin', 'java.exe'); }
function bundledMarkerPath() { return path.join(bundledJavaRoot(), '.gangs-java-runtime.json'); }

function checkJava(javaPath) {
  return new Promise((resolve) => {
    const cmd = javaPath || 'java';
    execFile(cmd, ['-version'], { timeout: 10000 }, (err, stdout, stderr) => {
      const out = `${stdout || ''}\n${stderr || ''}`;
      const m = out.match(/version "(\d+)(?:\.(\d+))?/);
      if (err && !m) return resolve({ found: false, major: null, raw: out.trim(), downloadUrl: CONFIG.javaDownloadUrl });
      let major = m ? parseInt(m[1], 10) : null;
      if (major === 1 && m[2]) major = parseInt(m[2], 10); // old 1.8 style
      resolve({ found: true, major, ok: major === 17, raw: out.trim().split('\n')[0], downloadUrl: CONFIG.javaDownloadUrl });
    });
  });
}
// Given a java command/path, derive the console java (Packwiz, version
// checks) and the windowless javaw sibling for game launch, so players
// don't get a black console window that looks like a server starting.
// MCLC pipes the child's stdout/stderr either way, so game logging into
// Help / Logs still works with javaw; Minecraft also writes its own log
// file in the instance folder.
function javaCommands(cmd) {
  if (cmd && cmd !== 'java') {
    const dir = path.dirname(cmd);
    const base = path.basename(cmd).toLowerCase();
    const javaCmd = base === 'javaw.exe' ? path.join(dir, 'java.exe') : cmd;
    const javaw = path.join(dir, 'javaw.exe');
    return { javaCmd, launchCmd: fs.existsSync(javaw) ? javaw : javaCmd };
  }
  // System java: locate java.exe on PATH to find its javaw.exe sibling.
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const exe = path.join(dir, 'java.exe');
    if (fs.existsSync(exe)) {
      const javaw = path.join(dir, 'javaw.exe');
      return { javaCmd: 'java', launchCmd: fs.existsSync(javaw) ? javaw : 'java' };
    }
  }
  return { javaCmd: 'java', launchCmd: 'java' };
}
async function checkBundledJava() {
  const exe = bundledJavaExe();
  if (!fs.existsSync(exe)) return { present: false, ok: false };
  // A Windows .exe can't be executed from a non-Windows dev machine;
  // structure was verified at download time. On Windows, verify for real.
  if (process.platform !== 'win32') return { present: true, ok: true, raw: 'downloaded runtime (not executed on this OS)' };
  const j = await checkJava(exe);
  return { present: true, ok: j.ok, raw: j.raw, major: j.major };
}
let javaRuntimePromise = null;
function ensureBundledJava() {
  if (!javaRuntimePromise) {
    javaRuntimePromise = downloadBundledJava().finally(() => { javaRuntimePromise = null; });
  }
  return javaRuntimePromise;
}
async function downloadBundledJava() {
  const existing = await checkBundledJava();
  if (existing.ok) {
    return { cmd: bundledJavaExe(), source: 'bundled', alreadyDownloaded: true,
      message: `Java 17 runtime already downloaded: ${bundledJavaExe()}` };
  }
  const stage = 'Downloading Java 17 runtime (one-time, about 42 MB)';
  const staging = path.join(runtimeDir(), '.jre-17-staging');
  const zipPath = path.join(runtimeDir(), '.temurin17-jre.zip');
  try {
    progress(stage, 0, 'Checking Adoptium for the latest Temurin 17 JRE…');
    // Assets API (not fetchJson: its GitHub Accept header gets a 406 here).
    // It gives the package link plus its official SHA-256 and size, so the
    // download can be verified against the exact file it points at.
    const assets = JSON.parse(await fetchText(ADOPTIUM_ASSETS_URL));
    const asset = Array.isArray(assets) ? assets[0] : null;
    const pkg = asset && asset.binary && asset.binary.package;
    if (!pkg || !/^OpenJDK17U-jre_x64_windows_hotspot_[\w.]+\.zip$/.test(pkg.name || '') ||
        !/^https:\/\/github\.com\/adoptium\/temurin17-binaries\/releases\/download\//.test(pkg.link || '') ||
        !/^[0-9a-f]{64}$/i.test(pkg.checksum || '') ||
        !(pkg.size > 10 * 1048576 && pkg.size < 150 * 1048576))
      throw new Error('Adoptium returned unexpected Java package details.');
    const version = (asset.version && asset.version.openjdk_version) || '17';
    log(`Downloading portable Temurin JRE ${version} (${pkg.name}, ${(pkg.size / 1048576).toFixed(1)} MB) into the launcher folder. No system install.`);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(zipPath, { force: true });
    const dl = await download(pkg.link, zipPath, stage);
    if (dl.bytes !== pkg.size || dl.sha256.toLowerCase() !== pkg.checksum.toLowerCase())
      throw new Error(`Java download did not match Adoptium's checksum (got ${dl.bytes} bytes, sha256 ${dl.sha256}).`);
    progress('Extracting Java 17 runtime', null, pkg.name);
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(zipPath);
    for (const entry of zip.getEntries()) {
      if (/^[a-zA-Z]:/.test(entry.entryName) || entry.entryName.startsWith('/') || entry.entryName.startsWith('\\'))
        throw new Error(`Unsafe path in Java zip: ${entry.entryName}`);
      const target = path.resolve(staging, entry.entryName);
      if (target !== path.resolve(staging) && !target.startsWith(path.resolve(staging) + path.sep))
        throw new Error(`Unsafe path in Java zip: ${entry.entryName}`);
    }
    fs.mkdirSync(staging, { recursive: true });
    zip.extractAllTo(staging, true);
    // Zip contains one top folder: jdk-17...-jre/bin/java.exe
    const roots = fs.readdirSync(staging, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(staging, e.name))
      .filter((dir) => fs.existsSync(path.join(dir, 'bin', 'java.exe')));
    if (roots.length !== 1) throw new Error('Downloaded Java zip did not contain the expected bin/java.exe.');
    if (process.platform === 'win32') {
      const j = await checkJava(path.join(roots[0], 'bin', 'java.exe'));
      if (!j.ok) throw new Error(`Downloaded Java did not report version 17 (got: ${j.raw || 'no version output'}).`);
    }
    // Swap the verified runtime into place; only our managed folder is touched.
    fs.rmSync(bundledJavaRoot(), { recursive: true, force: true });
    fs.mkdirSync(runtimeDir(), { recursive: true });
    fs.renameSync(roots[0], bundledJavaRoot());
    fs.writeFileSync(bundledMarkerPath(), JSON.stringify({
      version, packageName: pkg.name, sha256: pkg.checksum, size: pkg.size,
      source: pkg.link, downloadedAt: new Date().toISOString(),
    }, null, 2));
    progress('Java 17 runtime ready', 100, bundledJavaExe());
    log(`Portable Java 17 runtime ready: ${bundledJavaExe()}`);
    return { cmd: bundledJavaExe(), source: 'downloaded', alreadyDownloaded: false,
      message: `Java 17 runtime downloaded to ${bundledJavaExe()}` };
  } catch (e) {
    const described = await describeError(e);
    throw new Error(
      `Could not download the portable Java 17 runtime: ${described} ` +
      `Check your internet connection and try again — it will retry on the next launch. ` +
      `Or install Temurin 17 yourself from ${CONFIG.javaDownloadUrl} and set its java.exe in Settings. ` +
      `Your pack, settings, and other Java versions were not touched.`);
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(zipPath, { force: true }); } catch {}
  }
}
// Resolve a usable Java 17. With allowDownload=false this is a pure status
// check for the UI; with true it downloads the portable runtime if needed.
async function resolveJava(allowDownload) {
  const settings = loadSettings();
  const custom = String(settings.javaPath || '').trim();
  if (custom) {
    const cmds = javaCommands(custom);
    const j = await checkJava(cmds.javaCmd);
    if (j.ok) return { ...cmds, source: 'settings', raw: j.raw, major: 17,
      message: `Java 17 from Settings: ${j.raw}` };
    return { ok: false, source: 'settings', raw: j.raw, major: j.major,
      message: `The Java path in Settings is not Java 17 (found: ${j.raw || 'nothing at that path'}). ` +
        'Minecraft 1.20.1 needs Java 17 exactly — newer Java crashes mods. ' +
        'Clear the Java path in Settings to use automatic Java (your system Java 17, or a portable Java 17 the launcher downloads into its own folder), ' +
        'or point it at a Java 17 java.exe.' };
  }
  const system = await checkJava('java');
  if (system.ok) return { ...javaCommands('java'), source: 'system', raw: system.raw, major: 17,
    message: `Java 17 on this PC: ${system.raw}` };
  const bundled = await checkBundledJava();
  if (bundled.ok) return { ...javaCommands(bundledJavaExe()), source: 'bundled', raw: bundled.raw, major: 17,
    message: `Java 17 runtime downloaded by the launcher: ${bundledJavaExe()}` };
  if (!allowDownload) return { ok: false, willDownload: true, source: 'download', raw: system.raw, major: system.major,
    message: system.found
      ? `This PC's Java is the wrong version (${system.raw}). No problem — on first launch the launcher downloads a portable Java 17 (about 42 MB, one time) into its own folder. No system install, and your other Java stays untouched.`
      : 'No Java found on this PC. No problem — on first launch the launcher downloads a portable Java 17 (about 42 MB, one time) into its own folder. No system install needed.' };
  const got = await ensureBundledJava();
  const j = process.platform === 'win32' ? await checkJava(got.cmd) : { raw: 'downloaded runtime' };
  return { ...javaCommands(got.cmd), source: got.source, raw: j.raw, major: 17,
    message: `Java 17 runtime downloaded by the launcher: ${got.cmd}` };
}
async function requireJava() {
  const java = await resolveJava(true);
  if (java.ok === false) throw new Error(java.message);
  log(`Using Java (${java.source}): ${java.javaCmd}`);
  return java;
}
function run(cmd, args, cwd, stage) {
  return new Promise((resolve, reject) => {
    log(`> ${cmd} ${args.join(' ')}`);
    const child = spawn(cmd, args, { cwd, windowsHide: true });
    // 30 minutes: first Packwiz run on slow internet is legitimately slow,
    // but a truly hung process must not lock the launcher forever.
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`${stage} timed out after 30 minutes and was stopped. Check your internet connection and try again.`));
    }, 30 * 60 * 1000);
    child.stdout.on('data', (d) => { log(String(d).trim()); progress(stage, null, String(d).trim().slice(0, 120)); });
    child.stderr.on('data', (d) => log(String(d).trim()));
    child.on('error', (e) => { clearTimeout(timer); reject(friendlyNetworkError(e, stage)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve()
        : reject(new Error(`${stage} failed (exit code ${code}). See Help / Logs for the exact error.`));
    });
  });
}
// Zip-slip guard: entry must land inside destDir itself, not a sibling
// folder that merely shares a name prefix (instance vs instance-evil).
function assertInsideZip(destDir, entryName) {
  if (/^[a-zA-Z]:/.test(entryName) || entryName.startsWith('/') || entryName.startsWith('\\'))
    throw new Error(`Unsafe path in zip: ${entryName}`);
  const root = path.resolve(destDir);
  const target = path.resolve(root, entryName);
  if (target !== root && !target.startsWith(root + path.sep))
    throw new Error(`Unsafe path in zip: ${entryName}`);
  return target;
}
function installedModCount() {
  try {
    return fs.readdirSync(path.join(instanceDir(), 'mods'))
      .filter((f) => f.toLowerCase().endsWith('.jar')).length;
  } catch { return 0; }
}
function checkDiskSpace() {
  try {
    const st = fs.statfsSync(userDir());
    const free = st.bavail * st.bsize;
    if (free < 750 * 1048576)
      throw new Error(`Not enough free disk space (${Math.round(free / 1048576)} MB free). ` +
        'The pack and Java runtime need roughly 1 GB. Free up space and try again.');
  } catch (e) {
    if (/Not enough free disk space/.test(e.message)) throw e;
    // statfs unavailable: don't block the player on a check we can't run.
  }
}

// ---- Install / Update pack into per-user instance ----
async function installPackInternal(resolvedJava) {
  checkDiskSpace();
  const java = resolvedJava || await requireJava();
  const inst = instanceDir();
  fs.mkdirSync(inst, { recursive: true });
  progress('Downloading pack installer', 0, CONFIG.installerUrl);
  const zipPath = path.join(userDir(), 'The-Gangs-Modpack-Installer.zip');
  const dl = await download(CONFIG.installerUrl, zipPath, 'Downloading pack installer');
  log(`Installer downloaded: ${dl.bytes} bytes, sha256 ${dl.sha256}`);
  progress('Extracting installer', null, '');
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(zipPath);
  // Zip-slip guard
  for (const entry of zip.getEntries()) assertInsideZip(inst, entry.entryName);
  zip.extractAllTo(inst, true);
  const bootstrap = path.join(inst, 'packwiz-installer-bootstrap.jar');
  if (!fs.existsSync(bootstrap))
    throw new Error('Installer did not contain packwiz-installer-bootstrap.jar — pack format may have changed. Tell Joe.');
  progress('Updating mods via Packwiz (first run can take a while)', null, CONFIG.packwizUrl);
  await run(java.javaCmd, ['-jar', bootstrap, '-g', '-s', 'client', CONFIG.packwizUrl], inst, 'Updating mods via Packwiz');
  // Fabric profile for minecraft-launcher-core
  await installFabricProfile();
  progress('Install complete', 100, inst);
  log('Pack install/update complete.');
  return { instanceDir: inst, sha256: dl.sha256 };
}

async function installFabricProfile() {
  const id = `fabric-loader-${CONFIG.fabricLoaderVersion}-${CONFIG.minecraftVersion}`;
  const dir = path.join(instanceDir(), 'versions', id);
  const jsonPath = path.join(dir, `${id}.json`);
  if (fs.existsSync(jsonPath)) {
    try { JSON.parse(fs.readFileSync(jsonPath, 'utf8')); return id; }
    catch { log('Fabric profile file was corrupted — downloading it again.'); }
  }
  progress('Installing Fabric Loader profile', null, id);
  const url = `https://meta.fabricmc.net/v2/versions/loader/${CONFIG.minecraftVersion}/${CONFIG.fabricLoaderVersion}/profile/json`;
  const text = await fetchText(url);
  JSON.parse(text); // validate
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(jsonPath + '.tmp', text);
  fs.renameSync(jsonPath + '.tmp', jsonPath);
  return id;
}

// ---- Microsoft login via msmc (official OAuth popup) ----
// Joe's own Azure app registration goes in config.json as microsoftClientId
// (Application (client) ID). It is a public identifier, not a secret, and
// no client secret is used (public-client flow). It must also be approved
// by Mojang for Minecraft API access before distributing to players —
// see "Microsoft client ID" in README.md. Never ship another launcher's
// client ID.
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MS_REDIRECT_URI = 'https://login.microsoftonline.com/common/oauth2/nativeclient';
const NO_CLIENT_ID_WARNING =
  'No microsoftClientId set in config.json — using msmc default login for ' +
  'local testing only. A Mojang-approved client ID is required before ' +
  'distributing this launcher to players.';
function createAuth() {
  const { Auth } = require('msmc');
  const clientId = String(CONFIG.microsoftClientId || '').trim();
  if (clientId) {
    if (!GUID_RE.test(clientId))
      throw new Error('config.json microsoftClientId is not a valid GUID. ' +
        'Paste the Application (client) ID from your Azure app registration, or leave it empty for local testing.');
    // msmc 5.x custom-token constructor: { client_id, redirect, prompt }
    // (clientSecret is optional and intentionally omitted — public client).
    return { authManager: new Auth({
      client_id: clientId,
      redirect: MS_REDIRECT_URI,
      prompt: 'select_account',
    }), warning: null, redirectUri: MS_REDIRECT_URI };
  }
  log(`WARNING: ${NO_CLIENT_ID_WARNING}`);
  const authManager = new Auth('select_account');
  const redirectUri = (authManager.token && authManager.token.redirect) || null;
  return { authManager, warning: NO_CLIENT_ID_WARNING, redirectUri };
}

// Our own login popup instead of msmc's launch('electron') GUI.
// Why: with a custom client ID, Microsoft redirects back to the
// nativeclient URI, which is a blank page by design — the app is meant
// to capture the ?code= from that navigation and close the window.
// msmc's GUI left Joe staring at that blank page for 40+ seconds, so we
// capture the code ourselves (msmc's documented custom flow:
// createLink() -> capture code -> login(code)).
// NEVER log the full URL here: it carries the auth code / client ID.
let loginInProgress = false;
function openMicrosoftLogin(authManager, redirectUri) {
  if (loginInProgress) return Promise.reject(new Error('A Microsoft login window is already open.'));
  const link = authManager.createLink();
  let linkUrl;
  try { linkUrl = new URL(link); } catch { return Promise.reject(new Error('msmc returned an invalid Microsoft login link.')); }
  if (linkUrl.protocol !== 'https:' ||
      !['login.microsoftonline.com', 'login.live.com'].includes(linkUrl.hostname))
    return Promise.reject(new Error(`Refusing to open unexpected login host: ${linkUrl.hostname}`));
  log(`Opening Microsoft login (${linkUrl.hostname}${linkUrl.pathname})`);

  loginInProgress = true;
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      width: 520, height: 720,
      parent: mainWindow || undefined,
      title: 'Microsoft account',
      icon: path.join(__dirname, '..', 'assets', 'icon.png'),
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true,
      },
    });
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error('Microsoft login timed out after 5 minutes. Try again.'));
    }, 5 * 60 * 1000);
    function finish(err, code) {
      if (settled) return;
      settled = true;
      loginInProgress = false;
      clearTimeout(timer);
      if (!win.isDestroyed()) win.destroy();
      if (err) reject(err); else resolve(code);
    }
    function isRedirect(url) {
      if (redirectUri && url.startsWith(redirectUri)) return true;
      try {
        const u = new URL(url);
        return (u.hostname === 'login.microsoftonline.com' && u.pathname === '/common/oauth2/nativeclient') ||
               (u.hostname === 'login.live.com' && u.pathname === '/oauth20_desktop.srf');
      } catch { return false; }
    }
    function checkUrl(url) {
      if (settled || !url) return;
      let u;
      try { u = new URL(url); } catch { return; }
      // Host/path only — the query string carries the auth code.
      log(`Microsoft login navigation: ${u.hostname}${u.pathname}`);
      if (!isRedirect(url)) return;
      const code = u.searchParams.get('code');
      const error = u.searchParams.get('error');
      if (code) {
        log('Microsoft login code captured; closing login window.');
        finish(null, code);
      } else if (error) {
        const desc = (u.searchParams.get('error_description') || '').slice(0, 300);
        finish(new Error(`Microsoft login failed (${error})${desc ? ': ' + desc : ''}`));
      } else {
        finish(new Error('Microsoft returned to the redirect page without a login code. ' +
          'Check the redirect URI registered in Azure matches ' + MS_REDIRECT_URI));
      }
    }
    win.webContents.on('will-navigate', (_e, url) => checkUrl(url));
    win.webContents.on('will-redirect', (_e, url) => checkUrl(url));
    win.webContents.on('did-navigate', (_e, url) => checkUrl(url));
    win.webContents.on('did-navigate-in-page', (_e, url) => checkUrl(url));
    win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      let where = '';
      try { const u = new URL(validatedURL); where = ` at ${u.hostname}${u.pathname}`; } catch {}
      log(`Microsoft login page failed to load (${errorCode} ${errorDescription})${where}`);
      // -3 is ERR_ABORTED, normal when we destroy the window on capture.
      if (isMainFrame && errorCode !== -3 && !isRedirect(validatedURL))
        finish(new Error(`Microsoft login page failed to load (${errorCode}: ${errorDescription}). Check your connection and try again.`));
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      // Keep Microsoft popups inside this window so the code capture sees them.
      try {
        const u = new URL(url);
        if (u.protocol === 'https:' &&
            ['login.microsoftonline.com', 'login.live.com', 'account.live.com'].includes(u.hostname))
          win.loadURL(url);
      } catch {}
      return { action: 'deny' };
    });
    win.on('closed', () => finish(new Error('Microsoft login window was closed before login finished.')));
    win.loadURL(link).catch(async (e) => {
      if (!settled) finish(new Error(`Could not open Microsoft login page: ${await describeError(e)}`));
    });
  });
}
// Minecraft stage shared by fresh login and saved-login restore.
// A 403 / "Invalid app registration" here means Microsoft + Xbox sign-in
// already succeeded and Mojang has not approved this Azure app for
// Minecraft API access yet — say that plainly instead of a raw error.
async function getMinecraftOrFriendly(xboxManager) {
  log('Login stage: requesting Minecraft sign-in/profile...');
  try {
    const token = await xboxManager.getMinecraft();
    log('Login stage: Minecraft profile received.');
    return token;
  } catch (e) {
    const described = await describeError(e);
    const status = errorStatus(e);
    log(`Minecraft stage failed${status ? ` (HTTP ${status})` : ''}: ${described}`);
    if (status === 403 || /invalid app registration/i.test(described))
      throw new Error(`${MOJANG_APPROVAL_MESSAGE} (HTTP ${status || 403}: ${described})`);
    throw new Error(`Minecraft sign-in/profile stage failed: ${described}`);
  }
}
async function loginInternal() {
  const { authManager, warning: clientIdWarning, redirectUri } = createAuth();
  const code = await openMicrosoftLogin(authManager, redirectUri);
  log('Login stage: code captured; exchanging Microsoft token and signing in to Xbox...');
  let xboxManager;
  try {
    xboxManager = await authManager.login(code);
  } catch (e) {
    throw new Error(`Microsoft token exchange / Xbox sign-in stage failed: ${await describeError(e)}`);
  }
  log('Login stage: Microsoft token exchange and Xbox sign-in succeeded.');
  mcToken = await getMinecraftOrFriendly(xboxManager);
  if (!mcToken.profile || !mcToken.profile.name || !mcToken.profile.id)
    throw new Error('This Microsoft account does not own Minecraft Java Edition (no Minecraft profile found). ' +
      'Log in with the account that owns the game, or buy Minecraft at minecraft.net.');
  account = { name: mcToken.profile.name, uuid: mcToken.profile.id };
  const refresh = (xboxManager.msToken && xboxManager.msToken.refresh_token) ||
                  (authManager.token && authManager.token.refresh_token) || null;
  const stored = storeRefreshToken(refresh);
  log(`Logged in as ${account.name}`);
  return { account, warning: [clientIdWarning, stored.warning].filter(Boolean).join(' ') || null };
}
async function login() {
  return withOp('login', 'Microsoft login', loginInternal);
}
async function tryRestoreLogin() {
  if (opInProgress) return { account }; // a login/launch is already running
  beginOp('restore', 'Saved-login restore');
  try { return await tryRestoreLoginInternal(); }
  finally { endOp('restore'); }
}
async function tryRestoreLoginInternal() {
  const refresh = readRefreshToken();
  if (!refresh) return { account: null };
  try {
    const { authManager, warning: clientIdWarning } = createAuth();
    log('Saved-login stage: refreshing Microsoft/Xbox tokens...');
    let xboxManager;
    try {
      xboxManager = await authManager.refresh(refresh);
    } catch (e) {
      throw new Error(`Microsoft token refresh / Xbox sign-in stage failed: ${await describeError(e)}`);
    }
    log('Saved-login stage: Microsoft/Xbox tokens refreshed.');
    mcToken = await getMinecraftOrFriendly(xboxManager);
    if (!mcToken.profile || !mcToken.profile.name || !mcToken.profile.id)
      throw new Error('Saved account has no Minecraft profile.');
    account = { name: mcToken.profile.name, uuid: mcToken.profile.id };
    const next = (xboxManager.msToken && xboxManager.msToken.refresh_token) || null;
    if (next) storeRefreshToken(next);
    return { account, warning: clientIdWarning };
  } catch (e) {
    const described = await describeError(e);
    log(`Saved login could not be restored: ${described}`);
    return { account: null, error: described };
  }
}

// ---- Launch Minecraft ----
async function launchGame(joinServer) {
  if (gameRunning())
    throw new Error('Minecraft is already running. Close the game first, then launch again.');
  return withOp('launch', 'Launching Minecraft', () => launchGameInternal(joinServer));
}
async function launchGameInternal(joinServer) {
  if (!mcToken || !account) throw new Error('Log in with Microsoft first.');
  const settings = loadSettings();
  // Resolve Java 17 first (downloads the portable runtime once if this PC
  // has no Java 17) so Packwiz and the game use the exact same Java.
  const java = await requireJava();
  // Always reflect the server: run the pack update check before every
  // launch, like Prism does on Play. If the check fails (offline) but
  // the pack is already installed, warn and launch the installed copy
  // rather than locking the player out.
  progress('Checking for pack updates', null, '');
  try {
    await installPackInternal(java);
  } catch (e) {
    const described = await describeError(e);
    if (installedModCount() === 0)
      throw new Error(`Pack install/update failed and no installed pack was found: ${described}`);
    log(`WARNING: pack update check failed, launching installed version. ${described}`);
    progress('Update check failed — launching installed version', null, described.slice(0, 160));
  }
  const fabricId = await installFabricProfile();
  const { Client } = require('minecraft-launcher-core');
  const launcher = new Client();
  const opts = {
    clientPackage: null,
    authorization: mcToken.mclc(),
    root: instanceDir(),
    version: { number: CONFIG.minecraftVersion, type: 'release', custom: fabricId },
    memory: { max: `${settings.ramGb}G`, min: '2G' },
    // javaw.exe sibling when available: no black console window.
    javaPath: java.launchCmd,
    // MCLC: customArgs are JVM args (Java rejects --quickPlayMultiplayer
    // there, which is why Join failed while PLAY worked). Use its
    // dedicated quickPlay option so the flag lands in the game args.
    ...(joinServer ? { quickPlay: { type: 'multiplayer', identifier: CONFIG.serverAddress } } : {}),
  };
  launcher.on('debug', (e) => log(`[MCLC] ${e}`));
  launcher.on('data', (e) => log(String(e).trim()));
  launcher.on('progress', (e) => progress(`Downloading ${e.type || 'game files'}`, e.total ? Math.round((e.task / e.total) * 100) : null, ''));
  progress('Launching Minecraft', null, joinServer ? `Joining ${CONFIG.serverAddress}` : '');
  const child = await launcher.launch(opts);
  if (!child) throw new Error('Minecraft failed to start. See Help / Logs.');
  gameChild = child;
  const launchedAt = Date.now();
  child.on('close', (code) => {
    const ranSeconds = Math.round((Date.now() - launchedAt) / 1000);
    if (gameChild === child) gameChild = null;
    log(`Minecraft closed (exit code ${code}, ran ${ranSeconds}s).`);
    if (code !== 0 && ranSeconds < 60)
      progress('Minecraft closed unexpectedly',
        null, 'It crashed soon after starting. Check Help / Logs — a broken shader/resourcepack you added, or a mod error, is the usual cause. Removing recently added files from Settings folders often fixes it.');
    else
      progress('Minecraft closed', 100, 'Press PLAY or Direct Connection to launch again.');
    if (typeof maybeNotifyUpdateReady === 'function') maybeNotifyUpdateReady();
  });
  child.on('error', (e) => log(`Minecraft process error: ${e.message}`));
  log(`Minecraft launched${joinServer ? ' (quick-play ' + CONFIG.serverAddress + ')' : ''}. If quick-play is unsupported on this build, paste the server address in Multiplayer.`);
  return { launched: true, serverAddress: CONFIG.serverAddress };
}

// ---- IPC ----
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try { return { ok: true, result: await fn(...args) }; }
    catch (e) {
      const described = await describeError(e);
      log(`ERROR ${channel}: ${described}`);
      return { ok: false, error: described };
    }
  });
}
handle('app:config', () => ({ ...CONFIG, instanceDir: instanceDir(), account, maxRamGb: maxRamGb(), launcherVersion: app.getVersion(), updateState: { ...updateState } }));
handle('app:update:status', () => ({ ...updateState, currentVersion: app.getVersion() }));
handle('app:update:check', () => checkForLauncherUpdate());
handle('app:update:install', () => installLauncherUpdate());
handle('app:settings:get', () => loadSettings());
handle('app:settings:set', (s) => saveSettings({ ...loadSettings(), ...(s && typeof s === 'object' ? s : {}) }));
handle('app:java:check', async () => {
  const j = await resolveJava(false);
  return { found: j.ok !== false, ok: j.ok !== false, willDownload: !!j.willDownload,
    source: j.source, major: j.major, raw: j.raw, message: j.message, downloadUrl: CONFIG.javaDownloadUrl };
});
// Explicit test/pre-download button: fetches the portable runtime even if
// system Java 17 exists, so it can be verified before a player needs it.
handle('app:java:download', async () => {
  if (opInProgress && opInProgress.name !== 'launch' && opInProgress.name !== 'install')
    throw new Error(`${opInProgress.label} is already in progress — wait for it to finish, then try again.`);
  const got = await ensureBundledJava();
  return { ...got, path: got.cmd };
});
handle('app:openExternal', (url) => {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { throw new Error('Invalid link.'); }
  const allowedHosts = ['adoptium.net', 'github.com', 'thegangsmoddedadventure.github.io', 'minecraft.net'];
  if (parsed.protocol !== 'https:' || !allowedHosts.includes(parsed.hostname))
    throw new Error('That link is not on the launcher allow-list.');
  return shell.openExternal(parsed.toString());
});
async function openPathOrThrow(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const err = await shell.openPath(dir);
  if (err) throw new Error(`Could not open folder ${dir}: ${err}`);
  return { opened: dir };
}
handle('app:openInstance', () => openPathOrThrow(instanceDir()));
// Player content folders (shaders, schematics, resource packs). Whitelist
// only — renderer can never ask for an arbitrary path.
handle('app:openFolder', (name) => {
  const allowed = { shaderpacks: 'shaderpacks', schematics: 'schematics', resourcepacks: 'resourcepacks' };
  const sub = allowed[String(name || '')];
  if (!sub) throw new Error('Unknown folder.');
  return openPathOrThrow(path.join(instanceDir(), sub));
});
handle('auth:login', login);
handle('auth:restore', tryRestoreLogin);
handle('auth:logout', () => {
  if (opInProgress)
    throw new Error(`${opInProgress.label} is in progress — wait for it to finish before logging out.`);
  if (gameRunning())
    throw new Error('Minecraft is running — close the game before logging out.');
  mcToken = null; account = null;
  try { fs.unlinkSync(tokenPath()); } catch {}
  return { account: null };
});
handle('pack:install', () => {
  if (gameRunning())
    throw new Error('Minecraft is running — close the game before updating the pack.');
  return withOp('install', 'Pack install/update', () => installPackInternal());
});
handle('game:launch', (join) => launchGame(!!join));
handle('updates:list', async () => {
  // Runtime fetch from GitHub; labelled offline fallback, never hardcoded as current.
  try {
    const commits = await fetchJson(`https://api.github.com/repos/${CONFIG.githubRepo}/commits?per_page=15`);
    let packVersion = null;
    try {
      const toml = await fetchText(`https://raw.githubusercontent.com/${CONFIG.githubRepo}/main/pack.toml`);
      const m = toml.match(/^\s*version\s*=\s*"([^"]+)"/m); if (m) packVersion = m[1];
    } catch {}
    const items = (Array.isArray(commits) ? commits : [])
      .filter((c) => c && c.commit && typeof c.commit.message === 'string')
      .map((c) => ({
        date: (c.commit.author && c.commit.author.date) || null,
        message: c.commit.message.split('\n')[0].slice(0, 200),
        url: typeof c.html_url === 'string' ? c.html_url : null,
      }));
    if (!items.length) throw new Error('GitHub returned no update information.');
    return { offline: false, packVersion, items };
  } catch (e) {
    return { offline: true, packVersion: null, error: await describeError(e),
      items: [{ date: null, message: 'Offline fallback: could not reach GitHub. Last version covered in launcher notes was v1.1.42 — this may not be current.', url: null }] };
  }
});
// --- kits availability start ---
// Availability only: no claiming, balances, keys, or credentials. The
// UUID comes from the main-process logged-in account, never renderer
// input. GoldClaim answers for offline players whose UUID it has cached;
// an unknown UUID is a 404 ("connect in-game once").
const KIT_NAMES = ['Weekly Kit 1', 'Weekly Kit 2', 'Weekly Kit 3', 'Monthly Kit'];
const KIT_ALIASES = {
  weeklykit1: 'Weekly Kit 1', weekly1: 'Weekly Kit 1', week1: 'Weekly Kit 1',
  weeklykit2: 'Weekly Kit 2', weekly2: 'Weekly Kit 2', week2: 'Weekly Kit 2',
  weeklykit3: 'Weekly Kit 3', weekly3: 'Weekly Kit 3', week3: 'Weekly Kit 3',
  monthlykit: 'Monthly Kit', monthly: 'Monthly Kit',
};
function unknownKits() {
  return KIT_NAMES.map((name) => ({ name, status: 'unknown' }));
}
function normalizeMinecraftUuid(value) {
  const compact = String(value || '').trim().replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) return null;
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}
function canonicalKitName(value) {
  if (typeof value !== 'string') return null;
  return KIT_ALIASES[value.toLowerCase().replace(/[^a-z0-9]/g, '')] || null;
}
function parseKitsResponse(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.kits))
    throw new Error('Malformed kits response.');
  const byName = new Map();
  for (const entry of data.kits) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.name !== 'string' || typeof entry.available !== 'boolean')
      throw new Error('Malformed kits response.');
    const name = canonicalKitName(entry.name);
    if (!name) continue; // tolerate extra future kits
    if (byName.has(name)) throw new Error('Malformed kits response.');
    byName.set(name, entry.available);
  }
  if (KIT_NAMES.some((name) => !byName.has(name)))
    throw new Error('Malformed kits response.');
  return KIT_NAMES.map((name) => ({
    name,
    status: byName.get(name) ? 'available' : 'not-available',
  }));
}
function buildKitsUrl(baseUrl, uuid) {
  const url = new URL(baseUrl || DEFAULT_KITS_API_URL);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password)
    throw new Error('Invalid kits API address.');
  url.hash = '';
  url.searchParams.set('uuid', uuid);
  return url.toString();
}
function fetchKitsJson(urlString, { timeoutMs = 5000, maxBytes = 65536 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const get = (current, redirects) => {
      let parsed;
      try { parsed = new URL(current); } catch { return done(reject, new Error('Invalid kits API address.')); }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password)
        return done(reject, new Error('Invalid kits API address.'));
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const e = new Error('Kits check timed out.'); e.code = 'KITS_TIMEOUT';
        return done(reject, e);
      }
      const transport = parsed.protocol === 'https:' ? https : http;
      let timer = null;
      const req = transport.get(parsed, {
        headers: { Accept: 'application/json', 'User-Agent': 'Gangs-Launcher/0.1.4' },
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          clearTimeout(timer);
          res.resume();
          if (redirects >= 3) return done(reject, new Error('Too many kits API redirects.'));
          let next;
          try { next = new URL(res.headers.location, parsed); } catch {
            return done(reject, new Error('Invalid kits API redirect.'));
          }
          if (parsed.protocol === 'https:' && next.protocol !== 'https:')
            return done(reject, new Error('Refused insecure kits API redirect.'));
          return get(next.toString(), redirects + 1);
        }
        const chunks = []; let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            const e = new Error('Kits response was too large.'); e.code = 'KITS_TOO_LARGE';
            req.destroy(e);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(timer);
          if (res.statusCode !== 200) {
            const e = new Error(`Kits API returned HTTP ${res.statusCode}.`);
            e.statusCode = res.statusCode;
            return done(reject, e);
          }
          try { done(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch {
            const e = new Error('Malformed kits response.'); e.code = 'KITS_MALFORMED';
            done(reject, e);
          }
        });
        res.on('error', (e) => { clearTimeout(timer); done(reject, e); });
      });
      timer = setTimeout(() => {
        const e = new Error('Kits check timed out.'); e.code = 'KITS_TIMEOUT';
        req.destroy(e);
      }, remaining);
      req.on('error', (e) => { clearTimeout(timer); done(reject, e); });
    };
    get(urlString, 0);
  });
}
async function getKitsStatus({ account: acct, baseUrl, fetchImpl = fetchKitsJson } = {}) {
  const uuid = normalizeMinecraftUuid(acct && acct.uuid);
  if (!uuid) return {
    configured: true, state: 'logged-out',
    message: 'Log in with Microsoft to check your kits. Kits are claimed in-game on tgma.dedimc.io.',
    kits: unknownKits(),
  };
  try {
    const data = await fetchImpl(buildKitsUrl(baseUrl, uuid));
    return {
      configured: true, state: 'ok',
      message: 'Kits are claimed in-game on tgma.dedimc.io. The launcher only shows availability.',
      kits: parseKitsResponse(data),
    };
  } catch (e) {
    if (e && e.statusCode === 404) return {
      configured: true, state: 'unknown-player',
      message: "We couldn't find your player record yet — connect in-game once, then come back and hit Refresh. Kits are claimed in-game on tgma.dedimc.io.",
      kits: unknownKits(),
    };
    const reason = e && e.code === 'KITS_TIMEOUT' ? 'timeout' :
      e && (e.code === 'KITS_MALFORMED' || e.code === 'KITS_TOO_LARGE' ||
        /malformed/i.test(String(e.message || ''))) ? 'malformed' :
      e && e.statusCode ? `http-${e.statusCode}` : 'network';
    return {
      configured: true, state: 'error', reason,
      message: 'Could not check kit availability right now — hit Refresh to try again. Kits are claimed in-game on tgma.dedimc.io.',
      kits: unknownKits(),
    };
  }
}
// --- kits availability end ---
handle('kits:status', async () => {
  const result = await getKitsStatus({ account, baseUrl: loadSettings().kitsApiUrl });
  if (result.state === 'error') log(`Kits check failed (${result.reason || 'error'}).`);
  return result;
});
handle('mods:list', () => {
  const dir = path.join(instanceDir(), 'mods');
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
      return { installed: false, mods: [], message: 'Install the pack first — mods will appear here.' };
    const mods = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.jar')).sort();
    return { installed: mods.length > 0, mods,
      message: mods.length ? `${mods.length} mods installed.` : 'No mods found — press Install / Update.' };
  } catch (e) {
    return { installed: false, mods: [], message: `Could not read mods folder: ${e.message}` };
  }
});
// ---- Live profile skin (logged-in player's face + skin editor) ----
// The editor auto-loads the logged-in player's own current skin, never a
// bundled/preset skin. Main uses the UUID it tracked at login/restore;
// the renderer cannot supply a URL or UUID.
function httpsGetBuffer(url, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Gangs-Launcher/0.1' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = []; let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) { req.destroy(new Error('Response too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
  });
}
async function fetchProfileSkin(uuid, { requireModern = true, label = 'profile' } = {}) {
  const normalized = String(uuid || '').replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(normalized)) throw new Error('Minecraft profile UUID is invalid.');
  const profileBuf = await httpsGetBuffer(
    `https://sessionserver.mojang.com/session/minecraft/profile/${normalized}`, 64 * 1024, 8000);
  const profile = JSON.parse(profileBuf.toString('utf8'));
  const prop = (profile.properties || []).find((p) => p.name === 'textures');
  if (!prop || typeof prop.value !== 'string' || prop.value.length > 32 * 1024)
    throw new Error('Minecraft profile has no textures property.');
  const textures = JSON.parse(Buffer.from(prop.value, 'base64').toString('utf8'));
  const skin = textures && textures.textures && textures.textures.SKIN;
  if (!skin || typeof skin.url !== 'string') throw new Error('Minecraft profile has no skin texture.');
  // Mojang returns http://textures.minecraft.net/... — validate the host
  // and path strictly, then fetch over https only.
  const u = new URL(skin.url);
  if (u.hostname !== 'textures.minecraft.net' || !/^\/texture\/[0-9a-f]+$/i.test(u.pathname))
    throw new Error('Refusing unexpected skin texture URL.');
  u.protocol = 'https:';
  const png = await httpsGetBuffer(u.toString(), 256 * 1024, 8000);
  if (png.length < 100 || png.readUInt32BE(0) !== 0x89504e47)
    throw new Error('Downloaded skin is not a valid PNG.');
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  // The account face only needs the head regions, which are in the same
  // place on legacy 64x32 skins; the editor converts legacy skins to the
  // modern layout, so both paths accept either height.
  if (width !== 64 || (requireModern ? height !== 64 : (height !== 64 && height !== 32)))
    throw new Error(`Downloaded skin is not ${requireModern ? '64x64' : '64x64 or 64x32'} (got ${width}x${height}).`);
  const model = skin.metadata && skin.metadata.model === 'slim' ? 'slim' : 'classic';
  log(`Loaded current ${label} skin from Minecraft profile (${model} model).`);
  return { dataUrl: `data:image/png;base64,${png.toString('base64')}`, model, source: 'live', uuid: normalized };
}
function fetchAccountSkin() {
  // Main tracks the logged-in account from login/restore; the renderer
  // supplies no UUID or URL, so it cannot point this at arbitrary targets.
  if (!account || !account.uuid) throw new Error('Log in with Microsoft first.');
  return fetchProfileSkin(account.uuid, { requireModern: false, label: 'account' });
}
handle('skin:fetchAccount', fetchAccountSkin);

// ---- Skin upload (official Minecraft Services API) ----
// Replaces the skin on the logged-in Minecraft account. Shared by the
// editor upload button and the skin swapper's "Apply to Minecraft".
const MAX_SKIN_PNG_BYTES = 256 * 1024;
function validateSkinPng(png, { allowLegacy = false } = {}) {
  if (!Buffer.isBuffer(png) || png.length < 100 || png.length > MAX_SKIN_PNG_BYTES ||
      png.readUInt32BE(0) !== 0x89504e47)
    throw new Error('Skin must be a valid PNG (64x64).');
  // IHDR width/height.
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (width !== 64 || (height !== 64 && !(allowLegacy && height === 32)))
    throw new Error(`Skin must be exactly 64x64${allowLegacy ? ' (or legacy 64x32)' : ''} (got ${width}x${height}).`);
  return { width, height };
}
function decodeSkinPngBase64(pngBase64) {
  if (typeof pngBase64 !== 'string' || !pngBase64 ||
      pngBase64.length > Math.ceil(MAX_SKIN_PNG_BYTES * 4 / 3) + 8)
    throw new Error('Skin image data is missing or too large.');
  return Buffer.from(pngBase64, 'base64');
}
async function uploadSkinPng(png, variant) {
  if (!mcToken || !account)
    throw new Error('Log in with Microsoft first — uploading a skin replaces the skin on your Minecraft account.');
  validateSkinPng(png);
  const boundary = '----GangsLauncher' + crypto.randomBytes(8).toString('hex');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="variant"\r\n\r\n${variant === 'slim' ? 'slim' : 'classic'}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="skin.png"\r\nContent-Type: image/png\r\n\r\n`),
    png,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.minecraftservices.com', path: '/minecraft/profile/skins', method: 'POST',
      headers: { Authorization: `Bearer ${mcToken.mcToken}`, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length },
    }, (r) => { let d = ''; r.on('data', (c) => d += c); r.on('end', () => resolve({ status: r.statusCode, body: d })); });
    req.setTimeout(15000, () => req.destroy(new Error('Skin upload timed out.')));
    req.on('error', reject); req.end(body);
  });
  if (res.status >= 200 && res.status < 300) {
    log(`Skin uploaded to Minecraft profile for ${account.name}.`);
    return { uploaded: true };
  }
  throw new Error(`Skin upload failed (HTTP ${res.status}): ${res.body.slice(0, 300)}`);
}
handle('skin:upload', (pngBase64, variant) =>
  withOp('skin-upload', 'Skin upload', () =>
    uploadSkinPng(decodeSkinPngBase64(pngBase64), variant)));

// ---- Skin swapper library (local, per-user) ----
// Saved skins live in userData/skins/<id>.png with an index.json of
// {id, name, variant, createdAt}. The renderer only ever passes an id
// (strictly validated) or PNG data + a display name — never a file path.
const MAX_SAVED_SKINS = 100;
const SKIN_ID_RE = /^[a-z0-9][a-z0-9-]{7,63}$/;
function skinsDir() { return path.join(userDir(), 'skins'); }
function skinIndexPath() { return path.join(skinsDir(), 'index.json'); }
function sanitizeSkinName(name) {
  const clean = String(name == null ? '' : name)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  return clean || 'Untitled skin';
}
function readSkinIndex() {
  try {
    const parsed = JSON.parse(fs.readFileSync(skinIndexPath(), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e) => e && SKIN_ID_RE.test(String(e.id || ''))).slice(0, MAX_SAVED_SKINS);
  } catch { return []; }
}
function writeSkinIndex(entries) {
  fs.mkdirSync(skinsDir(), { recursive: true });
  const tmp = skinIndexPath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2));
  fs.renameSync(tmp, skinIndexPath());
}
function skinFilePath(id) {
  if (!SKIN_ID_RE.test(String(id || ''))) throw new Error('Invalid saved-skin id.');
  return path.join(skinsDir(), `${id}.png`);
}
function listSavedSkins() {
  const entries = readSkinIndex();
  const skins = [];
  for (const entry of entries) {
    try {
      const png = fs.readFileSync(skinFilePath(entry.id));
      validateSkinPng(png);
      skins.push({
        id: entry.id,
        name: sanitizeSkinName(entry.name),
        variant: entry.variant === 'slim' ? 'slim' : 'classic',
        createdAt: entry.createdAt || null,
        dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      });
    } catch { /* skip missing/corrupt entry rather than failing the list */ }
  }
  return { skins };
}
function saveSavedSkin(name, pngBase64, variant) {
  const entries = readSkinIndex();
  if (entries.length >= MAX_SAVED_SKINS)
    throw new Error(`Skin library is full (${MAX_SAVED_SKINS} skins). Delete one first.`);
  const png = decodeSkinPngBase64(pngBase64);
  validateSkinPng(png);
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
  const entry = {
    id,
    name: sanitizeSkinName(name),
    variant: variant === 'slim' ? 'slim' : 'classic',
    createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(skinsDir(), { recursive: true });
  fs.writeFileSync(skinFilePath(id), png);
  try {
    writeSkinIndex([entry, ...entries]);
  } catch (e) {
    try { fs.unlinkSync(skinFilePath(id)); } catch {}
    throw e;
  }
  log(`Saved skin "${entry.name}" to the local skin library.`);
  return { skin: { ...entry, dataUrl: `data:image/png;base64,${png.toString('base64')}` } };
}
function deleteSavedSkin(id) {
  const entries = readSkinIndex();
  const next = entries.filter((e) => e.id !== id);
  if (next.length === entries.length) throw new Error('That saved skin no longer exists.');
  writeSkinIndex(next);
  try { fs.unlinkSync(skinFilePath(id)); } catch {}
  return { deleted: true };
}
async function applySavedSkin(id) {
  const entry = readSkinIndex().find((e) => e.id === id);
  if (!entry) throw new Error('That saved skin no longer exists.');
  const png = fs.readFileSync(skinFilePath(id));
  await uploadSkinPng(png, entry.variant);
  return { applied: true, name: sanitizeSkinName(entry.name) };
}
handle('skin:library:list', listSavedSkins);
handle('skin:library:save', (name, pngBase64, variant) => saveSavedSkin(name, pngBase64, variant));
handle('skin:library:delete', (id) => {
  if (opInProgress && opInProgress.name === 'skin-upload')
    throw new Error('A skin upload/apply is in progress — wait for it to finish before deleting skins.');
  return deleteSavedSkin(String(id || ''));
});
handle('skin:library:apply', (id) =>
  withOp('skin-upload', 'Skin apply', () => applySavedSkin(String(id || ''))));
handle('logs:get', () => ({ lines: launchLog.slice(-200), logPath: logPath() }));

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 800, minWidth: 960, minHeight: 620,
    backgroundColor: '#171221', title: 'Gangs Launcher',
    // PNG/ICO, not WebP: Windows/Electron ignores WebP window icons and
    // falls back to the default Electron icon in the title bar.
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.on('close', (e) => {
    if (updateInstalling || !opInProgress) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      icon: path.join(__dirname, '..', 'assets', 'icon.png'),
      buttons: ['Keep launcher open', 'Close anyway'],
      defaultId: 0, cancelId: 0,
      title: 'Gangs Launcher',
      message: `${opInProgress.label} is still in progress.`,
      detail: 'Closing now will interrupt it. Nothing will be corrupted — downloads and updates restart cleanly next launch — but you will have to run it again.',
    });
    if (choice === 0) e.preventDefault();
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}
app.whenReady().then(() => {
  createWindow();
  if (!String(CONFIG.microsoftClientId || '').trim())
    log(`WARNING: ${NO_CLIENT_ID_WARNING}`);
  // Self-update check shortly after startup (let the window/login settle
  // first), then every 4 hours for launchers left open all day.
  setTimeout(() => { checkForLauncherUpdate().catch(() => {}); }, 5000);
  setInterval(() => { checkForLauncherUpdate().catch(() => {}); }, 4 * 60 * 60 * 1000);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
