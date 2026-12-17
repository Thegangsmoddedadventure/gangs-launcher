const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
let config = null;
let currentAccount = null;
let skinEditorVisited = false;
let skinEditorPristine = true; // no manual load/paint yet — safe to auto-load
let skinAutoLoadedForUuid = null;
let skinLoadSeq = 0;

function setStatus(t) { $('#status').textContent = t; }
function unwrap(r) { if (!r.ok) throw new Error(r.error); return r.result; }

// Gang-themed modal replacing native confirm()/alert() (plain grey OS
// dialogs don't match the launcher). Promise-based: gangConfirm resolves
// true/false, gangAlert resolves when dismissed. One dialog at a time —
// a second confirm while one is open (button spam / cat on keyboard)
// resolves false instead of stacking; alerts queue behind an open dialog.
let gangModalOpen = false;
let gangAlertQueue = Promise.resolve();
function showGangModal({ title, body, confirmLabel, cancelLabel, destructive = false, alertOnly = false }) {
  return new Promise((resolve) => {
    const overlay = $('#gangModalOverlay');
    const confirmBtn = $('#gangModalConfirm');
    const cancelBtn = $('#gangModalCancel');
    const previouslyFocused = document.activeElement;
    $('#gangModalTitle').textContent = title;
    $('#gangModalBody').textContent = body;
    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = destructive ? 'danger' : 'play';
    cancelBtn.textContent = cancelLabel || 'Not yet';
    cancelBtn.hidden = alertOnly;
    gangModalOpen = true;
    overlay.hidden = false;
    // Destructive: focus the safe choice. Otherwise focus the action.
    (destructive ? cancelBtn : confirmBtn).focus();
    function done(result) {
      overlay.hidden = true;
      gangModalOpen = false;
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      overlay.onmousedown = null;
      document.removeEventListener('keydown', onKey, true);
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
      resolve(result);
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      else if (e.key === 'Tab') {
        // Keep focus inside the dialog.
        const btns = alertOnly ? [confirmBtn] : [cancelBtn, confirmBtn];
        const i = btns.indexOf(document.activeElement);
        e.preventDefault();
        btns[(i + (e.shiftKey ? -1 : 1) + btns.length) % btns.length].focus();
      }
      // Enter activates the focused button natively: the action on safe
      // dialogs, "Keep it"/cancel on destructive ones (focused by default).
    }
    confirmBtn.onclick = () => done(true);
    cancelBtn.onclick = () => done(false);
    overlay.onmousedown = (e) => { if (e.target === overlay) done(false); };
    document.addEventListener('keydown', onKey, true);
  });
}
function gangConfirm(opts) {
  if (gangModalOpen) return Promise.resolve(false);
  return showGangModal(opts);
}
function gangAlert(title, body) {
  const run = () => showGangModal({ title, body, confirmLabel: 'Got it', alertOnly: true });
  gangAlertQueue = gangAlertQueue.then(run, run);
  return gangAlertQueue;
}
// Global action lock: cat-on-keyboard / button spam can never start two
// major actions at once. Main process enforces this too — this is the
// visible half (buttons grey out, status explains).
let actionBusy = false;
const ACTION_BUTTONS = ['#playBtn', '#joinBtn', '#installBtn', '#loginBtn',
  '#logoutBtn', '#uploadSkin', '#downloadJava', '#saveSettings', '#checkLauncherUpdate'];
function setActionButtons(disabled) {
  for (const sel of ACTION_BUTTONS) {
    const el = $(sel);
    if (el) el.disabled = disabled;
  }
}
async function busy(btn, fn) {
  if (actionBusy) { setStatus('Wait — something is already in progress.'); return; }
  actionBusy = true;
  const old = btn.textContent;
  setActionButtons(true);
  try { return await fn(); }
  catch (e) { setStatus('Error: ' + e.message); await gangAlert('Something went sideways', e.message); }
  finally { actionBusy = false; setActionButtons(false); btn.textContent = old; }
}

// Tabs
$$('#nav button').forEach((b) => b.onclick = () => {
  $$('#nav button').forEach((x) => x.classList.toggle('active', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  if (b.dataset.tab === 'updates') loadUpdates();
  if (b.dataset.tab === 'kits') loadKits();
  if (b.dataset.tab === 'mods') loadMods();
  if (b.dataset.tab === 'help') loadLogs();
  if (b.dataset.tab === 'skin') onSkinTabOpened();
});
$$('[data-goto]').forEach((b) => b.onclick = () =>
  document.querySelector(`#nav button[data-tab="${b.dataset.goto}"]`).click());

// Progress + logs from main
window.gangs.onProgress(({ stage, percent, detail }) => {
  if (stage === 'Minecraft closed' || stage === 'Minecraft closed unexpectedly')
    setStatus(detail ? `${stage} — ${detail}` : stage);
  $('#progressWrap').hidden = false;
  $('#progressText').textContent = stage + (detail ? ' — ' + detail : '');
  if (percent !== null && percent !== undefined) $('#progressBar').style.width = percent + '%';
});


// Launcher self-update status + restart prompt. Main downloads in the
// background and only sends prompt:true when no game/critical op is
// running; here we additionally wait out renderer-side busy actions and
// any open gang modal, so the prompt never stomps on the player.
let updatePromptPending = null; // update state waiting to prompt
let updatePromptShowing = false;
let updateDismissedVersion = null; // "Later" — installs on quit instead
function renderUpdateState(st) {
  if (!st) return;
  const text = st.message || '';
  const home = $('#updateStatus'); if (home) home.textContent = text;
  const settings = $('#settingsUpdateStatus'); if (settings) settings.textContent = text;
}
async function maybeShowUpdatePrompt() {
  if (!updatePromptPending || updatePromptShowing) return;
  if (actionBusy || gangModalOpen) return; // retry when things go quiet
  const st = updatePromptPending;
  updatePromptPending = null;
  updatePromptShowing = true;
  try {
    const yes = await gangConfirm({
      title: `Launcher v${st.version} is ready`,
      confirmLabel: 'Update now',
      cancelLabel: 'Later',
      body: `A new Gangs Launcher (v${st.version}) has downloaded in the background.\n\n` +
        'Update now restarts the launcher and installs it — your login, settings, pack and saved skins stay put. ' +
        'Windows may show a SmartScreen warning because the installer is unsigned: More info, then Run anyway.\n\n' +
        'Later keeps playing on this version; the update installs automatically when you close the launcher.',
    });
    if (yes) {
      setStatus(`Restarting to install launcher v${st.version}…`);
      unwrap(await window.gangs.installUpdate());
    } else {
      updateDismissedVersion = st.version;
      renderUpdateState({ message: `Launcher v${st.version} will install when you close the launcher.` });
    }
  } catch (e) {
    // e.g. game/op started between prompt and click — main defers safely.
    renderUpdateState({ message: e.message });
  } finally { updatePromptShowing = false; }
}
if (window.gangs.onUpdate) window.gangs.onUpdate((st) => {
  renderUpdateState(st);
  if (st && st.prompt && st.state === 'downloaded' && st.version !== updateDismissedVersion) {
    updatePromptPending = st;
    maybeShowUpdatePrompt();
  }
});
// Re-check for a queued prompt whenever a busy action finishes.
setInterval(() => { if (updatePromptPending) maybeShowUpdatePrompt(); }, 3000);
const checkUpdateBtn = $('#checkLauncherUpdate');
if (checkUpdateBtn) checkUpdateBtn.onclick = (e) => busy(e.target, async () => {
  renderUpdateState({ message: 'Checking for launcher updates…' });
  const st = unwrap(await window.gangs.checkForUpdate());
  renderUpdateState(st);
  if (st.state === 'dev') setStatus('Launcher self-update is off in dev mode.');
});

// Account
// Player face next to the account name / Log out button: head front
// (8x8 at 8,8) with the hat overlay (8x8 at 40,8) composited on top.
// Those regions are identical on modern 64x64 and legacy 64x32 skins.
const accountFaceCache = new Map(); // uuid -> skin dataUrl
let accountFaceRequest = 0;
function drawAccountFace(dataUrl, request) {
  const img = new Image();
  img.onload = () => {
    if (request !== accountFaceRequest) return; // logged out / switched since
    const canvas = $('#accountFace');
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, 8, 8);
    ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8);   // head front
    ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8);  // hat overlay
    canvas.hidden = false;
  };
  img.onerror = () => { if (request === accountFaceRequest) $('#accountFace').hidden = true; };
  img.src = dataUrl;
}
async function loadAccountFace(account) {
  const request = ++accountFaceRequest;
  const canvas = $('#accountFace');
  if (!account || !account.uuid) { canvas.hidden = true; return; }
  const uuid = String(account.uuid).replace(/-/g, '').toLowerCase();
  const cached = accountFaceCache.get(uuid);
  if (cached) { drawAccountFace(cached, request); return; }
  // Reserve the 40px slot while fetching so the sidebar doesn't jump;
  // hidden again below if the fetch fails.
  canvas.getContext('2d').clearRect(0, 0, 8, 8);
  canvas.hidden = false;
  try {
    if (!window.gangs.fetchAccountSkin) { canvas.hidden = true; return; }
    const r = unwrap(await window.gangs.fetchAccountSkin());
    if (request !== accountFaceRequest || !r || r.uuid !== uuid) return;
    accountFaceCache.set(uuid, r.dataUrl);
    drawAccountFace(r.dataUrl, request);
  } catch {
    // Offline / no skin texture: hide gracefully, no broken-image icon.
    if (request === accountFaceRequest) canvas.hidden = true;
  }
}
function showAccount(account, warning) {
  const previousUuid = currentAccount && currentAccount.uuid;
  currentAccount = account || null;
  if (!account || account.uuid !== previousUuid) skinAutoLoadedForUuid = null;
  $('#accountName').textContent = account ? `Logged in as ${account.name}` : 'Not logged in';
  $('#loginBtn').hidden = !!account; $('#logoutBtn').hidden = !account;
  $('#loginWarn').textContent = warning || '';
  loadAccountFace(account);
  if (account) maybeAutoLoadAccountSkin();
  else if (skinEditorVisited && skinEditorPristine)
    $('#skinStatus').textContent = 'Log in to load your current skin.';
}
$('#loginBtn').onclick = (e) => busy(e.target, async () => {
  setStatus('Opening Microsoft login…');
  const r = unwrap(await window.gangs.login());
  showAccount(r.account, r.warning); setStatus(`Welcome, ${r.account.name}.`); loadKits();
});
$('#logoutBtn').onclick = (e) => busy(e.target, async () => {
  unwrap(await window.gangs.logout());
  showAccount(null);
  setStatus('Logged out.'); loadKits();
});

// Home actions
$('#installBtn').onclick = (e) => busy(e.target, async () => {
  setStatus('Installing / updating pack…');
  unwrap(await window.gangs.installPack());
  setStatus('Pack installed and up to date. Press PLAY.');
  loadMods();
});
$('#playBtn').onclick = (e) => busy(e.target, async () => {
  setStatus('Checking for pack updates, then launching Minecraft…');
  unwrap(await window.gangs.launch(false));
  setStatus('Minecraft launched.');
});
$('#joinBtn').onclick = (e) => busy(e.target, async () => {
  setStatus('Checking for pack updates, then connecting to the Gang\'s server…');
  const r = unwrap(await window.gangs.launch(true));
  setStatus(`Minecraft launched. If it does not auto-join, add server ${r.serverAddress} in Multiplayer.`);
});

// Updates
let updatesSeq = 0;
async function loadUpdates() {
  const seq = ++updatesSeq;
  $('#updatesList').innerHTML = '<p>Loading from GitHub…</p>';
  try {
    const r = unwrap(await window.gangs.updates());
    if (seq !== updatesSeq) return; // a newer refresh superseded this one
    $('#updatesMeta').textContent = r.offline
      ? 'Offline fallback — GitHub could not be reached.'
      : `Live from GitHub${r.packVersion ? ' · Pack version ' + r.packVersion : ''}`;
    $('#updatesList').innerHTML = r.items.map((i) =>
      `<div class="update"><strong>${i.date ? new Date(i.date).toLocaleDateString() : ''}</strong><br>${escapeHtml(i.message)}</div>`).join('');
    if (r.items[0]) $('#latestUpdate').textContent = r.items[0].message;
  } catch (e) { $('#updatesList').textContent = 'Error: ' + e.message; }
}
$('#refreshUpdates').onclick = loadUpdates;

// Kits — availability only, claimed in-game
const KIT_NAMES = ['Weekly Kit 1', 'Weekly Kit 2', 'Weekly Kit 3', 'Monthly Kit'];
let kitsSeq = 0;
function renderKits(kits, unknownLabel) {
  $('#kitsList').innerHTML = kits.map((k) =>
    `<div class="kit"><h3>${escapeHtml(k.name)}</h3><p class="${k.status}">${
      k.status === 'available' ? '● Available' :
      k.status === 'not-available' ? '● Not available' : `● ${unknownLabel}`}</p></div>`).join('');
}
async function loadKits() {
  const seq = ++kitsSeq;
  const refresh = $('#refreshKits');
  refresh.disabled = true;
  $('#kitsMessage').textContent = 'Checking your kits…';
  renderKits(KIT_NAMES.map((name) => ({ name, status: 'unknown' })), 'Checking…');
  try {
    const r = unwrap(await window.gangs.kits());
    if (seq !== kitsSeq) return;
    $('#kitsMessage').textContent = r.message;
    const unknownLabel = r.state === 'logged-out' ? 'Log in to check' :
      r.state === 'unknown-player' ? 'Connect in-game once' :
      r.state === 'error' ? 'Could not check' : 'Connect in-game to check';
    renderKits(r.kits, unknownLabel);
  } catch {
    if (seq !== kitsSeq) return;
    $('#kitsMessage').textContent =
      'Could not check kit availability right now — hit Refresh to try again. Kits are claimed in-game on tgma.dedimc.io.';
    renderKits(KIT_NAMES.map((name) => ({ name, status: 'unknown' })), 'Could not check');
  } finally {
    if (seq === kitsSeq) refresh.disabled = false;
  }
}
$('#refreshKits').onclick = loadKits;

// Mods
async function loadMods() {
  try {
    const r = unwrap(await window.gangs.mods());
    $('#modsMessage').textContent = r.message;
    $('#modsList').innerHTML = r.mods.map((m) => `<li>${escapeHtml(m)}</li>`).join('');
  } catch (e) { $('#modsMessage').textContent = 'Error: ' + e.message; }
}
$('#refreshMods').onclick = loadMods;

// Settings
$('#ram').oninput = (e) => $('#ramVal').textContent = e.target.value;
$('#saveSettings').onclick = (e) => busy(e.target, async () => {
  const saved = unwrap(await window.gangs.setSettings({
    ramGb: parseInt($('#ram').value, 10),
    javaPath: $('#javaPath').value.trim(),
    kitsApiUrl: $('#kitsApiUrl').value.trim(),
  }));
  $('#ram').value = saved.ramGb; $('#ramVal').textContent = saved.ramGb;
  $('#kitsApiUrl').value = saved.kitsApiUrl || '';
  $('#settingsStatus').textContent = 'Saved.';
  checkJava(); loadKits();
});
// Folder buttons: one Explorer window per click, debounced so spam
// doesn't open twenty windows.
let lastFolderOpen = 0;
async function openFolderGuarded(fn) {
  const now = Date.now();
  if (now - lastFolderOpen < 1500) return;
  lastFolderOpen = now;
  try { unwrap(await fn()); }
  catch (e) { $('#settingsStatus').textContent = 'Error: ' + e.message; await gangAlert('Something went sideways', e.message); }
}
$('#openInstance').onclick = () => openFolderGuarded(() => window.gangs.openInstance());
$('#openShaders').onclick = () => openFolderGuarded(() => window.gangs.openFolder('shaderpacks'));
$('#openSchematics').onclick = () => openFolderGuarded(() => window.gangs.openFolder('schematics'));
$('#openResourcepacks').onclick = () => openFolderGuarded(() => window.gangs.openFolder('resourcepacks'));
$('#javaLink').onclick = () => window.gangs.openExternal('https://adoptium.net/temurin/releases/?version=17');

async function checkJava() {
  try {
    const j = unwrap(await window.gangs.checkJava());
    $('#javaStatus').textContent = j.message || (j.ok ? `Java OK: ${j.raw}` : 'Java 17 will be downloaded automatically on first launch.');
  } catch (e) {
    $('#javaStatus').textContent = 'Java check failed: ' + e.message;
  }
}
$('#downloadJava').onclick = (e) => busy(e.target, async () => {
  $('#javaDownloadStatus').textContent = 'Downloading portable Java 17 into the launcher folder…';
  try {
    const r = unwrap(await window.gangs.downloadJava());
    $('#javaDownloadStatus').textContent = r.message;
  } catch (err) {
    $('#javaDownloadStatus').textContent = `Java download failed: ${err.message}`;
  } finally { checkJava(); }
});

// Logs
async function loadLogs() {
  try {
    const r = unwrap(await window.gangs.logs());
    $('#logs').textContent = r.lines.join('\n') || 'No logs yet.';
  } catch (e) { $('#logs').textContent = 'Error: ' + e.message; }
}
$('#refreshLogs').onclick = loadLogs;

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) =>
  ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }

// ---------- Skin editor (authentic Minecraft 64x64 template) ----------
// Exact modern (1.8+) skin layout. Each part is a box: origin (x,y) in the
// 64x64 PNG, width w, height h, depth d. Faces, in template order:
//   top    (x+d,     y,     w, d)    bottom (x+d+w,   y,     w, d)
//   right  (x,       y+d,   d, h)    front  (x+d,     y+d,   w, h)
//   left   (x+d+w,   y+d,   d, h)    back   (x+d+w+d, y+d,   w, h)
// Arms are 4px wide (classic) or 3px wide (slim); depth is 4 either way.
// The skin itself lives on an offscreen 64x64 canvas and is only ever drawn
// 1:1 or scaled with smoothing off, so colours/pixels stay exact.
const skinDisplay = $('#skinCanvas'), dctx = skinDisplay.getContext('2d');
const skinData = document.createElement('canvas'); skinData.width = 64; skinData.height = 64;
const sctx = skinData.getContext('2d', { willReadFrequently: true });
dctx.imageSmoothingEnabled = false; sctx.imageSmoothingEnabled = false;
let tool = 'brush', painting = false;
let currentColour = { r: 0x7b, g: 0x3f, b: 0xe4, a: 255 };
const undoStack = [], redoStack = [];

function armWidth() { return $('#variant').value === 'slim' ? 3 : 4; }
function skinParts() {
  const aw = armWidth();
  return [
    { id: 'head',        label: 'Head',         x: 0,  y: 0,  w: 8,  h: 8,  d: 8, overlay: false },
    { id: 'hat',         label: 'Hat overlay',  x: 32, y: 0,  w: 8,  h: 8,  d: 8, overlay: true },
    { id: 'torso',       label: 'Torso',        x: 16, y: 16, w: 8,  h: 12, d: 4, overlay: false },
    { id: 'jacket',      label: 'Jacket',       x: 16, y: 32, w: 8,  h: 12, d: 4, overlay: true },
    { id: 'rightLeg',    label: 'Right leg',    x: 0,  y: 16, w: 4,  h: 12, d: 4, overlay: false },
    { id: 'rightPants',  label: 'Right pants',  x: 0,  y: 32, w: 4,  h: 12, d: 4, overlay: true },
    { id: 'rightArm',    label: 'Right arm',    x: 40, y: 16, w: aw, h: 12, d: 4, overlay: false },
    { id: 'rightSleeve', label: 'Right sleeve', x: 40, y: 32, w: aw, h: 12, d: 4, overlay: true },
    { id: 'leftLeg',     label: 'Left leg',     x: 16, y: 48, w: 4,  h: 12, d: 4, overlay: false },
    { id: 'leftPants',   label: 'Left pants',   x: 0,  y: 48, w: 4,  h: 12, d: 4, overlay: true },
    { id: 'leftArm',     label: 'Left arm',     x: 32, y: 48, w: aw, h: 12, d: 4, overlay: false },
    { id: 'leftSleeve',  label: 'Left sleeve',  x: 48, y: 48, w: aw, h: 12, d: 4, overlay: true },
  ];
}
function partFaces(p) {
  return {
    top:    { x: p.x + p.d,           y: p.y,       w: p.w, h: p.d },
    bottom: { x: p.x + p.d + p.w,     y: p.y,       w: p.w, h: p.d },
    right:  { x: p.x,                 y: p.y + p.d, w: p.d, h: p.h },
    front:  { x: p.x + p.d,           y: p.y + p.d, w: p.w, h: p.h },
    left:   { x: p.x + p.d + p.w,     y: p.y + p.d, w: p.d, h: p.h },
    back:   { x: p.x + p.d + p.w + p.d, y: p.y + p.d, w: p.w, h: p.h },
  };
}
function locatePixel(x, y) {
  for (const part of skinParts()) {
    const faces = partFaces(part);
    for (const [faceName, r] of Object.entries(faces)) {
      if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h)
        return { part, faceName, rect: r, rx: x - r.x, ry: y - r.y };
    }
  }
  return null;
}
const MIRROR_PART = { rightArm: 'leftArm', leftArm: 'rightArm', rightSleeve: 'leftSleeve',
  leftSleeve: 'rightSleeve', rightLeg: 'leftLeg', leftLeg: 'rightLeg',
  rightPants: 'leftPants', leftPants: 'rightPants' };
function mirrorPixel(x, y) {
  const loc = locatePixel(x, y); if (!loc) return null;
  const parts = skinParts();
  const targetId = MIRROR_PART[loc.part.id] || loc.part.id;
  const target = parts.find((p) => p.id === targetId);
  // Side faces swap when mirroring a centred part (head/torso); limb pairs
  // keep the same face name on the opposite limb. Flip within the face.
  let faceName = loc.faceName;
  if (targetId === loc.part.id) {
    if (faceName === 'right') faceName = 'left';
    else if (faceName === 'left') faceName = 'right';
  }
  const r = partFaces(target)[faceName];
  return [r.x + (r.w - 1 - loc.rx), r.y + loc.ry];
}

function getPixels() { return sctx.getImageData(0, 0, 64, 64); }
function setPixel(img, x, y, c) {
  const i = (y * 64 + x) * 4;
  img.data[i] = c.r; img.data[i + 1] = c.g; img.data[i + 2] = c.b; img.data[i + 3] = c.a;
}
function pushUndo() {
  undoStack.push(getPixels()); if (undoStack.length > 60) undoStack.shift();
  redoStack.length = 0;
}
$('#skinUndo').onclick = () => { if (!undoStack.length) return;
  skinEditorPristine = false;
  redoStack.push(getPixels()); sctx.putImageData(undoStack.pop(), 0, 0); refreshSkin(); };
$('#skinRedo').onclick = () => { if (!redoStack.length) return;
  skinEditorPristine = false;
  undoStack.push(getPixels()); sctx.putImageData(redoStack.pop(), 0, 0); refreshSkin(); };

function hexOf(c) {
  return '#' + [c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}
function syncColourUI() {
  $('#color').value = hexOf(currentColour);
  $('#colorHex').value = hexOf(currentColour);
  $('#colorAlpha').value = currentColour.a;
  $('#colorAlphaVal').textContent = currentColour.a;
  $('#colorReadout').textContent =
    `RGBA ${currentColour.r}, ${currentColour.g}, ${currentColour.b}, ${currentColour.a}`;
}
function setColour(r, g, b, a = currentColour.a) {
  currentColour = { r, g, b, a }; syncColourUI();
}
$('#color').oninput = (e) => {
  const h = e.target.value;
  setColour(parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16));
};
$('#colorHex').onchange = (e) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(e.target.value.trim());
  if (!m) { syncColourUI(); return; }
  const h = m[1];
  setColour(parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16));
};
$('#colorAlpha').oninput = (e) => setColour(currentColour.r, currentColour.g, currentColour.b,
  parseInt(e.target.value, 10));

// Authentic palette: Minecraft's 16 dye colours + exact Gang colours.
const PALETTE = [
  ['White dye', '#F9FFFE'], ['Light gray dye', '#9D9D97'], ['Gray dye', '#474F52'],
  ['Black dye', '#1D1D21'], ['Brown dye', '#835432'], ['Red dye', '#B02E26'],
  ['Orange dye', '#F9801D'], ['Yellow dye', '#FED83D'], ['Lime dye', '#80C71F'],
  ['Green dye', '#5E7C16'], ['Cyan dye', '#169C9C'], ['Light blue dye', '#3AB3DA'],
  ['Blue dye', '#3C44AA'], ['Purple dye', '#8932B8'], ['Magenta dye', '#C74EBD'],
  ['Pink dye', '#F38BAA'],
  ['Gang blue', '#3588DF'], ['Gang blue shade', '#1E54BF'], ['Gang blue dark', '#0B2B6C'],
  ['Gang hoodie', '#192821'], ['Gang hoodie dark', '#0B160F'], ['Gang red', '#B71110'],
  ['Gang trim', '#FFFFFF'], ['Gang trim shade', '#D2E8F2'],
  ['Gang jeans', '#0A375D'], ['Gang jeans dark', '#031038'],
];
$('#skinPalette').innerHTML = PALETTE.map(([name, hex]) =>
  `<button class="swatch" data-hex="${hex}" title="${name} ${hex}" style="background:${hex}"></button>`).join('');
$$('#skinPalette .swatch').forEach((b) => b.onclick = () => {
  const h = b.dataset.hex;
  setColour(parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 255);
});

$$('.tool').forEach((b) => b.onclick = () => {
  tool = b.dataset.tool;
  $$('.tool').forEach((x) => x.classList.toggle('active', x === b));
});

function blankSkin() {
  skinEditorPristine = false;
  pushUndo();
  sctx.clearRect(0, 0, 64, 64);
  // Valid blank mannequin: opaque base layer, transparent overlays.
  // Face shading (top lightest, bottom darkest) makes the template readable.
  const base = { head: [217, 160, 102], torso: [60, 68, 170], rightArm: [217, 160, 102],
    leftArm: [217, 160, 102], rightLeg: [62, 78, 140], leftLeg: [62, 78, 140] };
  const shade = { top: 1.15, front: 1, right: 0.82, left: 0.82, back: 0.68, bottom: 0.5 };
  const img = getPixels();
  for (const part of skinParts()) {
    if (part.overlay) continue;
    for (const [faceName, r] of Object.entries(partFaces(part))) {
      const [br, bg, bb] = base[part.id], f = shade[faceName];
      const c = { r: Math.min(255, Math.round(br * f)), g: Math.min(255, Math.round(bg * f)),
                  b: Math.min(255, Math.round(bb * f)), a: 255 };
      for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) setPixel(img, x, y, c);
    }
  }
  sctx.putImageData(img, 0, 0);
  $('#skinStatus').textContent = 'Blank template loaded — guides label every part and face.';
  refreshSkin();
}
function loadSkinImage(img, label, { auto = false } = {}) {
  skinEditorPristine = auto;
  pushUndo();
  sctx.clearRect(0, 0, 64, 64);
  sctx.imageSmoothingEnabled = false;
  sctx.drawImage(img, 0, 0); // 1:1, exact pixels
  $('#skinStatus').textContent = label;
  refreshSkin();
}
function onSkinTabOpened() {
  skinEditorVisited = true;
  loadSkinLibrary();
  if (!currentAccount && skinEditorPristine)
    $('#skinStatus').textContent = 'Log in to load your current skin.';
  maybeAutoLoadAccountSkin();
}
async function loadAccountSkinIntoEditor({ manual = false } = {}) {
  if (!currentAccount) {
    $('#skinStatus').textContent = 'Log in to load your current skin.';
    if (manual) await gangAlert('Log in first', 'Log in with Microsoft first — the editor loads your own current Minecraft skin.');
    return false;
  }
  if (manual && !skinEditorPristine &&
      !(await gangConfirm({ title: 'Load your current skin?', confirmLabel: 'Load skin',
        body: 'Load your current Minecraft skin into the editor? This replaces what is in the editor now (Undo can bring it back).' })))
    return false;
  const account = currentAccount;
  const uuid = String(account.uuid || '').replace(/-/g, '').toLowerCase();
  const seq = ++skinLoadSeq;
  $('#skinStatus').textContent = `Loading ${account.name}'s current skin…`;
  try {
    const r = unwrap(await window.gangs.fetchAccountSkin());
    if (seq !== skinLoadSeq || !currentAccount || currentAccount.uuid !== account.uuid) return false;
    if (!manual && !skinEditorPristine) return false; // painted while fetching — don't clobber
    if (r.model === 'slim' || r.model === 'classic') $('#variant').value = r.model;
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve; img.onerror = reject; img.src = r.dataUrl;
    });
    if (seq !== skinLoadSeq || !currentAccount || currentAccount.uuid !== account.uuid) return false;
    if (!manual && !skinEditorPristine) return false;
    if (img.naturalWidth === 64 && img.naturalHeight === 32) {
      skinEditorPristine = !manual;
      pushUndo();
      sctx.putImageData(convertLegacySkin(img), 0, 0);
      $('#skinStatus').textContent =
        `Loaded ${account.name}'s current skin (legacy 64×32, converted to the modern 64×64 layout).`;
      refreshSkin();
    } else {
      loadSkinImage(img,
        `Loaded ${account.name}'s current skin — exact 64×64 pixels, unmodified.`,
        { auto: !manual });
    }
    skinAutoLoadedForUuid = uuid;
    return true;
  } catch (e) {
    if (seq === skinLoadSeq)
      $('#skinStatus').textContent =
        `Could not load ${account.name}'s current skin (${e.message}). You can still paint, import a PNG, or use a saved skin below.`;
    return false;
  }
}
function maybeAutoLoadAccountSkin() {
  // Auto-load the logged-in player's own skin once per account, only
  // when the editor is open and untouched — never over unsaved edits.
  if (!skinEditorVisited || !currentAccount || !skinEditorPristine) return;
  const uuid = String(currentAccount.uuid || '').replace(/-/g, '').toLowerCase();
  if (!uuid || skinAutoLoadedForUuid === uuid) return;
  loadAccountSkinIntoEditor();
}
$('#presetBlank').onclick = blankSkin;
$('#loadMySkin').onclick = () => loadAccountSkinIntoEditor({ manual: true });

function skinPos(e) {
  const r = skinDisplay.getBoundingClientRect();
  return [Math.floor((e.clientX - r.left) / r.width * 64),
          Math.floor((e.clientY - r.top) / r.height * 64)];
}
function paintAt(x, y) {
  if (x < 0 || x > 63 || y < 0 || y > 63) return;
  const img = getPixels(), i = (y * 64 + x) * 4;
  if (tool === 'pick') {
    setColour(img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]);
    $('#skinHover').textContent = `Picked ${hexOf(currentColour)} (alpha ${currentColour.a}) at ${x}, ${y}.`;
    return;
  }
  if (!locatePixel(x, y)) {
    $('#skinHover').textContent = `${x}, ${y} is unused template space — Minecraft ignores it, so it is not painted.`;
    return;
  }
  skinEditorPristine = false;
  const colour = tool === 'erase' ? { r: 0, g: 0, b: 0, a: 0 } : currentColour;
  if (tool === 'fill') { floodFill(img, x, y, colour); }
  else {
    setPixel(img, x, y, colour);
    if ($('#mirror').checked) { const m = mirrorPixel(x, y); if (m) setPixel(img, m[0], m[1], colour); }
  }
  sctx.putImageData(img, 0, 0);
  refreshSkin();
}
function floodFill(img, x, y, fill) {
  // Fill stays inside the clicked face of the clicked part, like a real
  // skin editor — it never bleeds across template regions.
  const loc = locatePixel(x, y); if (!loc) return;
  const r = loc.rect, d = img.data;
  const ti = (y * 64 + x) * 4;
  const target = [d[ti], d[ti + 1], d[ti + 2], d[ti + 3]];
  if (target[0] === fill.r && target[1] === fill.g && target[2] === fill.b && target[3] === fill.a) return;
  const stack = [[x, y]];
  while (stack.length) {
    const [px, py] = stack.pop();
    if (px < r.x || px >= r.x + r.w || py < r.y || py >= r.y + r.h) continue;
    const i = (py * 64 + px) * 4;
    if (d[i] !== target[0] || d[i + 1] !== target[1] || d[i + 2] !== target[2] || d[i + 3] !== target[3]) continue;
    setPixel(img, px, py, fill);
    stack.push([px + 1, py], [px - 1, py], [px, py + 1], [px, py - 1]);
  }
  if ($('#mirror').checked) {
    const m = mirrorPixel(x, y);
    if (m && !(m[0] === x && m[1] === y)) floodFill(img, m[0], m[1], fill);
  }
}
skinDisplay.addEventListener('pointerdown', (e) => {
  const [x, y] = skinPos(e);
  if (tool !== 'pick') pushUndo();
  painting = true; paintAt(x, y);
});
skinDisplay.addEventListener('pointermove', (e) => {
  const [x, y] = skinPos(e);
  if (x >= 0 && x < 64 && y >= 0 && y < 64) {
    const loc = locatePixel(x, y);
    $('#skinHover').textContent = loc
      ? `${loc.part.label} — ${loc.faceName} face, pixel ${loc.rx + 1}, ${loc.ry + 1} (template ${x}, ${y})`
      : `Unused template space (template ${x}, ${y})`;
  }
  if (painting && tool !== 'fill' && tool !== 'pick') paintAt(x, y);
});
window.addEventListener('pointerup', () => painting = false);
$('#showGuides').onchange = refreshSkin;
$('#showOverlay').onchange = drawPreview;
$('#variant').onchange = refreshSkin;

function drawEditor() {
  const S = 8; // 64 template pixels x 8 = 512 display pixels
  dctx.clearRect(0, 0, 512, 512);
  dctx.imageSmoothingEnabled = false;
  dctx.drawImage(skinData, 0, 0, 512, 512);
  if (!$('#showGuides').checked) return;
  dctx.lineWidth = 1;
  for (const part of skinParts()) {
    for (const r of Object.values(partFaces(part))) {
      dctx.strokeStyle = part.overlay ? 'rgba(255,210,125,.85)' : 'rgba(255,255,255,.55)';
      dctx.strokeRect(r.x * S + .5, r.y * S + .5, r.w * S - 1, r.h * S - 1);
    }
    const f = partFaces(part).front;
    dctx.font = 'bold 9px sans-serif';
    dctx.fillStyle = 'rgba(0,0,0,.65)';
    const label = part.label.replace(' overlay', '').replace('Right ', 'R ').replace('Left ', 'L ');
    dctx.fillRect(f.x * S, f.y * S, dctx.measureText(label).width + 4, 11);
    dctx.fillStyle = '#fff';
    dctx.fillText(label, f.x * S + 2, f.y * S + 9);
  }
}
function drawPreview() {
  const c = $('#previewCanvas'), ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, c.width, c.height);
  const aw = armWidth(), scale = 7;
  const parts = Object.fromEntries(skinParts().map((p) => [p.id, p]));
  const face = (id, faceName, dx, dy, expand = 0) => {
    const r = partFaces(parts[id])[faceName];
    ctx.drawImage(skinData, r.x, r.y, r.w, r.h,
      dx - expand * scale, dy - expand * scale,
      (r.w + expand * 2) * scale, (r.h + expand * 2) * scale);
  };
  const figure = (ox, side) => {
    const front = side === 'front';
    const headX = ox + aw * scale, torsoY = 8 * scale, legY = 20 * scale;
    const viewerLeftArm = front ? 'rightArm' : 'leftArm';
    const viewerRightArm = front ? 'leftArm' : 'rightArm';
    const viewerLeftLeg = front ? 'rightLeg' : 'leftLeg';
    const viewerRightLeg = front ? 'leftLeg' : 'rightLeg';
    face('head', side, headX, 0);
    face('torso', side, headX, torsoY);
    face(viewerLeftArm, side, ox, torsoY);
    face(viewerRightArm, side, ox + (aw + 8) * scale, torsoY);
    face(viewerLeftLeg, side, headX, legY);
    face(viewerRightLeg, side, headX + 4 * scale, legY);
    if ($('#showOverlay').checked) {
      const e = 0.5; // overlay boxes sit half a pixel proud, as in game
      face('hat', side, headX, 0, e);
      face('jacket', side, headX, torsoY, e);
      face(viewerLeftArm.replace('Arm', 'Sleeve'), side, ox, torsoY, e);
      face(viewerRightArm.replace('Arm', 'Sleeve'), side, ox + (aw + 8) * scale, torsoY, e);
      face(viewerLeftLeg.replace('Leg', 'Pants'), side, headX, legY, e);
      face(viewerRightLeg.replace('Leg', 'Pants'), side, headX + 4 * scale, legY, e);
    }
  };
  figure(8, 'front');
  figure(140, 'back');
  ctx.fillStyle = '#c9bce8'; ctx.font = '13px sans-serif';
  ctx.fillText('Front', 52, 248); ctx.fillText('Back', 184, 248);
}
function refreshSkin() { drawEditor(); drawPreview(); }

function convertLegacySkin(img) {
  // Legacy 64x32 -> modern 64x64: top half copies 1:1; left limbs are the
  // mirrored right limbs (Mojang's own conversion); overlays start empty.
  const tmp = document.createElement('canvas'); tmp.width = 64; tmp.height = 64;
  const tctx = tmp.getContext('2d', { willReadFrequently: true });
  tctx.imageSmoothingEnabled = false;
  tctx.drawImage(img, 0, 0);
  const src = tctx.getImageData(0, 0, 64, 64);
  const out = tctx.createImageData(64, 64);
  out.data.set(src.data.subarray(0, 64 * 32 * 4));
  const savedVariant = $('#variant').value; $('#variant').value = 'classic';
  const parts = Object.fromEntries(skinParts().map((p) => [p.id, p]));
  const mirrorLimb = (fromId, toId) => {
    const from = partFaces(parts[fromId]), to = partFaces(parts[toId]);
    const faceMap = { top: 'top', bottom: 'bottom', right: 'left', left: 'right', front: 'front', back: 'back' };
    for (const [faceName, r] of Object.entries(from)) {
      const t = to[faceMap[faceName]];
      for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
        const si = ((r.y + y) * 64 + (r.x + (r.w - 1 - x))) * 4;
        const di = ((t.y + y) * 64 + (t.x + x)) * 4;
        out.data.set(src.data.subarray(si, si + 4), di);
      }
    }
  };
  mirrorLimb('rightLeg', 'leftLeg');
  mirrorLimb('rightArm', 'leftArm');
  $('#variant').value = savedVariant;
  return out;
}
$('#importSkin').onchange = (e) => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  if (file.size > 5 * 1048576) {
    $('#skinStatus').textContent = `Rejected ${file.name}: file is too large to be a skin (over 5 MB). Skins are tiny 64×64 PNGs.`;
    return;
  }
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(img.src);
    if (img.naturalWidth === 64 && img.naturalHeight === 64) {
      loadSkinImage(img, `Imported ${file.name} — exact 64×64 pixels preserved.`);
    } else if (img.naturalWidth === 64 && img.naturalHeight === 32) {
      skinEditorPristine = false;
      pushUndo();
      sctx.putImageData(convertLegacySkin(img), 0, 0);
      $('#skinStatus').textContent = `Imported legacy 64×32 skin ${file.name}, converted to the modern 64×64 layout.`;
      refreshSkin();
    } else {
      $('#skinStatus').textContent =
        `Rejected ${file.name}: it is ${img.naturalWidth}×${img.naturalHeight}. ` +
        'Minecraft skins must be 64×64 (or legacy 64×32) — the file was not rescaled.';
    }
  };
  img.onerror = () => { $('#skinStatus').textContent = 'That file could not be read as an image.'; };
  img.src = URL.createObjectURL(file);
};
$('#exportSkin').onclick = () => {
  const a = document.createElement('a');
  a.download = 'gangs-skin.png'; a.href = skinData.toDataURL('image/png'); a.click();
  $('#skinStatus').textContent = 'Exported exact 64×64 PNG.';
};
// ---------- Skin Swapper library ----------
let savedSkins = [];
let skinActionBusy = false; // one save/import/apply/delete at a time
let skinLibraryLoaded = false;
function skinLibraryStatus(text) { $('#skinLibraryStatus').textContent = text || ''; }
function drawSkinThumbnail(canvas, img, variant) {
  const ctx = canvas.getContext('2d');
  const aw = variant === 'slim' ? 3 : 4;
  const scale = 4;
  canvas.width = (aw * 2 + 8) * scale;
  canvas.height = 32 * scale;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const savedVariant = $('#variant').value;
  $('#variant').value = variant === 'slim' ? 'slim' : 'classic';
  const parts = Object.fromEntries(skinParts().map((p) => [p.id, p]));
  $('#variant').value = savedVariant;
  const face = (id, dx, dy, expand = 0) => {
    const r = partFaces(parts[id]).front;
    ctx.drawImage(img, r.x, r.y, r.w, r.h,
      dx - expand * scale, dy - expand * scale,
      (r.w + expand * 2) * scale, (r.h + expand * 2) * scale);
  };
  const headX = aw * scale, torsoY = 8 * scale, legY = 20 * scale;
  face('head', headX, 0);
  face('torso', headX, torsoY);
  face('rightArm', 0, torsoY);
  face('leftArm', (aw + 8) * scale, torsoY);
  face('rightLeg', headX, legY);
  face('leftLeg', headX + 4 * scale, legY);
  const e = 0.5; // overlay boxes sit half a pixel proud, as in game
  face('hat', headX, 0, e);
  face('jacket', headX, torsoY, e);
  face('rightSleeve', 0, torsoY, e);
  face('leftSleeve', (aw + 8) * scale, torsoY, e);
  face('rightPants', headX, legY, e);
  face('leftPants', headX + 4 * scale, legY, e);
}
function renderSkinLibrary() {
  const wrap = $('#skinLibrary');
  wrap.innerHTML = '';
  if (!savedSkins.length) {
    wrap.innerHTML = '<p class="skinEmpty">No saved skins yet. Paint or import a skin, name it above, ' +
      'and hit <strong>Save current skin</strong> — or import PNG skins you already have. ' +
      'Then hot-swap any of them onto your Minecraft account with one click.</p>';
    return;
  }
  for (const skin of savedSkins) {
    const card = document.createElement('div');
    card.className = 'skinCard';
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', `Preview of saved skin ${skin.name}`);
    const title = document.createElement('h4');
    title.textContent = skin.name;
    const meta = document.createElement('p');
    meta.className = 'skinMeta';
    meta.textContent = skin.variant === 'slim' ? 'Slim (3px arms)' : 'Classic (4px arms)';
    const actions = document.createElement('div');
    actions.className = 'skinActions';
    for (const [action, label, tooltip] of [
      ['load', 'Load in editor', 'Load this saved skin into the editor to view or change it. This does not change your Minecraft account skin.'],
      ['apply', 'Apply to Minecraft', 'Hot-swap: replaces the skin on your Minecraft account with this saved skin right away. Everyone in-game will see it; it may take a moment or a relog to show.'],
      ['export', 'Export', 'Download this saved skin as a 64×64 PNG file.'],
      ['delete', 'Delete', 'Delete this saved skin from this PC. This does not change your Minecraft account skin.'],
    ]) {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.dataset.action = action;
      btn.dataset.id = skin.id;
      btn.dataset.tooltip = tooltip;
      btn.setAttribute('aria-label', `${label}: ${skin.name}. ${tooltip}`);
      if (action === 'apply') btn.className = 'join';
      actions.appendChild(btn);
    }
    card.append(canvas, title, meta, actions);
    wrap.appendChild(card);
    const img = new Image();
    img.onload = () => drawSkinThumbnail(canvas, img, skin.variant);
    img.src = skin.dataUrl;
  }
}
async function loadSkinLibrary() {
  try {
    const r = unwrap(await window.gangs.listSavedSkins());
    savedSkins = r.skins || [];
    skinLibraryLoaded = true;
    renderSkinLibrary();
  } catch (e) {
    skinLibraryStatus('Could not load saved skins: ' + e.message);
  }
}
function loadSavedSkinIntoEditor(skin, { auto = false } = {}) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      $('#variant').value = skin.variant === 'slim' ? 'slim' : 'classic';
      loadSkinImage(img, `Loaded saved skin "${skin.name}" into the editor. ` +
        'Your Minecraft account skin has not changed — use Apply to Minecraft to hot-swap it.',
        { auto });
      resolve(true);
    };
    img.onerror = () => { skinLibraryStatus(`Saved skin "${skin.name}" could not be read.`); resolve(false); };
    img.src = skin.dataUrl;
  });
}
$('#saveSkinToLibrary').onclick = async (e) => {
  if (skinActionBusy) { skinLibraryStatus('Wait — a skin action is already in progress.'); return; }
  skinActionBusy = true;
  const btn = e.target;
  btn.disabled = true;
  try {
    const name = $('#saveSkinName').value.trim() || 'Untitled skin';
    const base64 = skinData.toDataURL('image/png').split(',')[1];
    const r = unwrap(await window.gangs.saveSavedSkin(name, base64, $('#variant').value));
    $('#saveSkinName').value = '';
    await loadSkinLibrary();
    skinLibraryStatus(`Saved "${r.skin.name}" to your Skin Swapper. It is only on this PC until you Apply it.`);
  } catch (err) {
    skinLibraryStatus('Could not save skin: ' + err.message);
    await gangAlert('Could not save skin', err.message);
  } finally { btn.disabled = false; skinActionBusy = false; }
};
$('#saveSkinName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#saveSkinToLibrary').click();
});
$('#importSkinsToLibrary').onchange = async (e) => {
  const files = [...e.target.files].slice(0, 100);
  e.target.value = '';
  if (!files.length) return;
  if (skinActionBusy) { skinLibraryStatus('Wait — a skin action is already in progress.'); return; }
  skinActionBusy = true;
  try { await importSkinsToLibrary(files); }
  finally { skinActionBusy = false; }
};
async function importSkinsToLibrary(files) {
  let saved = 0;
  const problems = [];
  for (const file of files) {
    try {
      if (file.size > 5 * 1048576) throw new Error('file is too large to be a skin (over 5 MB)');
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('could not be read as an image'));
        image.src = URL.createObjectURL(file);
      });
      let dataUrl;
      if (img.naturalWidth === 64 && img.naturalHeight === 64) {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64;
        const cctx = c.getContext('2d'); cctx.imageSmoothingEnabled = false;
        cctx.drawImage(img, 0, 0);
        dataUrl = c.toDataURL('image/png');
      } else if (img.naturalWidth === 64 && img.naturalHeight === 32) {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64;
        c.getContext('2d').putImageData(convertLegacySkin(img), 0, 0);
        dataUrl = c.toDataURL('image/png');
      } else {
        throw new Error(`is ${img.naturalWidth}×${img.naturalHeight}, skins must be 64×64 (or legacy 64×32)`);
      }
      URL.revokeObjectURL(img.src);
      const name = file.name.replace(/\.png$/i, '').trim() || 'Imported skin';
      unwrap(await window.gangs.saveSavedSkin(name, dataUrl.split(',')[1], $('#variant').value));
      saved++;
    } catch (err) {
      problems.push(`${file.name}: ${err.message}`);
    }
  }
  await loadSkinLibrary();
  skinLibraryStatus(
    (saved ? `Imported ${saved} skin${saved === 1 ? '' : 's'} into your Skin Swapper. ` : '') +
    (problems.length ? 'Skipped — ' + problems.join('; ') : ''));
};
$('#skinLibrary').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const skin = savedSkins.find((s) => s.id === btn.dataset.id);
  if (!skin) { loadSkinLibrary(); return; }
  const action = btn.dataset.action;
  if (action === 'load') {
    if (!skinEditorPristine &&
        !(await gangConfirm({ title: 'Load saved skin?', confirmLabel: 'Load skin',
          body: `Load saved skin "${skin.name}" into the editor? This replaces what is in the editor now (Undo can bring it back).` })))
      return;
    await loadSavedSkinIntoEditor(skin);
    return;
  }
  if (action === 'export') {
    const a = document.createElement('a');
    const fileBase = skin.name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase();
    a.download = (fileBase || 'gangs-skin') + '.png';
    a.href = skin.dataUrl; a.click();
    skinLibraryStatus(`Exported "${skin.name}" as a 64×64 PNG.`);
    return;
  }
  if (action === 'delete') {
    if (skinActionBusy) { skinLibraryStatus('Wait — a skin action is already in progress.'); return; }
    if (!(await gangConfirm({ title: 'Delete saved skin?', confirmLabel: 'Delete skin', cancelLabel: 'Keep it', destructive: true,
        body: `Delete saved skin "${skin.name}" from this PC? This does not change your Minecraft account skin.` }))) return;
    skinActionBusy = true;
    try {
      unwrap(await window.gangs.deleteSavedSkin(skin.id));
      await loadSkinLibrary();
      skinLibraryStatus(`Deleted "${skin.name}".`);
    } catch (err) { skinLibraryStatus('Could not delete skin: ' + err.message); await gangAlert('Could not delete skin', err.message); }
    finally { skinActionBusy = false; }
    return;
  }
  if (action === 'apply') {
    if (!currentAccount) {
      skinLibraryStatus('Log in with Microsoft first — Apply replaces the skin on your Minecraft account.');
      await gangAlert('Log in first', 'Log in with Microsoft first — Apply replaces the skin on your Minecraft account.');
      return;
    }
    if (!(await gangConfirm({ title: `Apply "${skin.name}"?`, confirmLabel: 'Apply skin',
        body: 'Apply this skin to your Minecraft account?\n\n' +
        'This hot-swaps your skin right away via the official Minecraft Services API. ' +
        'Everyone in-game will see this skin; it may take a moment or a relog to show.\n\n' +
        'Your current skin is not saved automatically — if you want to swap back, save it in the Skin Swapper first.' })))
      return;
    if (skinActionBusy) { skinLibraryStatus('Wait — a skin action is already in progress.'); return; }
    skinActionBusy = true;
    btn.disabled = true;
    try {
      skinLibraryStatus(`Applying "${skin.name}" to your Minecraft account…`);
      unwrap(await window.gangs.applySavedSkin(skin.id));
      skinLibraryStatus(`"${skin.name}" is now your Minecraft skin. It may take a moment or a relog to show in-game.`);
      // Refresh the sidebar face from the new account skin.
      accountFaceCache.delete(String(currentAccount.uuid || '').replace(/-/g, '').toLowerCase());
      loadAccountFace(currentAccount);
      if (skinEditorPristine) {
        // Editor was showing the old account skin untouched — keep it in sync.
        await loadSavedSkinIntoEditor(skin, { auto: true });
        skinAutoLoadedForUuid = String(currentAccount.uuid || '').replace(/-/g, '').toLowerCase();
      } else {
        skinAutoLoadedForUuid = null; // editor has unsaved edits; don't overwrite them
      }
    } catch (err) {
      skinLibraryStatus('Could not apply skin: ' + err.message);
      await gangAlert('Could not apply skin', err.message);
    } finally { btn.disabled = false; skinActionBusy = false; }
  }
});

function transparentBasePixels() {
  const img = getPixels(); let count = 0;
  for (const part of skinParts()) {
    if (part.overlay) continue;
    for (const r of Object.values(partFaces(part)))
      for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++)
        if (img.data[(y * 64 + x) * 4 + 3] < 255) count++;
  }
  return count;
}
$('#uploadSkin').onclick = (e) => busy(e.target, async () => {
  if (!currentAccount) {
    $('#skinStatus').textContent = 'Log in to upload a skin — uploading replaces the skin on your Minecraft account.';
    throw new Error('Log in with Microsoft first — uploading replaces the skin on your Minecraft account.');
  }
  const holes = transparentBasePixels();
  const holeWarning = holes
    ? `\n\nWarning: ${holes} base-layer pixels are transparent. Minecraft does not render ` +
      'base-layer transparency (it shows as black).'
    : '';
  if (!(await gangConfirm({ title: 'Upload this skin to Minecraft?', confirmLabel: 'Upload skin',
      body: 'Upload this skin to Minecraft and replace your current skin?\n\n' +
      'This replaces the skin on your Minecraft account via the official Minecraft Services API. ' +
      'Everyone in-game will see this new skin; it may take a moment or a relog to show.\n\n' +
      'Your old skin is not saved automatically — save it in the Skin Swapper below first ' +
      'if you want to swap back.' + holeWarning })))
    return;
  if (skinActionBusy) throw new Error('A skin action is already in progress — wait for it to finish.');
  skinActionBusy = true;
  try {
  $('#skinStatus').textContent = 'Uploading skin to your Minecraft account…';
  const base64 = skinData.toDataURL('image/png').split(',')[1];
  unwrap(await window.gangs.uploadSkin(base64, $('#variant').value));
  $('#skinStatus').textContent =
    'Done — this is now your Minecraft skin. It may take a moment or a relog to show in-game.';
  skinAutoLoadedForUuid = String(currentAccount.uuid || '').replace(/-/g, '').toLowerCase();
  skinEditorPristine = true;
  accountFaceCache.delete(skinAutoLoadedForUuid);
  loadAccountFace(currentAccount);
  } finally { skinActionBusy = false; }
});
syncColourUI();

// Init
(async () => {
  config = unwrap(await window.gangs.config());
  $('#packName').textContent = config.packName;
  $('#packMeta').textContent = `Fabric ${config.minecraftVersion} · Loader ${config.fabricLoaderVersion} · Server ${config.serverAddress}`;
  $('#instanceDir').textContent = config.instanceDir;
  const versionLabel = config.launcherVersion ? `Gangs Launcher v${config.launcherVersion}` : 'Gangs Launcher';
  $('#launcherVersion').textContent = versionLabel;
  $('#settingsLauncherVersion').textContent = config.launcherVersion ? `v${config.launcherVersion}` : '';
  $('#helpLauncherVersion').textContent = config.launcherVersion ? `v${config.launcherVersion}` : '';
  if (config.updateState) renderUpdateState(config.updateState);
  try { renderUpdateState(unwrap(await window.gangs.updateStatus())); } catch {}
  if (config.maxRamGb) $('#ram').max = config.maxRamGb;
  const s = unwrap(await window.gangs.getSettings());
  $('#ram').value = s.ramGb; $('#ramVal').textContent = s.ramGb;
  $('#javaPath').value = s.javaPath || ''; $('#kitsApiUrl').value = s.kitsApiUrl || '';
  setActionButtons(true);
  let restored;
  try { restored = unwrap(await window.gangs.restoreLogin()); }
  catch { restored = { account: null }; }
  finally { setActionButtons(false); }
  showAccount(restored.account, restored.warning);
  blankSkin();
  skinEditorPristine = true; // untouched blank — safe for account auto-load
  undoStack.length = 0; redoStack.length = 0;
  $('#skinStatus').textContent = restored.account
    ? `Open the Skin Editor and ${restored.account.name}'s current skin will load automatically.`
    : 'Log in to load your current skin.';
  checkJava(); loadUpdates(); loadKits(); loadMods();
})();
