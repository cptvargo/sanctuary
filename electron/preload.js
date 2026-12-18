const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('sanctuary', {
  // Projector
  openProjector:    (displayId) => ipcRenderer.invoke('projector:open', displayId),
  getDisplays:      () => ipcRenderer.invoke('displays:get'),
  closeProjector:   () => ipcRenderer.invoke('projector:close'),
  fixProjector:     (displayId) => ipcRenderer.invoke('projector:fix', displayId),
  sendToProjector:  (payload) => ipcRenderer.send('projector:update', payload),
  onProjectorUpdate:(callback) => {
    ipcRenderer.on('projector:update', (event, payload) => callback(payload))
    return () => ipcRenderer.removeAllListeners('projector:update')
  },

  // File dialogs
  openPptxDialog:   () => ipcRenderer.invoke('dialog:openPptx'),
  openImageDialog:  () => ipcRenderer.invoke('dialog:openImage'),
  openFolderDialog:    () => ipcRenderer.invoke('dialog:openFolder'),
  getPhoneUploadUrl:   () => ipcRenderer.invoke('phoneUpload:getUrl'),

  // Watch folder (Pastor photo pipeline)
  setWatchFolder:   (folderPath) => ipcRenderer.invoke('watchFolder:set', folderPath),
  getWatchFolder:   () => ipcRenderer.invoke('watchFolder:get'),
  clearWatchFolder: () => ipcRenderer.invoke('watchFolder:clear'),
  onWatchFolderImage: (callback) => {
    const handler = (_, data) => callback(data)
    ipcRenderer.on('watchFolder:newImage', handler)
    return () => ipcRenderer.removeListener('watchFolder:newImage', handler)
  },
  prefs: {
    get:  (key)        => ipcRenderer.invoke('prefs:get', key),
    set:  (key, value) => ipcRenderer.invoke('prefs:set', key, value),
    load: ()           => ipcRenderer.invoke('prefs:load'),
    save: (prefs)      => ipcRenderer.invoke('prefs:save', prefs),
  },
  listBackgrounds:     () => ipcRenderer.invoke('backgrounds:list'),
  openImagesDialog:    () => ipcRenderer.invoke('dialog:openImages'),
  openPdfDialog:       () => ipcRenderer.invoke('dialog:openPdf'),
  renderPdfFromDialog: () => ipcRenderer.invoke('pdf:renderFromDialog'),
  onPdfProgress: (cb) => {
    const handler = (_, data) => cb(data)
    ipcRenderer.on('pdf:renderProgress', handler)
    return () => ipcRenderer.removeListener('pdf:renderProgress', handler)
  },
  readFile:        (filePath) => ipcRenderer.invoke('file:read', filePath),

  // Service data sync
  saveService:         (data) => ipcRenderer.invoke('service:save', data),
  loadService:         ()     => ipcRenderer.invoke('service:load'),
  saveRotationImages:  (json) => ipcRenderer.invoke('service:saveRotationImages', json),
  loadRotationImages:  ()     => ipcRenderer.invoke('service:loadRotationImages'),
  saveSongLibrary:     (json) => ipcRenderer.invoke('service:saveSongLibrary', json),
  loadSongLibrary:     ()     => ipcRenderer.invoke('service:loadSongLibrary'),

  // Cloud sync of the worship song list and song library (GitHub Gist)
  setlistFetch:        (opts) => ipcRenderer.invoke('setlist:fetch', opts),
  setlistPush:         (opts) => ipcRenderer.invoke('setlist:push', opts),
  setlistCheck:        ()     => ipcRenderer.invoke('setlist:check'),
  setlistBackup:       (opts) => ipcRenderer.invoke('setlist:backup', opts),
  setlistListBackups:  ()     => ipcRenderer.invoke('setlist:listBackups'),
  setlistReadBackup:   (name) => ipcRenderer.invoke('setlist:readBackup', name),
  setlistBackupServiceFile: () => ipcRenderer.invoke('setlist:backupServiceFile'),

  // Config
  getConfig: ()    => ipcRenderer.invoke('config:get'),
  setConfig: (cfg) => ipcRenderer.invoke('config:set', cfg),

  // Auto-updater
  onUpdateAvailable:    (cb) => ipcRenderer.on('update:available', cb),
  onUpdateReady:        (cb) => ipcRenderer.on('update:ready', cb),
  onUpdateChecking:     (cb) => ipcRenderer.on('update:checking', cb),
  onUpdateNotAvailable: (cb) => ipcRenderer.on('update:not-available', (_, v) => cb(v)),
  onUpdateError:        (cb) => ipcRenderer.on('update:error', (_, msg) => cb(msg)),
  installUpdate:        ()   => ipcRenderer.invoke('updater:install'),

  // True only in the automated end-to-end test
  isTestRun: () => process.env.DECLARE_E2E === '1',

  // Detect projector window
  isProjector: () => {
    const params = new URLSearchParams(window.location.search)
    return params.get('projector') === '1'
  },
})