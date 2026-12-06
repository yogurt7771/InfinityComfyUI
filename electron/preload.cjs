const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('infinityComfyUIStorage', {
  loadProjectLibrary: () => ipcRenderer.invoke('infinity-storage:load'),
  saveProjectLibrary: (payload) => ipcRenderer.invoke('infinity-storage:save', payload),
  loadProjectAsset: (projectRef, assetId) => ipcRenderer.invoke('infinity-storage:load-asset', projectRef, assetId),
  missingProjectAssets: (projectRef, assetIds) => ipcRenderer.invoke('infinity-storage:missing-assets', projectRef, assetIds),
  saveProjectAsset: (projectRef, asset) => ipcRenderer.invoke('infinity-storage:save-asset', projectRef, asset),
})
