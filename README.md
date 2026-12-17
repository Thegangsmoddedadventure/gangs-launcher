# Gangs Launcher v0.1

Custom Windows-first Electron launcher for **The Gangs Modded Adventure**
(Fabric 1.20.1, Fabric Loader 0.19.5, server `tgma.dedimc.io`).
Design follows Joe's approved mockup: purple-and-stone, sidebar
Home / Updates / Skin Editor / Kits / Mods / Settings / Help, wallpaper hero,
big PLAY / Direct Connection buttons (hover either for a tooltip explaining the difference). No boss section. Kits show availability only —
kits are claimed in-game; there is no key redemption in the launcher.

Artwork: `assets/gangs-logo.webp` (Joe's TGMA Discord logo, 64×64 source —
a higher-res original would look sharper) and `assets/wallpaper.png`
(Joe's wallpaper, 1365×768), both downloaded 2026-12-15 and bundled so
expiring Discord links don't break the app.

## What is wired up

- **Microsoft login** via the official OAuth popup (msmc library), using
  Joe's own Azure client ID from `config.json` (`microsoftClientId`) when
  set — see "Microsoft client ID" below. Empty means msmc default login
  for local testing only, with a warning logged/shown.
  The launcher never sees, collects, or stores your password.
  The refresh token is stored with Electron `safeStorage` (OS keychain /
  DPAPI on Windows) when available; otherwise it falls back to a local
  file and the UI warns you. Account name and the player's Minecraft
  face (head front + hat overlay cropped from their live profile skin,
  fetched via Mojang's session server in the main process) are shown
  next to the Log out button after login, and a saved login is restored
  on startup. The face hides gracefully offline.
- **Install / Update**: downloads the pack installer zip from
  `moelotusdead6-spec.github.io`, reports its SHA-256, extracts it
  (with a zip-slip guard) into a per-user instance folder, then runs the
  bundled Packwiz bootstrap against `pack.toml` to download/update mods —
  the same update mechanism the Prism instance uses. It also installs the
  Fabric Loader profile JSON from Fabric's official meta API.
  Java is resolved automatically and must be exactly 17 (newer Java
  crashes 1.20.1 mods): Settings javaPath if set, else system Java 17,
  else a portable Temurin JRE 17 (~42 MB, SHA-256 verified against
  Adoptium's assets API) downloaded once into the launcher's own
  `runtime/jre-17` folder — no system install, other Java versions
  untouched. Settings has a "Download Java 17 runtime now" button to
  pre-download/test it. The game launches via `javaw.exe` when available
  so no console window appears.
- **PLAY / Direct Connection**: PLAY launches Minecraft 1.20.1 with the Fabric profile via
  minecraft-launcher-core, using your Microsoft token, to the main menu.
  Direct Connection adds
  `--quickPlayMultiplayer tgma.dedimc.io`; if quick-play doesn't take on
  a given build, paste the address in Multiplayer (the UI says so).
  Game/launcher logs are captured to `launcher.log` in the app data
  folder and shown under Help / Logs.
- **Updates tab**: fetches recent commits and the current `pack.toml`
  version from GitHub at runtime. If GitHub is unreachable it shows a
  clearly labelled offline fallback (it does not present an old version
  as current).
- **Skin Editor**: authentic Minecraft skin editing on the exact modern
  64×64 template — head/hat, torso/jacket, right+left arms/sleeves and
  right+left legs/pants, every face (top/bottom/right/front/left/back)
  in its real template region, with labelled guides and a hover readout
  naming the part and face under the cursor. Classic (4px arms) and
  slim (3px arms) models. Pixel-perfect painting with no smoothing or
  rescaling: brush / face-bounded fill / erase / eyedropper (exact RGBA,
  including opacity), hex + RGBA readout, Minecraft's 16 dye colours,
  mirror painting across limbs, undo/redo, and painting blocked in
  unused template space Minecraft ignores. Opening the editor while
  logged in **auto-loads the player's own current skin** live from their
  Minecraft profile (Mojang session server, UUID tracked by the main
  process at login — the renderer supplies no UUID or URL), once per
  account and only while the editor is untouched, so unsaved edits are
  never overwritten; **Load my current skin** reloads it on demand.
  Logged out, the editor shows the blank template (opaque-base
  mannequin, transparent overlays) and says to log in. There is no
  preset/bundled skin.
  Import preserves an exact 64×64 PNG unchanged, converts a legacy
  64×32 skin to the modern layout, and rejects other sizes instead of
  rescaling them. Export is an exact 64×64 PNG. Front/back preview is
  rendered from the actual template regions with an overlay-layer
  toggle. **Upload to Minecraft (replace my current skin)** explains —
  in a hover tooltip, a permanent note, and a confirmation dialog —
  that it replaces the skin on the player's Minecraft account via the
  official Minecraft Services API
  (`api.minecraftservices.com/minecraft/profile/skins`) using their
  logged-in token, that everyone in-game will see the new skin (may
  take a moment/relog), and that the old skin is not saved unless they
  save it in the Skin Swapper first. The main process rejects any PNG
  that is not exactly 64×64, and the editor warns before uploading
  transparent base-layer pixels (Minecraft renders those black).
- **Skin Swapper**: a local library in the app data folder
  (`skins/<id>.png` + `index.json`, max 100 skins, names sanitised,
  renderer passes ids only — never paths). Players save the current
  editor skin under a name, import one or more PNG skins they already
  have (legacy 64×32 converted), and each saved skin shows a front
  preview thumbnail with Load in editor / **Apply to Minecraft**
  (hot-swap: same official upload, same clear confirmation) / Export /
  Delete.
- **Kits tab**: exactly 4 kits — Weekly Kit 1, Weekly Kit 2, Weekly Kit 3,
  Monthly Kit — availability only, claimed in-game. By default it queries
  GoldClaim's read-only endpoint at `http://tgma.dedimc.io:25598/kits`
  with the logged-in player's Minecraft UUID (no password/token and no
  claim request). It handles logged-out, loading, unknown-player (404:
  connect in-game once), timeout/network, and malformed-response states.
  A Settings `kitsApiUrl` override may point at another http/https endpoint
  returning `{"kits":[{"name":"Weekly Kit 1","available":true}, …]}`;
  blank means the built-in Gangs server address.
- **Settings**: RAM slider, Java path, kits API URL, server address,
  open instance folder, and one-click Shaderpacks / Schematics /
  Resourcepacks folder buttons for player-added content. **Mods tab**: lists `.jar` files in the instance
  mods folder, or tells you to install first.

Security: `contextIsolation: true`, `nodeIntegration: false`,
`sandbox: true`, all privileged work in the main process behind a
narrow IPC bridge (`src/preload.js`). External links are https-only.

## What is NOT tested yet (important)

This was built on a Linux VM without Joe's Microsoft account or PC, so
none of the following have been exercised end-to-end:

- Microsoft login popup + token refresh restore
- Actual Minecraft 1.20.1 Fabric launch and quick-play join
- Packwiz bootstrap run against the live pack (installer structure was
  inspected: `instance.cfg`, `mmc-pack.json`, `packwiz-installer-bootstrap.jar`)
- Skin upload to a real Minecraft profile
- The Windows `.exe` itself (see building below)

Expect a first-test round on a Windows PC: login → Install/Update →
PLAY → Direct Connection, and fix whatever shakes out. Logs under Help will show
exactly where anything fails.

Also note: Microsoft/Mojang require third-party launchers to use their
own approved Azure app registration for Minecraft API access — see
"Microsoft client ID" below. Do not work around authentication, and
never distribute this launcher using another launcher's client ID.

## Microsoft client ID (required before giving this to players)

Players sign in with their own Microsoft account, but the launcher itself
needs its **own** Azure app registration, approved by Mojang for Minecraft
API access. The Application (client) ID is a **public identifier, not a
secret** — it is safe to ship in `config.json`, and **no client secret is
needed or used** (this is a public-client/native flow).

With `microsoftClientId` left empty in `config.json`, the launcher falls
back to msmc's default login so Joe can test locally, and logs/shows a
warning. That default must not be distributed to players.

### 1. Register the app in Azure
1. Go to the [Azure portal](https://portal.azure.com) and sign in with
   the Microsoft account that will own the launcher.
2. **Microsoft Entra ID** → **App registrations** → **New registration**.
3. Name: `The Gangs Launcher`.
4. Supported account types: **Personal Microsoft accounts only**
   (players sign in with personal Xbox/Microsoft accounts).
5. Redirect URI: platform **Public client/native (mobile & desktop)**,
   URI exactly:
   `https://login.microsoftonline.com/common/oauth2/nativeclient`
6. Register, then open **Authentication** for the app and set
   **Allow public client flows** to **Yes**. Save.
7. On the app **Overview** page, copy the **Application (client) ID**
   (a GUID).

### 2. Put the ID in the launcher
In `config.json`, set:

```json
"microsoftClientId": "paste-the-application-client-id-guid-here"
```

Both login and saved-login refresh then use that ID with the native
redirect above and `prompt: select_account`. A non-GUID value is rejected
with a clear error instead of silently falling back.

### 3. Apply for Minecraft API approval
Registering in Azure is not enough on its own. Apply to Mojang for
Minecraft API access for that client ID:

- Application form: https://aka.ms/mce-reviewappid
- Background/help article:
  https://help.minecraft.net/hc/en-us/articles/16254801392141

Wait for Mojang's approval before distributing. Until the app is
approved, Minecraft profile/API calls can fail with
`403 Invalid app registration` (or similar) even though Microsoft sign-in
itself appears to work. There is no shortcut around this, and using
another launcher's client ID for distribution is not an option.

### Login troubleshooting
- **`invalid_request: redirect_uri is not valid`** — the redirect URI in
  step 1.5 is missing or mistyped in Azure. It must match exactly.
- **Blank white login popup** — fixed 2026-12-16: the launcher now uses
  its own login window that captures the code when Microsoft redirects
  to the blank nativeclient page and closes itself. If login still
  stalls, check Help / Logs: navigation entries show host/path only
  (never the code or client ID), and the window times out after
  5 minutes with a clear error instead of hanging forever.
- **`ERROR auth:login: undefined` / blank alert after sign-in** — fixed
  2026-12-16: msmc throws `{response, ts}` objects (or raw lexcode
  strings), not `Error`s, so the old `e.message` logging showed
  `undefined`. Errors are now serialized readably (status, lexcode
  translation, response body; secrets redacted), login logs each stage
  (code captured → Microsoft token/Xbox → Minecraft profile), and a
  Minecraft-stage `403 Invalid app registration` is reported as what it
  is: Microsoft/Xbox login worked, Mojang approval is still pending,
  players stay on Prism.

## Building the Windows .exe

### Option A — GitHub Actions (recommended, no Windows PC needed to build)
1. Push this folder to a GitHub repo (e.g. a new `gangs-launcher` repo).
2. Actions tab → "Build Windows launcher" → Run workflow
   (or push a `v*` tag).
3. Download the `Gangs-Launcher-Windows` artifact — it contains
   `Gangs-Launcher-Setup.exe` (NSIS installer, x64), `latest.yml` and
   `Gangs-Launcher-Setup.exe.blockmap` (both needed for self-update).

### Option B — locally on Windows
```powershell
npm install
npm run check
npm start        # run in dev mode to test
npm run dist     # builds dist\Gangs-Launcher-Setup.exe
```
Requires Node 20+ for building; players only need the .exe and Minecraft
Java Edition — Java 17 is handled automatically (see above).

The .exe is **unsigned**, so Windows SmartScreen will warn
players ("More info" → "Run anyway") — including during a self-update
install. Code signing is a later step (certificate purchase +
electron-builder `win.certificateFile` config; then remove
`win.verifyUpdateCodeSignature: false`, which is currently required or
electron-updater would reject every unsigned update — integrity comes
from the SHA-512 in `latest.yml` over HTTPS from GitHub).

## Launcher self-auto-update (v0.1.3+)

The launcher checks the `Thegangsmoddedadventure/gangs-launcher` GitHub
Releases feed on startup (and every 4 hours), downloads a newer version
in the background, and prompts with a gang-themed restart dialog.
"Later" installs on quit. The prompt/install never interrupts a running
game or a critical operation. Dev mode (`npm start`, not packaged)
skips the check with a status note; offline/GitHub-down is a quiet
status line, never a crash. Launcher version shows in the sidebar,
Settings and Help.

**Release rule — three assets or auto-update breaks:** every GitHub
release from v0.1.3 on must attach all of
`Gangs-Launcher-Setup.exe`, `latest.yml`, and
`Gangs-Launcher-Setup.exe.blockmap` from `dist/`. electron-builder emits
them because `build.publish` in `package.json` points at the GitHub
repo. Players on v0.1.2 or older still need one manual redownload of
v0.1.3; from then on updates are automatic. End-to-end proof needs a
real next release: install v0.1.3, publish v0.1.4 (three assets), and
watch v0.1.3 offer and install it.

## Next steps

1. Joe tests login/install/play/join on his PC; fix first-run issues.
2. Higher-resolution logo artwork.
3. Deploy GoldClaim kits endpoint, verify it live, then publish v0.1.4.
4. Code signing + a download page / GitHub Release for players.
5. Prove self-update end-to-end with the first post-v0.1.3 release (three assets, see above).
6. Mac/Linux builds if players need them (electron-builder targets).

## Config

`config.json` — pack name, Minecraft/Fabric versions, server address,
installer + Packwiz URLs, GitHub repo, default kits API URL,
`microsoftClientId` (Joe's own Mojang-approved Azure Application
(client) ID — public, not a secret; empty = local testing only, see
"Microsoft client ID" above), Java download link. Per-player settings
(RAM, Java path, kits URL) are saved in the app data folder, not in
the repo.

## Verification done at build time (2026-12-15, Linux VM)

- `npm install` succeeded (450 packages); `msmc`, `minecraft-launcher-core`,
  and `adm-zip` all load in Node.
- `npm run check` — syntax check passes for main, preload, and renderer.
- Electron 33.4.11 binary runs; the app window stayed up for a 15-second
  headless smoke test (only VM dbus/GPU noise, no JS crash).
- `electron-builder --linux dir` packaged successfully, proving the
  builder config — but no Windows `.exe` was built here; use the GitHub
  Actions workflow or a Windows PC for that.
- Logo and wallpaper were downloaded from Joe's Discord links and bundled.
