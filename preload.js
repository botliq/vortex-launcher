const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("vortexAPI", {
  windowControl: (action) => ipcRenderer.invoke("window-control", action),
  loadSettings: () => ipcRenderer.invoke("load-settings"),
  saveSettings: (settings) => ipcRenderer.invoke("save-settings", settings),
  scanGames: () => ipcRenderer.invoke("scan-games"),
  checkLaunchersStatus: () => ipcRenderer.invoke("check-launchers-status"),
  launchGame: (game, opts = {}) => ipcRenderer.invoke("launch-game", game, opts),
  openFolder: (dirPath) => ipcRenderer.invoke("open-folder", dirPath),
  getSteamAccounts: () => ipcRenderer.invoke("get-steam-accounts"),
  switchSteamAccount: (accountName) => ipcRenderer.invoke("switch-steam-account", accountName),
  fetchArtwork: (payload) => ipcRenderer.invoke("fetch-artwork", payload),
  listArtworkOptions: (payload) => ipcRenderer.invoke("list-artwork-options", payload),
  applyArtworkChoice: (payload) => ipcRenderer.invoke("apply-artwork-choice", payload),
  sendVerificationEmail: (payload) => ipcRenderer.invoke("send-verification-email", payload),
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  installUpdateNow: () => ipcRenderer.invoke("install-update-now"),
  onUpdateStatus: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("update-status", handler);
    return () => ipcRenderer.removeListener("update-status", handler);
  }
});