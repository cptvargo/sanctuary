const { app, BrowserWindow, ipcMain, dialog, screen, Menu } = require('electron')
const { autoUpdater } = require('electron-updater')
const path = require('path')
const fs = require('fs')
const http = require('http')
const os = require('os')

const isDev = !app.isPackaged

let operatorWin = null
let projectorWin = null
let lastProjectorDisplayId = null

// ─── Paths ────────────────────────────────────────────────────────────────────

// Lock userData to 'declare' folder regardless of productName changes
app.setPath('userData', process.env.DECLARE_USER_DATA || path.join(app.getPath('appData'), 'declare'))

// User data dir for persisted service file
const USER_DATA = app.getPath('userData')
const SERVICE_FILE          = path.join(USER_DATA, 'service.json')
const ROTATION_IMAGES_FILE  = path.join(USER_DATA, 'rotation-images.json')
const SONG_LIBRARY_FILE     = path.join(USER_DATA, 'song-library.json')
const CONFIG_FILE           = path.join(USER_DATA, 'config.json')

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
  } catch (_) {}
  return { githubToken: '', githubOwner: '', githubRepo: 'sanctuary' }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2))
}

// ─── Auto-updater ─────────────────────────────────────────────────────────────

function setupAutoUpdater() {
  if (isDev) return

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('update-available', () => {
    if (operatorWin) operatorWin.webContents.send('update:available')
  })

  autoUpdater.on('update-downloaded', () => {
    if (operatorWin) operatorWin.webContents.send('update:ready')
  })

  autoUpdater.on('update-available', () => {
    if (operatorWin && !operatorWin.isDestroyed())
      operatorWin.webContents.send('update:available')
  })

  autoUpdater.on('update-downloaded', () => {
    if (operatorWin && !operatorWin.isDestroyed())
      operatorWin.webContents.send('update:ready')
  })

  autoUpdater.on('error', (err) => {
    console.log('[updater] error:', err.message)
  })

  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(err => console.log('[updater] check failed:', err.message))
  }, 3000)

  setInterval(() => {
    autoUpdater.checkForUpdates().catch(err => console.log('[updater] check failed:', err.message))
  }, 30 * 60 * 1000)
}

// ─── Cloud sync: worship song list + song library (GitHub Gist) ───────────────
// Only the song list and the song library ever leave this computer. All network code lives in
// gistApi.js; the decisions about what to save or load live in the renderer (src/utils/setlistSync.js).

const gistApi = require('./gistApi')

async function withGist(fn) {
  try {
    return { ok: true, ...(await fn()) }
  } catch (e) {
    return { ok: false, code: e.code || 'error', message: e.message || 'Something went wrong' }
  }
}

function requireToken() {
  const { githubToken } = loadConfig()
  if (!githubToken) throw new gistApi.GistError('no-token', 'Add your GitHub token to start syncing.')
  return githubToken
}

// The setlist Gist id is remembered once found, so a second computer only needs the token.
async function resolveGistId(token) {
  const cfg = loadConfig()
  if (cfg.setlistGistId) return cfg.setlistGistId
  if (process.env.DECLARE_E2E === '1') return null // the automated test never searches the account
  const found = await gistApi.findGist(token)
  if (found) saveConfig({ ...loadConfig(), setlistGistId: found })
  return found
}

ipcMain.handle('setlist:fetch', (event, { etag } = {}) => withGist(async () => {
  const token = requireToken()
  const gistId = await resolveGistId(token)
  if (!gistId) return { status: 'empty' }
  try {
    return await gistApi.fetchState({ token, gistId, etag })
  } catch (err) {
    // In the automated test the Gist is pinned; never go searching the account for another one.
    if (err.code !== 'notfound' || process.env.DECLARE_E2E === '1') throw err
    // The remembered Gist is gone. Make sure it is not a token problem before forgetting it.
    await gistApi.checkToken(token)
    const again = await gistApi.findGist(token)
    if (again && again !== gistId) {
      saveConfig({ ...loadConfig(), setlistGistId: again })
      return await gistApi.fetchState({ token, gistId: again })
    }
    saveConfig({ ...loadConfig(), setlistGistId: '' })
    return { status: 'empty' }
  }
}))

ipcMain.handle('setlist:push', (event, { setlist, library, expectRev, force } = {}) => withGist(async () => {
  const token = requireToken()
  const gistId = await resolveGistId(token)
  const result = await gistApi.pushState({ token, gistId: gistId || null, setlist, library, expectRev, force })
  if (result.created) saveConfig({ ...loadConfig(), setlistGistId: result.gistId })
  return result
}))

ipcMain.handle('setlist:check', () => withGist(async () => {
  const token = requireToken()
  const who = await gistApi.checkToken(token)
  const gistId = await resolveGistId(token)
  return { login: who.login, scopes: who.scopes, hasGist: Boolean(gistId) }
}))

// ── Safety backups ───────────────────────────────────────────────────────────
// Before sync replaces anything on this computer, a copy is kept here so it can always be restored.
const BACKUP_DIR = path.join(USER_DATA, 'setlist-backups')
const BACKUP_NAME = /^[\w.-]+\.json$/
const BACKUPS_KEPT = 25

ipcMain.handle('setlist:backup', (event, { kind, payload } = {}) => {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true })
    const safeKind = String(kind || 'songs').replace(/[^\w-]/g, '').slice(0, 20) || 'songs'
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeKind}.json`
    fs.writeFileSync(path.join(BACKUP_DIR, name), JSON.stringify(payload))
    const all = fs.readdirSync(BACKUP_DIR).filter((n) => BACKUP_NAME.test(n)).sort()
    for (const old of all.slice(0, Math.max(0, all.length - BACKUPS_KEPT))) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, old)) } catch (_) {}
    }
    return { ok: true, name }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

ipcMain.handle('setlist:listBackups', () => {
  try {
    if (!fs.existsSync(BACKUP_DIR)) return { ok: true, backups: [] }
    const backups = fs.readdirSync(BACKUP_DIR).filter((n) => BACKUP_NAME.test(n)).sort().reverse().map((name) => {
      let songs = null
      try { const p = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, name), 'utf8')); songs = Array.isArray(p) ? p.length : null } catch (_) {}
      return { name, songs }
    })
    return { ok: true, backups }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

ipcMain.handle('setlist:readBackup', (event, name) => {
  try {
    if (!BACKUP_NAME.test(String(name))) return { ok: false, message: 'bad name' }
    return { ok: true, data: JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, name), 'utf8')) }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

// One-time copy of the whole saved service before sync ever changes it (kept, never overwritten).
ipcMain.handle('setlist:backupServiceFile', () => {
  try {
    const dest = SERVICE_FILE + '.pre-sync.bak'
    if (fs.existsSync(dest) || !fs.existsSync(SERVICE_FILE)) return { ok: true, skipped: true }
    if (fs.statSync(SERVICE_FILE).size > 400 * 1024 * 1024) return { ok: true, skipped: true }
    fs.copyFileSync(SERVICE_FILE, dest)
    return { ok: true, skipped: false }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

// ─── Splash screen ───────────────────────────────────────────────────────────
// A small branded window shown instantly while the main window loads. Skipped in the automated test.

const APP_ICON = path.join(__dirname, 'icon.png')
const SPLASH_MIN_MS = 1800
const SPLASH_FAILSAFE_MS = 15000
let splashWin = null
let splashShownAt = 0

function createSplash() {
  if (process.env.DECLARE_E2E === '1') return
  try {
    splashWin = new BrowserWindow({
      width: 460,
      height: 640,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      center: true,
      icon: APP_ICON,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    })
    splashWin.once('ready-to-show', () => {
      if (!splashWin || splashWin.isDestroyed()) return
      splashShownAt = Date.now()
      splashWin.show()
    })
    splashWin.on('closed', () => { splashWin = null })
    const hasArt = fs.existsSync(path.join(__dirname, 'splash', 'splash-art.jpg'))
    splashWin.loadFile(path.join(__dirname, 'splash', 'splash.html'), { query: { v: require('../package.json').version, art: hasArt ? '1' : '0' } })
  } catch (_) {
    splashWin = null
  }
}

function closeSplash() {
  const win = splashWin
  if (!win || win.isDestroyed()) return
  win.webContents.executeJavaScript("document.body.classList.add('out')").catch(() => {})
  setTimeout(() => { if (!win.isDestroyed()) win.close() }, 260)
}

// Show the main window once it is ready and the splash has been up long enough to read.
function revealMainWindow(win) {
  let done = false
  const startedAt = Date.now()
  const reveal = () => {
    if (done || !win || win.isDestroyed()) return
    // If the main window is ready before the splash has appeared, wait for the splash (briefly)
    // so it is always on screen for its minimum time instead of flashing or never showing.
    if (splashWin && !splashShownAt && Date.now() - startedAt < 3000) {
      setTimeout(reveal, 50)
      return
    }
    done = true
    const wait = splashWin ? Math.max(0, SPLASH_MIN_MS - (Date.now() - splashShownAt)) : 0
    setTimeout(() => {
      if (win.isDestroyed()) return
      if (process.env.DECLARE_E2E !== '1') win.show()
      closeSplash()
    }, wait)
  }
  win.once('ready-to-show', reveal)
  setTimeout(reveal, SPLASH_FAILSAFE_MS) // never leave the user without a window
}

// ─── Window creation ─────────────────────────────────────────────────────────

function createOperatorWindow() {
  operatorWin = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: 'Declare',
    icon: APP_ICON,
    show: false,
    backgroundColor: '#0d0f14',
    // Premium look: no Windows title bar. The app's own top bar acts as the
    // title bar; Windows still draws the minimize/maximize/close buttons
    // (colored to match), so snapping and resizing work as normal.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0d0f14', symbolColor: '#c0c8dc', height: 46 },
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  revealMainWindow(operatorWin)

  if (isDev) {
    operatorWin.loadURL('http://localhost:5175')
  } else {
    operatorWin.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  operatorWin.on('closed', () => {
    operatorWin = null
    if (projectorWin) projectorWin.close()
  })
}

function pickProjectorDisplay(preferredDisplayId) {
  const displays = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()
  if (preferredDisplayId) {
    const found = displays.find(d => d.id === preferredDisplayId)
    if (found) return found
  }
  const externals = displays.filter(d => d.id !== primary.id)
  if (externals.length > 0) {
    return externals.reduce((a, b) =>
      (b.bounds.width * b.bounds.height) > (a.bounds.width * a.bounds.height) ? b : a
    )
  }
  return primary
}

function createProjectorWindow(preferredDisplayId = null) {
  const target = pickProjectorDisplay(preferredDisplayId)
  lastProjectorDisplayId = target.id

  projectorWin = new BrowserWindow({
    x: target.bounds.x,
    y: target.bounds.y,
    width: target.bounds.width,
    height: target.bounds.height,
    frame: false,
    alwaysOnTop: !isDev,
    backgroundColor: '#000000',
    title: 'Declare — Projector',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  if (isDev) {
    projectorWin.loadURL('http://localhost:5175/?projector=1')
    projectorWin.setSize(960, 540)
    projectorWin.setPosition(target.bounds.x + 200, target.bounds.y + 150)
    projectorWin.setAlwaysOnTop(false)
  } else {
    projectorWin.loadFile(path.join(__dirname, '../dist/index.html'), {
      query: { projector: '1' },
    })
    // Always fullscreen in production — primary/external check was the root cause
    // of the resolution bug when display config changes during a live service
    projectorWin.setFullScreen(true)
  }

  projectorWin.on('closed', () => { projectorWin = null })
}

// Re-fullscreen automatically if display config changes mid-service
function handleDisplayChange() {
  if (!projectorWin || projectorWin.isDestroyed() || isDev) return
  projectorWin.setFullScreen(false)
  setTimeout(() => {
    if (projectorWin && !projectorWin.isDestroyed()) projectorWin.setFullScreen(true)
  }, 500)
}

// ─── IPC handlers ─────────────────────────────────────────────────────────────

// Projector relay
ipcMain.on('projector:update', (event, payload) => {
  if (projectorWin && !projectorWin.isDestroyed()) {
    projectorWin.webContents.send('projector:update', payload)
  }
})

ipcMain.handle('projector:open', (event, preferredDisplayId = null) => {
  if (!projectorWin || projectorWin.isDestroyed()) {
    createProjectorWindow(preferredDisplayId)
    return true
  }
  return false
})

ipcMain.handle('projector:close', () => {
  if (projectorWin && !projectorWin.isDestroyed()) projectorWin.close()
})

// Close and reopen the projector on the correct display — call when fonts look wrong
ipcMain.handle('projector:fix', (event, preferredDisplayId = null) => {
  if (projectorWin && !projectorWin.isDestroyed()) projectorWin.close()
  createProjectorWindow(preferredDisplayId || lastProjectorDisplayId)
  return true
})

// Return all available displays so the UI can show a picker
ipcMain.handle('displays:get', () => {
  const primary = screen.getPrimaryDisplay()
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    label: d.id === primary.id ? `Display ${i + 1} (Primary)` : `Display ${i + 1} — ${d.bounds.width}x${d.bounds.height}`,
    bounds: d.bounds,
    isPrimary: d.id === primary.id,
  }))
})

// File dialogs
ipcMain.handle('dialog:openPptx', async () => {
  const result = await dialog.showOpenDialog(operatorWin, {
    title: 'Import PowerPoint',
    filters: [{ name: 'PowerPoint', extensions: ['pptx', 'ppt'] }],
    properties: ['openFile'],
  })
  if (result.canceled || !result.filePaths.length) return null
  return result.filePaths[0]
})

ipcMain.handle('dialog:openImage', async () => {
  const result = await dialog.showOpenDialog(operatorWin, {
    title: 'Select Image',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp'] }],
    properties: ['openFile'],
  })
  if (result.canceled || !result.filePaths.length) return null
  const filePath = result.filePaths[0]
  const buffer = fs.readFileSync(filePath)
  const ext = path.extname(filePath).slice(1).toLowerCase()
  const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`
  return `data:${mime};base64,${buffer.toString('base64')}`
})

// Multiple image picker for announcements
ipcMain.handle('dialog:openImages', async () => {
  const result = await dialog.showOpenDialog(operatorWin, {
    title: 'Select Images',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    properties: ['openFile', 'multiSelections'],
  })
  if (result.canceled || !result.filePaths.length) return []
  return result.filePaths.map(filePath => {
    const buffer = fs.readFileSync(filePath)
    const ext = path.extname(filePath).slice(1).toLowerCase()
    return `data:image/${ext};base64,${buffer.toString('base64')}`
  })
})

ipcMain.handle('file:read', async (event, filePath) => {
  try { return fs.readFileSync(filePath).toString('base64') }
  catch (_) { return null }
})

ipcMain.handle('backgrounds:list', () => {
  const dir = isDev
    ? path.join(__dirname, '../public/backgrounds')
    : path.join(__dirname, '../dist/backgrounds')
  try {
    return fs.readdirSync(dir)
      .filter(f => /\.(png|jpe?g|webp)$/i.test(f))
      .sort()
  } catch (_) {
    return []
  }
})

ipcMain.handle('dialog:openPdf', async () => {
  const result = await dialog.showOpenDialog(operatorWin, {
    title: 'Import PDF',
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
    properties: ['openFile'],
  })
  if (result.canceled || !result.filePaths.length) return null
  const filePath = result.filePaths[0]
  const buffer = fs.readFileSync(filePath)
  return { name: path.basename(filePath, '.pdf'), base64: buffer.toString('base64') }
})

// ── PDF rendering via mupdf (WebAssembly, no native compilation) ─────────────

let _mupdf = null
async function getMupdf() {
  if (!_mupdf) _mupdf = (await import('mupdf')).default
  return _mupdf
}

ipcMain.handle('pdf:renderFromDialog', async () => {
  const result = await dialog.showOpenDialog(operatorWin, {
    title: 'Import PDF',
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
    properties: ['openFile'],
  })
  if (result.canceled || !result.filePaths.length) return null

  const pdfPath = result.filePaths[0]
  const pdfName = path.basename(pdfPath, '.pdf')

  const mupdf = await getMupdf()
  const pdfBuffer = fs.readFileSync(pdfPath)
  const doc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf')
  const total = doc.countPages()

  if (operatorWin && !operatorWin.isDestroyed())
    operatorWin.webContents.send('pdf:renderProgress', { current: 0, total })

  const pages = []
  for (let i = 0; i < total; i++) {
    const page = doc.loadPage(i)
    const [x0, , x1] = page.getBounds()
    const scale = 1920 / (x1 - x0)
    const pixmap = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true)
    pages.push(`data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`)
    pixmap.destroy()
    page.destroy()

    if (operatorWin && !operatorWin.isDestroyed())
      operatorWin.webContents.send('pdf:renderProgress', { current: i + 1, total })
  }

  doc.destroy()
  return { name: pdfName, pages, numPages: total }
})

// ── Watch folder (Pastor photo pipeline) ─────────────────────────────────────

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic'])
let watchFolderWatcher = null
let watchFolderKnown = new Set()

function stopWatchFolder() {
  if (watchFolderWatcher) { watchFolderWatcher.close(); watchFolderWatcher = null }
  watchFolderKnown.clear()
}

function startWatchFolder(folderPath) {
  stopWatchFolder()
  try {
    fs.readdirSync(folderPath)
      .filter(f => IMAGE_EXTS.has(path.extname(f).toLowerCase()))
      .forEach(f => watchFolderKnown.add(f))
  } catch (_) { return }

  watchFolderWatcher = fs.watch(folderPath, (eventType, filename) => {
    if (!filename || eventType !== 'rename') return
    const ext = path.extname(filename).toLowerCase()
    if (!IMAGE_EXTS.has(ext)) return
    if (watchFolderKnown.has(filename)) return
    watchFolderKnown.add(filename)
    const fullPath = path.join(folderPath, filename)
    // Wait for file to finish writing before reading
    setTimeout(() => {
      try {
        if (!fs.existsSync(fullPath)) { watchFolderKnown.delete(filename); return }
        const buffer = fs.readFileSync(fullPath)
        const mime = (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : `image/${ext.slice(1)}`
        const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`
        if (operatorWin && !operatorWin.isDestroyed()) {
          operatorWin.webContents.send('watchFolder:newImage', { dataUrl, filename })
        }
      } catch (_) {}
    }, 1500)
  })
}

ipcMain.handle('dialog:openFolder', async () => {
  const result = await dialog.showOpenDialog(operatorWin, {
    title: 'Select Watch Folder',
    properties: ['openDirectory'],
  })
  if (result.canceled || !result.filePaths.length) return null
  return result.filePaths[0]
})

ipcMain.handle('watchFolder:set', (_, folderPath) => {
  startWatchFolder(folderPath)
  const p = loadPrefs(); p['watchFolderPath'] = folderPath
  try { fs.writeFileSync(PREFS_FILE, JSON.stringify(p, null, 2)) } catch (_) {}
  return { ok: true }
})

ipcMain.handle('watchFolder:get', () => loadPrefs()['watchFolderPath'] || null)

ipcMain.handle('watchFolder:clear', () => {
  stopWatchFolder()
  const p = loadPrefs(); delete p['watchFolderPath']
  try { fs.writeFileSync(PREFS_FILE, JSON.stringify(p, null, 2)) } catch (_) {}
  return { ok: true }
})

// ── Phone WiFi upload server ──────────────────────────────────────────────────

const PHONE_UPLOAD_PORT = 4242

function getLocalIP() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address
    }
  }
  return 'localhost'
}

const UPLOAD_PAGE_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Declare — Send Photo</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#111318;color:#fff;font-family:-apple-system,sans-serif;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px}
h1{font-size:22px;font-weight:700;margin-bottom:6px}
.sub{color:#666;font-size:14px;margin-bottom:36px;text-align:center}
.btn{display:block;width:100%;max-width:320px;padding:18px;border:none;border-radius:14px;font-size:17px;font-weight:600;cursor:pointer;margin-bottom:12px;transition:opacity .15s}
.btn:active{opacity:.75}
.btn-lib{background:#4a9edd;color:#fff}
.btn-cam{background:#22c55e;color:#fff}
input[type=file]{display:none}
#preview{width:100%;max-width:320px;border-radius:12px;margin-top:20px;display:none}
#status{margin-top:20px;font-size:15px;min-height:22px;text-align:center;transition:color .2s}
.ok{color:#22c55e}.err{color:#f87171}.busy{color:#aaa}
</style>
</head>
<body>
<h1>📸 Send to Declare</h1>
<p class="sub">Select a photo to add it directly to the service</p>
<button class="btn btn-lib" onclick="document.getElementById('lib').click()">Choose from Library</button>
<input type="file" id="lib" accept="image/*" multiple>
<button class="btn btn-cam" onclick="document.getElementById('cam').click()">Take Photo</button>
<input type="file" id="cam" accept="image/*" capture="environment">
<img id="preview">
<div id="status"></div>
<script>
async function send(files){
  const st=document.getElementById('status'),pr=document.getElementById('preview')
  for(const f of files){
    st.className='busy';st.textContent='Sending…'
    const dataUrl=await new Promise(r=>{const rd=new FileReader();rd.onload=e=>r(e.target.result);rd.readAsDataURL(f)})
    pr.src=dataUrl;pr.style.display='block'
    try{
      const res=await fetch('/upload',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dataUrl,filename:f.name})})
      if(res.ok){st.className='ok';st.textContent='✓ Added to service!'}
      else{st.className='err';st.textContent='Upload failed'}
    }catch(e){st.className='err';st.textContent='Could not reach Declare'}
    setTimeout(()=>{st.textContent=''},4000)
  }
}
document.getElementById('lib').addEventListener('change',e=>send(e.target.files))
document.getElementById('cam').addEventListener('change',e=>send(e.target.files))
</script>
</body>
</html>`

let phoneServer = null

function startPhoneServer() {
  if (phoneServer) return
  phoneServer = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')

    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(UPLOAD_PAGE_HTML)
      return
    }

    if (req.method === 'POST' && req.url === '/upload') {
      let body = ''
      req.on('data', chunk => { body += chunk; if (body.length > 20 * 1024 * 1024) req.destroy() })
      req.on('end', () => {
        try {
          const { dataUrl, filename } = JSON.parse(body)
          if (operatorWin && !operatorWin.isDestroyed()) {
            operatorWin.webContents.send('watchFolder:newImage', { dataUrl, filename: filename || 'photo.jpg' })
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        } catch (_) {
          res.writeHead(400); res.end('Bad request')
        }
      })
      return
    }

    res.writeHead(404); res.end()
  })

  phoneServer.listen(PHONE_UPLOAD_PORT, '0.0.0.0', () => {
    console.log(`[phone-upload] listening on :${PHONE_UPLOAD_PORT}`)
  })
  phoneServer.on('error', err => console.log('[phone-upload] error:', err.message))
}

ipcMain.handle('phoneUpload:getUrl', () => `http://${getLocalIP()}:${PHONE_UPLOAD_PORT}`)

// ── Service data persistence ──────────────────────────────────────────────────

// Save service to local disk
// ── User preferences — persisted to userData so updates never wipe them ────
const PREFS_FILE = path.join(USER_DATA, 'userPrefs.json')
const loadPrefs = () => { try { return JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')) } catch { return {} } }

ipcMain.handle('prefs:get', (_, key) => loadPrefs()[key] ?? null)
ipcMain.handle('prefs:set', (_, key, value) => {
  try {
    const p = loadPrefs(); p[key] = value
    fs.writeFileSync(PREFS_FILE, JSON.stringify(p, null, 2))
    return { ok: true }
  } catch (e) { return { ok: false } }
})
ipcMain.handle('prefs:load', () => loadPrefs())
ipcMain.handle('prefs:save', (_, prefs) => {
  try {
    const p = { ...loadPrefs(), ...prefs }
    fs.writeFileSync(PREFS_FILE, JSON.stringify(p, null, 2))
    return { ok: true }
  } catch (e) { return { ok: false } }
})

ipcMain.handle('service:save', async (event, serviceData) => {
  try {
    const content = typeof serviceData === 'string' ? serviceData : JSON.stringify(serviceData, null, 2)
    const tmp = SERVICE_FILE + '.tmp'
    await fs.promises.writeFile(tmp, content, 'utf8')
    await fs.promises.rename(tmp, SERVICE_FILE)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// Load service from local disk
ipcMain.handle('service:load', async () => {
  try {
    try { await fs.promises.access(SERVICE_FILE) } catch { return { ok: false, error: 'No saved service' } }
    const data = JSON.parse(await fs.promises.readFile(SERVICE_FILE, 'utf8'))
    return { ok: true, data }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// Save song library separately — survives service.json corruption
ipcMain.handle('service:saveSongLibrary', async (event, json) => {
  try {
    const tmp = SONG_LIBRARY_FILE + '.tmp'
    await fs.promises.writeFile(tmp, json, 'utf8')
    await fs.promises.rename(tmp, SONG_LIBRARY_FILE)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

ipcMain.handle('service:loadSongLibrary', async () => {
  try {
    try { await fs.promises.access(SONG_LIBRARY_FILE) } catch { return { ok: false, error: 'No song library' } }
    const data = JSON.parse(await fs.promises.readFile(SONG_LIBRARY_FILE, 'utf8'))
    return { ok: true, data }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// Save rotation images separately (large base64 blobs kept out of service.json)
ipcMain.handle('service:saveRotationImages', async (event, json) => {
  try {
    const tmp = ROTATION_IMAGES_FILE + '.tmp'
    await fs.promises.writeFile(tmp, json, 'utf8')
    await fs.promises.rename(tmp, ROTATION_IMAGES_FILE)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// Load rotation images
ipcMain.handle('service:loadRotationImages', async () => {
  try {
    try { await fs.promises.access(ROTATION_IMAGES_FILE) } catch { return { ok: false, error: 'No rotation images' } }
    const data = JSON.parse(await fs.promises.readFile(ROTATION_IMAGES_FILE, 'utf8'))
    return { ok: true, data }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// Config (GitHub token etc.)
ipcMain.handle('config:get', () => {
  const cfg = loadConfig()
  // Don't send token to renderer in full — just indicate if it's set
  return { ...cfg, githubToken: cfg.githubToken ? '***set***' : '' }
})

ipcMain.handle('config:set', (event, cfg) => {
  const current = loadConfig()
  // If token is the masked value, keep existing
  const token = cfg.githubToken === '***set***' ? current.githubToken : cfg.githubToken
  saveConfig({ ...current, ...cfg, githubToken: token })
  return { ok: true }
})

// Auto-updater controls
ipcMain.handle('updater:install', () => {
  autoUpdater.quitAndInstall()
})

// ─── App lifecycle ────────────────────────────────────────────────────────────

app.whenReady().then(() => {
  // No menu bar at all (File/Edit/View...). Also means Alt can't pop it up and
  // Ctrl+R / Ctrl+W can't reload or close the window by accident mid-service.
  // Copy/paste inside text boxes still works.
  Menu.setApplicationMenu(null)
  createSplash()
  createOperatorWindow()
  setupAutoUpdater()
  // Restore watch folder from prefs
  const savedFolder = loadPrefs()['watchFolderPath']
  if (savedFolder) startWatchFolder(savedFolder)
  startPhoneServer()

  // Auto-recover projector fullscreen when display config changes
  screen.on('display-added',            handleDisplayChange)
  screen.on('display-removed',          handleDisplayChange)
  screen.on('display-metrics-changed',  handleDisplayChange)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createOperatorWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})