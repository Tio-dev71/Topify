const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  runFacebookLogin: (accountData) => ipcRenderer.invoke('run-facebook-login', accountData),
  startAutomationTask: (taskData) => ipcRenderer.invoke('start-automation-task', taskData),
  stopAutomationTask: (data) => ipcRenderer.invoke('stop-automation-task', data),
  getRunningAutomationTasks: () => ipcRenderer.invoke('get-running-automation-tasks'),
  scanFacebookPosts: (data) => ipcRenderer.invoke('scan-facebook-posts', data),
  getActiveBrowsers: () => ipcRenderer.invoke('get-active-browsers'),
  closeActiveBrowser: (profileId) => ipcRenderer.invoke('close-active-browser', profileId),
  downloadFile: (data) => ipcRenderer.invoke('download-file', data),
  postFacebookGroup: (data) => ipcRenderer.invoke('post-facebook-group', data),
  showItemInFolder: (filePath) => ipcRenderer.invoke('show-item-in-folder', filePath),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  onDownloadProgress: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('download-progress', listener);
    return () => ipcRenderer.removeListener('download-progress', listener);
  },
  onAutoPostStatus: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('autopost-status', listener);
    return () => ipcRenderer.removeListener('autopost-status', listener);
  },
  onFacebookScanProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('facebook-scan-progress', listener);
    return () => ipcRenderer.removeListener('facebook-scan-progress', listener);
  },
  onAutomationProgress: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('automation-progress', listener);
    return () => ipcRenderer.removeListener('automation-progress', listener);
  },
  onDeepLink: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('deep-link', listener);
    return () => ipcRenderer.removeListener('deep-link', listener);
  },
  isDesktopApp: true
});
