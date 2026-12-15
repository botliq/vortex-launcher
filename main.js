const { app, BrowserWindow, ipcMain, shell } = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { exec, execFile, execFileSync, spawn } = require("child_process");
const crypto = require("crypto");
const https = require("https");

// Identificador de aplicación en Windows para barra de tareas y accesos directos
if (process.platform === "win32") {
  app.setAppUserModelId("com.botliq.vortex");
}

// Pon aquí tu API key fija de SteamGridDB si quieres respaldo automático sin configurar nada
const DEFAULT_SGDB_API_KEY = "ac681936423ed6df0ecb7519d82c194d";

// Configura aquí tu endpoint HTTP de envío de correos si el envío se hace desde un servidor/API externo
const VERIFICATION_MAIL_ENDPOINT = process.env.VORTEX_MAIL_ENDPOINT || "";
const VERIFICATION_MAIL_TOKEN = process.env.VORTEX_MAIL_TOKEN || "";

let mainWindow = null;

const USER_DATA_DIR = app.getPath("userData");
const SETTINGS_FILE = path.join(USER_DATA_DIR, "vortex-settings.json");
const ARTWORK_CACHE_DIR = path.join(USER_DATA_DIR, "artwork-cache");
fs.mkdirSync(ARTWORK_CACHE_DIR, { recursive: true });

function resolveAppIconPath() {
  const icoPath = path.join(__dirname, "assets", "icons", "vortex.ico");
  const buildIcoPath = path.join(__dirname, "build", "icon.ico");
  const pngPath = path.join(__dirname, "assets", "icons", "vortex.png");

  if (fs.existsSync(icoPath)) return icoPath;
  if (fs.existsSync(buildIcoPath)) return buildIcoPath;
  if (fs.existsSync(pngPath)) return pngPath;
  return undefined;
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    }
  } catch (err) {
    console.error("Error leyendo settings:", err);
  }
  return {};
}

function saveSettings(data) {
  try {
    const current = loadSettings();
    const merged = {
      ...current,
      ...(data || {}),
      enabledPlatforms: {
        ...(current.enabledPlatforms || {}),
        ...((data && data.enabledPlatforms) || {})
      },
      general: {
        ...(current.general || {}),
        ...((data && data.general) || {})
      },
      metadataSettings: {
        ...(current.metadataSettings || {}),
        ...((data && data.metadataSettings) || {})
      }
    };
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), "utf8");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function resolveSgdbKey(apiKey) {
  const fromCaller = (apiKey || "").trim();
  if (fromCaller) return fromCaller;

  const settings = loadSettings();
  const fromSettings = (
    settings?.steamGridDbApiKey ||
    settings?.sgdbApiKey ||
    settings?.apiKey ||
    ""
  ).trim();
  if (fromSettings) return fromSettings;

  return (DEFAULT_SGDB_API_KEY || "").trim();
}

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("update-status", payload);
  }
}

function setupAutoUpdater() {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus({
      status: "available",
      version: info?.version || null
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    sendUpdateStatus({
      status: "not-available",
      version: info?.version || null
    });
  });

  autoUpdater.on("download-progress", (progressObj) => {
    sendUpdateStatus({
      status: "downloading",
      percent: Math.round(progressObj?.percent || 0)
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus({
      status: "downloaded",
      version: info?.version || null
    });
  });

  autoUpdater.on("error", (err) => {
    sendUpdateStatus({
      status: "error",
      message: err?.message || "Error comprobando actualizaciones"
    });
  });

  autoUpdater.checkForUpdatesAndNotify().catch(() => {});
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 840,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    backgroundColor: "#090a0d",
    icon: resolveAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
}

app.whenReady().then(() => {
  createWindow();
  setupAutoUpdater();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      setupAutoUpdater();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function getAvailableDrives() {
  if (process.platform !== "win32") return [os.homedir()];

  const detected = new Set();
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-PSDrive -PSProvider FileSystem | Select-Object -ExpandProperty Name"],
      { windowsHide: true, encoding: "utf8", timeout: 4000 }
    );
    for (const line of out.split(/\r?\n/)) {
      const letter = line.trim().toUpperCase();
      if (/^[A-Z]$/.test(letter)) {
        const root = `${letter}:\\`;
        if (fs.existsSync(root)) detected.add(root);
      }
    }
  } catch {}

  if (detected.size === 0) {
    for (let code = 67; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (fs.existsSync(drive)) detected.add(drive);
    }
  }

  return Array.from(detected);
}

function execRegQuery(regKey) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve("");
    exec(`reg query "${regKey}" /s`, { windowsHide: true, maxBuffer: 1024 * 1024 * 8 }, (err, stdout) => {
      if (err || !stdout) return resolve("");
      resolve(stdout);
    });
  });
}

function minimizeExternalLaunchers() {
  if (process.platform !== "win32") return Promise.resolve({ ok: false });

  const psScript = `
$targets = @('steam','EpicGamesLauncher','RiotClientServices','Riot Client','EADesktop','upc','upc_cr','Battle.net')
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinApi {
  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
foreach ($name in $targets) {
  Get-Process -Name $name -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.MainWindowHandle -ne 0) {
      [WinApi]::ShowWindowAsync($_.MainWindowHandle, 6) | Out-Null
    }
  }
}
`;

  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { windowsHide: true, timeout: 5000 },
      (err) => {
        if (err) return resolve({ ok: false, error: err.message });
        resolve({ ok: true });
      }
    );
  });
}

function extractSteamLibraryPaths() {
  const libs = new Set();
  const candidates = [
    "C:\\Program Files (x86)\\Steam",
    "C:\\Program Files\\Steam",
    path.join(os.homedir(), "AppData\\Local\\Steam")
  ];

  for (const drive of getAvailableDrives()) {
    candidates.push(path.join(drive, "Steam"));
    candidates.push(path.join(drive, "SteamLibrary"));
    candidates.push(path.join(drive, "Games\\Steam"));
    candidates.push(path.join(drive, "Program Files (x86)\\Steam"));
    candidates.push(path.join(drive, "Program Files\\Steam"));
  }

  for (const base of candidates) {
    const vdfPath = path.join(base, "steamapps", "libraryfolders.vdf");
    if (fs.existsSync(base)) libs.add(path.normalize(base));
    if (fs.existsSync(vdfPath)) {
      try {
        const raw = fs.readFileSync(vdfPath, "utf8");
        const pathMatches = [...raw.matchAll(/"path"\s+"([^"]+)"/gi)];
        for (const m of pathMatches) {
          const cleanPath = path.normalize(m[1].replace(/\\\\/g, "\\"));
          if (fs.existsSync(cleanPath)) libs.add(cleanPath);
        }
      } catch {}
    }
  }

  return Array.from(libs);
}

function scanSteamGames() {
  const found = [];
  const seenIds = new Set();
  const libraries = extractSteamLibraryPaths();

  for (const lib of libraries) {
    const steamappsDir = path.join(lib, "steamapps");
    if (!fs.existsSync(steamappsDir)) continue;

    let files = [];
    try {
      files = fs.readdirSync(steamappsDir).filter(f => /^appmanifest_\d+\.acf$/i.test(f));
    } catch {
      continue;
    }

    for (const file of files) {
      const fullPath = path.join(steamappsDir, file);
      try {
        const content = fs.readFileSync(fullPath, "utf8");
        const appIdMatch = content.match(/"appid"\s+"(\d+)"/i);
        const nameMatch = content.match(/"name"\s+"([^"]+)"/i);
        const installDirMatch = content.match(/"installdir"\s+"([^"]+)"/i);

        const appId = appIdMatch ? appIdMatch[1] : file.replace(/\D/g, "");
        const title = nameMatch ? nameMatch[1] : `Steam App ${appId}`;
        const installFolder = installDirMatch ? installDirMatch[1] : "";
        const fullGameDir = installFolder ? path.join(steamappsDir, "common", installFolder) : steamappsDir;

        if (!appId || seenIds.has(appId)) continue;
        if (/^steamworks common redistributables$/i.test(title)) continue;

        seenIds.add(appId);
        found.push({
          id: `steam-${appId}`,
          steamAppId: appId,
          title,
          platform: "Steam",
          installed: true,
          developer: "Steam",
          publisher: "Steam",
          genre: "PC Game",
          uri: `steam://rungameid/${appId}`,
          installDir: fullGameDir,
          description: `Juego instalado en biblioteca de Steam (${lib}).`
        });
      } catch {}
    }
  }

  return found;
}

function isNonEmptyDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  try {
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function findExecutableInTree(rootDir, preferredNames = [], maxDepth = 4) {
  if (!rootDir || !fs.existsSync(rootDir)) return "";
  const lowerPrefs = preferredNames.map(n => n.toLowerCase());
  let fallbackExe = "";

  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    if (depth > maxDepth) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && /\.exe$/i.test(entry.name)) {
        const lowerName = entry.name.toLowerCase();
        if (lowerPrefs.includes(lowerName)) {
          return full;
        }
        if (!fallbackExe && !/(unins|crash|setup|redist|vc_|eac|battleye|bootstrap|helper)/i.test(lowerName)) {
          fallbackExe = full;
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }

  return fallbackExe;
}

function findRiotClientExe(drives = getAvailableDrives()) {
  const candidates = new Set([
    "C:\\Riot Games\\Riot Client\\RiotClientServices.exe",
    "C:\\Riot Games\\Riot Client\\Riot Client.exe"
  ]);

  for (const d of drives) {
    candidates.add(path.join(d, "Riot Games\\Riot Client\\RiotClientServices.exe"));
    candidates.add(path.join(d, "Riot Games\\Riot Client\\Riot Client.exe"));
    candidates.add(path.join(d, "Games\\Riot Games\\Riot Client\\RiotClientServices.exe"));
  }

  const riotInstallFile = "C:\\ProgramData\\Riot Games\\RiotClientInstalls.json";
  if (fs.existsSync(riotInstallFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(riotInstallFile, "utf8"));
      for (const p of [raw.rc_live, raw.rc_default]) {
        if (p && fs.existsSync(p)) candidates.add(path.normalize(p));
      }
    } catch {}
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "";
}

function inferFriendlyEpicTitle(appName, rawDisplayName, installLocation) {
  const folderBase = installLocation ? path.basename(installLocation) : "";
  const combined = `${appName || ""} ${rawDisplayName || ""} ${folderBase}`.toLowerCase();

  if (combined.includes("fortnite")) return "Fortnite";
  if (/\bfc[\s_-]*26\b/.test(combined) || combined.includes("fc26")) return "EA SPORTS FC 26";
  if (rawDisplayName && rawDisplayName.trim()) return rawDisplayName.trim();
  if (folderBase && folderBase.trim()) return folderBase.trim();
  return appName || "Epic Game";
}

function scanEpicGames() {
  const found = [];
  const seen = new Set();
  const drives = getAvailableDrives();

  function addEpicEntry({ title, appName, installLocation, developer, publisher, genre, launchExe, sourceDesc }) {
    const cleanTitle = (title || "").trim();
    if (!cleanTitle) return;
    if (installLocation && !fs.existsSync(installLocation)) return;

    const normTitle = cleanTitle.toLowerCase();
    if (seen.has(normTitle)) return;
    seen.add(normTitle);

    const safeAppName = (appName || "").trim();
    const uri = safeAppName
      ? `com.epicgames.launcher://apps/${encodeURIComponent(safeAppName)}?action=launch&silent=true`
      : (launchExe || installLocation || "");

    found.push({
      id: `epic-${safeAppName || crypto.createHash("md5").update(normTitle).digest("hex").slice(0, 8)}`,
      title: cleanTitle,
      platform: "Epic Games",
      installed: true,
      developer: developer || "Epic Games",
      publisher: publisher || "Epic Games Store",
      genre: genre || "PC Game",
      uri,
      exePath: launchExe || "",
      installDir: installLocation || "",
      description: sourceDesc || "Juego instalado vía Epic Games Store."
    });
  }

  const launcherDatCandidates = new Set([
    "C:\\ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat",
    path.join(os.homedir(), "AppData\\Local\\EpicGamesLauncher\\Saved\\Data\\LauncherInstalled.dat")
  ]);
  for (const drive of drives) {
    launcherDatCandidates.add(path.join(drive, "ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat"));
  }

  for (const datPath of launcherDatCandidates) {
    if (!fs.existsSync(datPath)) continue;
    try {
      const rawDat = fs.readFileSync(datPath, "utf8");
      const parsed = JSON.parse(rawDat);
      const list = Array.isArray(parsed?.InstallationList) ? parsed.InstallationList : [];
      for (const item of list) {
        const installLocation = item.InstallLocation ? path.normalize(item.InstallLocation) : "";
        const appName = item.AppName || "";
        const friendlyTitle = inferFriendlyEpicTitle(appName, "", installLocation);
        addEpicEntry({
          title: friendlyTitle,
          appName,
          installLocation,
          sourceDesc: `Detectado en LauncherInstalled.dat (${installLocation || "Epic Games"}).`
        });
      }
    } catch {}
  }

  const manifestDirs = new Set([
    "C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests",
    path.join(os.homedir(), "AppData\\Local\\EpicGamesLauncher\\Data\\Manifests")
  ]);
  for (const drive of drives) {
    manifestDirs.add(path.join(drive, "ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests"));
  }

  for (const dir of manifestDirs) {
    if (!fs.existsSync(dir)) continue;
    let items = [];
    try {
      items = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(".item"));
    } catch {
      continue;
    }

    for (const itemFile of items) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, itemFile), "utf8"));
        const installLocation = data.InstallLocation ? path.normalize(data.InstallLocation) : "";
        const appName = data.AppName || "";
        const title = inferFriendlyEpicTitle(appName, data.DisplayName || "", installLocation);
        const launchExe = data.LaunchExecutable && installLocation
          ? path.join(installLocation, data.LaunchExecutable)
          : "";

        addEpicEntry({
          title,
          appName,
          installLocation,
          developer: data.Developer,
          publisher: data.Publisher,
          launchExe,
          sourceDesc: `Juego instalado vía Epic Games Store (${installLocation || dir}).`
        });
      } catch {}
    }
  }

  const knownGamePatterns = [
    { regex: /fortnite/i, title: "Fortnite", appName: "Fortnite", genre: "Battle Royale" },
    { regex: /(\bfc[\s_-]*26\b|\bfc26\b|\bfc[\s_-]*2026\b)/i, title: "EA SPORTS FC 26", appName: "FC26", genre: "Sports" }
  ];

  const rootCandidates = new Set();
  for (const drive of drives) {
    rootCandidates.add(drive);
    try {
      const topEntries = fs.readdirSync(drive, { withFileTypes: true });
      for (const top of topEntries) {
        if (!top.isDirectory()) continue;
        if (/^(windows|\$recycle\.bin|system volume information|perflogs|recovery|boot|appdata)$/i.test(top.name)) {
          continue;
        }
        rootCandidates.add(path.join(drive, top.name));
      }
    } catch {}
  }

  for (const root of rootCandidates) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(root, entry.name);

      for (const pat of knownGamePatterns) {
        if (pat.regex.test(entry.name) && isNonEmptyDir(fullPath)) {
          addEpicEntry({
            title: pat.title,
            appName: pat.appName,
            installLocation: fullPath,
            developer: pat.title.includes("FC") ? "EA Sports" : "Epic Games",
            publisher: pat.title.includes("FC") ? "Electronic Arts" : "Epic Games",
            genre: pat.genre,
            sourceDesc: `Detectado en disco (${fullPath}).`
          });
        }
      }
    }
  }

  return found;
}

function scanRiotGames() {
  const found = [];
  const drives = getAvailableDrives();
  const riotInstallFile = "C:\\ProgramData\\Riot Games\\RiotClientInstalls.json";
  const riotClientExe = findRiotClientExe(drives);

  const knownRiotTitles = [
    {
      key: "valorant",
      title: "VALORANT",
      product: "valorant",
      exes: ["VALORANT.exe", "VALORANT-Win64-Shipping.exe"]
    },
    {
      key: "league of legends",
      title: "League of Legends",
      product: "league_of_legends",
      exes: ["LeagueClient.exe", "League of Legends.exe"]
    },
    {
      key: "legends of runeterra",
      title: "Legends of Runeterra",
      product: "bacon",
      exes: ["LoR.exe"]
    },
    {
      key: "2xko",
      title: "2XKO",
      product: "lion",
      exes: ["2XKO.exe", "Lion.exe"]
    }
  ];

  const searchRoots = new Set(["C:\\Riot Games"]);
  for (const drive of drives) {
    searchRoots.add(path.join(drive, "Riot Games"));
    searchRoots.add(path.join(drive, "Games\\Riot Games"));
    searchRoots.add(path.join(drive, "Juegos\\Riot Games"));
  }

  if (fs.existsSync(riotInstallFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(riotInstallFile, "utf8"));
      const clientPath = raw.rc_live || raw.rc_default || "";
      if (clientPath) {
        searchRoots.add(path.dirname(path.dirname(clientPath)));
      }
      if (raw.associated_client && typeof raw.associated_client === "object") {
        for (const p of Object.keys(raw.associated_client)) {
          if (p) {
            searchRoots.add(path.dirname(p));
            searchRoots.add(path.dirname(path.dirname(p)));
          }
        }
      }
    } catch {}
  }

  const detectedTitles = new Set();

  for (const root of searchRoots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folderName = entry.name.toLowerCase();
      if (folderName === "riot client") continue;

      const fullDir = path.join(root, entry.name);
      if (!isNonEmptyDir(fullDir)) continue;

      for (const item of knownRiotTitles) {
        if (folderName.includes(item.key) && !detectedTitles.has(item.title)) {
          detectedTitles.add(item.title);
          const gameExe = findExecutableInTree(fullDir, item.exes, 4);
          const launchTarget = riotClientExe || gameExe || fullDir;

          found.push({
            id: `riot-${item.key.replace(/\s+/g, "-")}`,
            title: item.title,
            platform: "Riot",
            riotProduct: item.product,
            riotClientExe,
            exePath: gameExe || "",
            installed: true,
            developer: "Riot Games",
            publisher: "Riot Games",
            genre: "Multiplayer",
            uri: launchTarget,
            installDir: fullDir,
            description: `Título de Riot Games detectado en ${fullDir}.`
          });
        }
      }
    }
  }

  return found;
}

async function scanUbisoftGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher\\Installs");
  const idMatches = [...regOut.matchAll(/Installs\\(\d+)/gi)];

  for (const m of idMatches) {
    const gameId = m[1];
    const blockStart = regOut.indexOf(m[0]);
    const block = regOut.slice(blockStart, blockStart + 600);
    const dirMatch = block.match(/InstallDir\s+REG_SZ\s+(.+)/i);
    if (!dirMatch) continue;
    const installDir = path.normalize(dirMatch[1].trim());
    if (!fs.existsSync(installDir)) continue;

    const title = path.basename(installDir);
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `ubisoft-${gameId}`,
      title,
      platform: "Ubisoft",
      installed: true,
      developer: "Ubisoft",
      publisher: "Ubisoft Connect",
      genre: "PC Game",
      uri: `uplay://launch/${gameId}/0`,
      installDir,
      description: `Juego de Ubisoft Connect detectado en ${installDir}.`
    });
  }

  return found;
}

async function scanBattleNetGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall");
  const blocks = regOut.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    if (!/Blizzard Entertainment/i.test(block)) continue;
    const nameMatch = block.match(/DisplayName\s+REG_SZ\s+(.+)/i);
    const locMatch = block.match(/InstallLocation\s+REG_SZ\s+(.+)/i);
    if (!nameMatch) continue;
    const title = nameMatch[1].trim();
    const installDir = locMatch ? path.normalize(locMatch[1].trim()) : "";
    if (installDir && !fs.existsSync(installDir)) continue;
    if (/Battle\.net/i.test(title) && !/World of Warcraft|Overwatch|Diablo|Starcraft|Hearthstone|Call of Duty/i.test(title)) {
      continue;
    }
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `bnet-${crypto.createHash("md5").update(key).digest("hex").slice(0, 8)}`,
      title,
      platform: "Battle.net",
      installed: true,
      developer: "Blizzard Entertainment",
      publisher: "Battle.net",
      genre: "PC Game",
      uri: installDir ? path.join(installDir, `${title}.exe`) : "battlenet://",
      installDir,
      description: "Juego de Battle.net detectado en el sistema."
    });
  }

  return found;
}

async function scanEaGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\EA Games");
  const subkeys = [...regOut.matchAll(/EA Games\\([^\r\n]+)/gi)];

  for (const m of subkeys) {
    const rawName = m[1].trim();
    if (!rawName || rawName.includes("\\")) continue;
    const blockStart = regOut.indexOf(m[0]);
    const block = regOut.slice(blockStart, blockStart + 600);
    const dirMatch = block.match(/Install Dir\s+REG_SZ\s+(.+)/i);
    const installDir = dirMatch ? path.normalize(dirMatch[1].trim()) : "";
    if (installDir && !fs.existsSync(installDir)) continue;
    const key = rawName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `ea-${crypto.createHash("md5").update(key).digest("hex").slice(0, 8)}`,
      title: rawName,
      platform: "EA",
      installed: true,
      developer: "Electronic Arts",
      publisher: "EA App",
      genre: "PC Game",
      uri: installDir || "origin2://",
      installDir,
      description: `Juego de EA App detectado en ${installDir || "el equipo"}.`
    });
  }

  return found;
}

async function scanAllGames() {
  const [ubisoft, bnet, ea] = await Promise.all([
    scanUbisoftGames(),
    scanBattleNetGames(),
    scanEaGames()
  ]);

  const steam = scanSteamGames();
  const epic = scanEpicGames();
  const riot = scanRiotGames();

  console.log(
    `[Vortex Scan] Drives=${getAvailableDrives().join(",")} | Steam=${steam.length}, Epic=${epic.length}, Riot=${riot.length}, Ubisoft=${ubisoft.length}, BNet=${bnet.length}, EA=${ea.length}`
  );

  const merged = [...steam, ...epic, ...riot, ...ubisoft, ...bnet, ...ea];
  const uniqueById = new Map();
  for (const g of merged) {
    if (!uniqueById.has(g.id)) uniqueById.set(g.id, g);
  }
  return Array.from(uniqueById.values());
}

function checkLaunchersStatus() {
  const drives = getAvailableDrives();
  const hasSteam = extractSteamLibraryPaths().length > 0;
  const hasEpic =
    drives.some(d => fs.existsSync(path.join(d, "ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests"))) ||
    drives.some(d => fs.existsSync(path.join(d, "ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat")));
  const hasRiot = Boolean(findRiotClientExe(drives)) || fs.existsSync("C:\\ProgramData\\Riot Games\\RiotClientInstalls.json") || drives.some(d => fs.existsSync(path.join(d, "Riot Games")));
  const hasUbisoft = drives.some(d => fs.existsSync(path.join(d, "Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher")));
  const hasBattleNet = drives.some(d => fs.existsSync(path.join(d, "Program Files (x86)\\Battle.net")));
  const hasEa = drives.some(d => fs.existsSync(path.join(d, "Program Files\\Electronic Arts\\EA Desktop\\EA Desktop")));

  return {
    Steam: hasSteam,
    "Epic Games": hasEpic,
    Riot: hasRiot,
    Ubisoft: hasUbisoft,
    "Battle.net": hasBattleNet,
    EA: hasEa
  };
}

function getSteamAccounts() {
  const libs = extractSteamLibraryPaths();
  for (const lib of libs) {
    const loginUsersPath = path.join(lib, "config", "loginusers.vdf");
    if (!fs.existsSync(loginUsersPath)) continue;

    try {
      const content = fs.readFileSync(loginUsersPath, "utf8");
      const accounts = [];
      const userBlocks = [...content.matchAll(/"(\d{17})"\s*\{([\s\S]*?)\n\t\}/g)];
      for (const blk of userBlocks) {
        const steamId64 = blk[1];
        const body = blk[2];
        const accName = (body.match(/"AccountName"\s+"([^"]*)"/i) || [])[1] || steamId64;
        const personaName = (body.match(/"PersonaName"\s+"([^"]*)"/i) || [])[1] || accName;
        const mostRecent = (body.match(/"mostrecent"\s+"(\d+)"/i) || [])[1] === "1";
        accounts.push({ steamId64, accountName: accName, personaName, mostRecent });
      }
      return { ok: true, accounts };
    } catch (err) {
      return { ok: false, error: err.message, accounts: [] };
    }
  }
  return { ok: false, error: "No se encontró loginusers.vdf", accounts: [] };
}

function switchSteamAccount(accountName) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve({ ok: false, error: "Solo disponible en Windows" });
    const libs = extractSteamLibraryPaths();
    const steamExe = libs.map(l => path.join(l, "steam.exe")).find(p => fs.existsSync(p));
    if (!steamExe) return resolve({ ok: false, error: "No se encontró steam.exe" });

    exec("taskkill /F /IM steam.exe", { windowsHide: true }, () => {
      setTimeout(() => {
        try {
          const child = spawn(steamExe, ["-login", accountName], {
            detached: true,
            stdio: "ignore"
          });
          child.unref();
          resolve({ ok: true });
        } catch (err) {
          resolve({ ok: false, error: err.message });
        }
      }, 900);
    });
  });
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https.get(url, { headers: { "User-Agent": "VortexLauncher/1.0" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlink(destPath, () => {});
        return resolve(downloadFile(res.headers.location, destPath));
      }
      if (res.statusCode !== 200) {
        file.close();
        fs.unlink(destPath, () => {});
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve(destPath)));
    }).on("error", (err) => {
      file.close();
      fs.unlink(destPath, () => {});
      reject(err);
    });
  });
}

function sgdbRequest(endpointPath, apiKey) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "www.steamgriddb.com",
      path: `/api/v2${endpointPath}`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "VortexLauncher/1.0"
      }
    };
    https.get(options, (res) => {
      let body = "";
      res.on("data", chunk => (body += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          if (!json.success) return reject(new Error(json.errors?.[0] || "SteamGridDB error"));
          resolve(json.data || []);
        } catch (e) {
          reject(e);
        }
      });
    }).on("error", reject);
  });
}

async function downloadFirstWorkingUrl(items, destPath) {
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    const targetUrl = item?.url || item?.thumb;
    if (!targetUrl) continue;
    try {
      await downloadFile(targetUrl, destPath);
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        return item;
      }
    } catch {}
  }
  return null;
}

async function fetchArtwork({ title, steamAppId, apiKey, forceRefresh = false }) {
  const safeKey = crypto.createHash("md5").update(`${title}::${steamAppId || ""}`).digest("hex");
  const localCover = path.join(ARTWORK_CACHE_DIR, `${safeKey}_cover.jpg`);
  const localHero = path.join(ARTWORK_CACHE_DIR, `${safeKey}_hero.jpg`);

  if (!forceRefresh && fs.existsSync(localCover) && fs.statSync(localCover).size > 0) {
    return {
      cover: `file://${localCover.replace(/\\/g, "/")}`,
      hero: fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
      animatedCover: false,
      animatedHero: false
    };
  }

  const effectiveKey = resolveSgdbKey(apiKey);
  if (effectiveKey) {
    try {
      const gamesFound = await sgdbRequest(`/search/autocomplete/${encodeURIComponent(title)}`, effectiveKey);
      if (gamesFound.length > 0) {
        const sgdbGameId = gamesFound[0].id;
        let grids = await sgdbRequest(`/grids/game/${sgdbGameId}?dimensions=600x900`, effectiveKey);
        if (!grids.length) {
          grids = await sgdbRequest(`/grids/game/${sgdbGameId}`, effectiveKey);
        }
        const heroes = await sgdbRequest(`/heroes/game/${sgdbGameId}`, effectiveKey);

        const chosenGrid = await downloadFirstWorkingUrl(grids.slice(0, 6), localCover);
        const chosenHero = await downloadFirstWorkingUrl(heroes.slice(0, 5), localHero);

        if (chosenGrid && fs.existsSync(localCover)) {
          return {
            cover: `file://${localCover.replace(/\\/g, "/")}`,
            hero: chosenHero && fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
            animatedCover: chosenGrid?.mime === "image/webp" || chosenGrid?.mime === "image/gif",
            animatedHero: chosenHero?.mime === "image/webp" || chosenHero?.mime === "image/gif"
          };
        }
      }
    } catch (err) {
      console.warn(`[SteamGridDB] Error para "${title}":`, err.message);
    }
  } else {
    console.warn(`[SteamGridDB] Sin API Key disponible para "${title}".`);
  }

  if (steamAppId && /^\d+$/.test(String(steamAppId))) {
    const cdnCover = `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/library_600x900_2x.jpg`;
    const cdnHero = `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/library_hero.jpg`;
    try {
      await downloadFile(cdnCover, localCover);
      try { await downloadFile(cdnHero, localHero); } catch {}
      if (fs.existsSync(localCover)) {
        return {
          cover: `file://${localCover.replace(/\\/g, "/")}`,
          hero: fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
          animatedCover: false,
          animatedHero: false
        };
      }
    } catch {}
  }

  return null;
}

async function listArtworkOptions({ title, steamAppId, apiKey }) {
  const effectiveKey = resolveSgdbKey(apiKey);
  if (!effectiveKey) {
    return { ok: false, error: "Configura tu SteamGridDB API Key en Settings → Game Metadata." };
  }
  try {
    const gamesFound = await sgdbRequest(`/search/autocomplete/${encodeURIComponent(title)}`, effectiveKey);
    if (!gamesFound.length) {
      return { ok: false, error: "No se encontró el juego en SteamGridDB." };
    }
    const gameMatch = gamesFound[0];
    const [grids, heroes] = await Promise.all([
      sgdbRequest(`/grids/game/${gameMatch.id}`, effectiveKey),
      sgdbRequest(`/heroes/game/${gameMatch.id}`, effectiveKey)
    ]);

    return {
      ok: true,
      sgdbGameName: gameMatch.name,
      covers: grids.slice(0, 24).map(g => ({
        url: g.url,
        thumb: g.thumb || g.url,
        animated: g.mime === "image/webp" || g.mime === "image/gif"
      })),
      heroes: heroes.slice(0, 16).map(h => ({
        url: h.url,
        thumb: h.thumb || h.url,
        animated: h.mime === "image/webp" || h.mime === "image/gif"
      }))
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function applyArtworkChoice({ title, kind, url }) {
  try {
    const safeKey = crypto.createHash("md5").update(`${title}::`).digest("hex");
    const targetFile = path.join(
      ARTWORK_CACHE_DIR,
      kind === "hero" ? `${safeKey}_hero.jpg` : `${safeKey}_cover.jpg`
    );
    await downloadFile(url, targetFile);
    const coverPath = path.join(ARTWORK_CACHE_DIR, `${safeKey}_cover.jpg`);
    const heroPath = path.join(ARTWORK_CACHE_DIR, `${safeKey}_hero.jpg`);

    return {
      ok: true,
      cover: fs.existsSync(coverPath) ? `file://${coverPath.replace(/\\/g, "/")}` : `file://${targetFile.replace(/\\/g, "/")}`,
      hero: fs.existsSync(heroPath) ? `file://${heroPath.replace(/\\/g, "/")}` : `file://${targetFile.replace(/\\/g, "/")}`,
      animatedCover: false,
      animatedHero: false
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function openTarget(target, game = {}) {
  const raw = (target || "").trim();
  if (!raw) throw new Error("URI o ejecutable vacío");

  const isCustomProtocol = /^[a-z0-9+.-]+:\/\//i.test(raw) && !/^[a-z]:\\/i.test(raw);
  if (isCustomProtocol) {
    await shell.openExternal(raw);
    return;
  }

  const riotClient = game.riotClientExe && fs.existsSync(game.riotClientExe)
    ? game.riotClientExe
    : findRiotClientExe();

  if (game.platform === "Riot" && riotClient && game.riotProduct) {
    const child = spawn(
      riotClient,
      [`--launch-product=${game.riotProduct}`, "--launch-patchline=live"],
      { detached: true, stdio: "ignore", cwd: path.dirname(riotClient) }
    );
    child.unref();
    return;
  }

  if (raw.toLowerCase().endsWith(".exe") && fs.existsSync(raw)) {
    const child = spawn(raw, [], {
      detached: true,
      stdio: "ignore",
      cwd: path.dirname(raw)
    });
    child.unref();
    return;
  }

  const openRes = await shell.openPath(raw);
  if (openRes) {
    throw new Error(openRes);
  }
}

ipcMain.handle("send-verification-email", async (_e, payload = {}) => {
  const { to, name, code, subject, text } = payload || {};
  if (!to || !String(to).includes("@")) {
    return { ok: false, error: "Correo de destino inválido." };
  }

  if (!VERIFICATION_MAIL_ENDPOINT) {
    return {
      ok: false,
      error: "El servicio de envío de correos no está configurado en el servidor."
    };
  }

  try {
    const headers = { "Content-Type": "application/json" };
    if (VERIFICATION_MAIL_TOKEN) {
      headers.Authorization = `Bearer ${VERIFICATION_MAIL_TOKEN}`;
    }

    const resp = await fetch(VERIFICATION_MAIL_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({ to, name, code, subject, text })
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      return {
        ok: false,
        error: errBody || `Error del servicio de correo (HTTP ${resp.status}).`
      };
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || "No se pudo conectar con el servicio de correo."
    };
  }
});

ipcMain.handle("load-settings", () => loadSettings());
ipcMain.handle("save-settings", (_e, data) => saveSettings(data));
ipcMain.handle("scan-games", () => scanAllGames());
ipcMain.handle("check-launchers-status", () => checkLaunchersStatus());
ipcMain.handle("get-steam-accounts", () => getSteamAccounts());
ipcMain.handle("switch-steam-account", (_e, accName) => switchSteamAccount(accName));
ipcMain.handle("fetch-artwork", (_e, payload) => fetchArtwork(payload));
ipcMain.handle("list-artwork-options", (_e, payload) => listArtworkOptions(payload));
ipcMain.handle("apply-artwork-choice", (_e, payload) => applyArtworkChoice(payload));
ipcMain.handle("minimize-external-launchers", () => minimizeExternalLaunchers());

ipcMain.handle("check-for-updates", async () => {
  if (!app.isPackaged) {
    return { ok: false, message: "Solo disponible en la aplicación empaquetada." };
  }
  try {
    const res = await autoUpdater.checkForUpdates();
    return { ok: true, version: res?.updateInfo?.version || null };
  } catch (err) {
    return { ok: false, message: err?.message || "Error al comprobar actualizaciones" };
  }
});

ipcMain.handle("install-update-now", () => {
  if (!app.isPackaged) return { ok: false };
  autoUpdater.quitAndInstall();
  return { ok: true };
});

ipcMain.handle("launch-game", async (_e, game, opts = {}) => {
  try {
    const target = game?.uri || game?.exePath || game?.installDir;
    if (!target) return { ok: false, error: "URI o ejecutable vacío" };

    if (opts.minimizeLauncher && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize();
    }

    await openTarget(target, game);

    if (opts.minimizeClients !== false) {
      setTimeout(() => {
        minimizeExternalLaunchers().catch(() => {});
      }, 2200);
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("open-folder", async (_e, folderPath) => {
  if (!folderPath || !fs.existsSync(folderPath)) return false;
  const res = await shell.openPath(folderPath);
  return res === "";
});

ipcMain.handle("window-control", (_e, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === "minimize") mainWindow.minimize();
  else if (action === "maximize") {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === "close") mainWindow.close();
});const { app, BrowserWindow, ipcMain, shell } = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { exec, execFile, execFileSync, spawn } = require("child_process");
const crypto = require("crypto");
const https = require("https");

// Identificador de aplicación en Windows para barra de tareas y accesos directos
if (process.platform === "win32") {
  app.setAppUserModelId("com.botliq.vortex");
}

// Pon aquí tu API key fija de SteamGridDB si quieres respaldo automático sin configurar nada
const DEFAULT_SGDB_API_KEY = "ac681936423ed6df0ecb7519d82c194d";

// Configura aquí tu endpoint HTTP de envío de correos si el envío se hace desde un servidor/API externo
const VERIFICATION_MAIL_ENDPOINT = process.env.VORTEX_MAIL_ENDPOINT || "";
const VERIFICATION_MAIL_TOKEN = process.env.VORTEX_MAIL_TOKEN || "";

let mainWindow = null;

const USER_DATA_DIR = app.getPath("userData");
const SETTINGS_FILE = path.join(USER_DATA_DIR, "vortex-settings.json");
const ARTWORK_CACHE_DIR = path.join(USER_DATA_DIR, "artwork-cache");
fs.mkdirSync(ARTWORK_CACHE_DIR, { recursive: true });

function resolveAppIconPath() {
  const icoPath = path.join(__dirname, "assets", "icons", "vortex.ico");
  const buildIcoPath = path.join(__dirname, "build", "icon.ico");
  const pngPath = path.join(__dirname, "assets", "icons", "vortex.png");

  if (fs.existsSync(icoPath)) return icoPath;
  if (fs.existsSync(buildIcoPath)) return buildIcoPath;
  if (fs.existsSync(pngPath)) return pngPath;
  return undefined;
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    }
  } catch (err) {
    console.error("Error leyendo settings:", err);
  }
  return {};
}

function saveSettings(data) {
  try {
    const current = loadSettings();
    const merged = {
      ...current,
      ...(data || {}),
      enabledPlatforms: {
        ...(current.enabledPlatforms || {}),
        ...((data && data.enabledPlatforms) || {})
      },
      general: {
        ...(current.general || {}),
        ...((data && data.general) || {})
      },
      metadataSettings: {
        ...(current.metadataSettings || {}),
        ...((data && data.metadataSettings) || {})
      }
    };
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), "utf8");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function resolveSgdbKey(apiKey) {
  const fromCaller = (apiKey || "").trim();
  if (fromCaller) return fromCaller;

  const settings = loadSettings();
  const fromSettings = (
    settings?.steamGridDbApiKey ||
    settings?.sgdbApiKey ||
    settings?.apiKey ||
    ""
  ).trim();
  if (fromSettings) return fromSettings;

  return (DEFAULT_SGDB_API_KEY || "").trim();
}

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("update-status", payload);
  }
}

function setupAutoUpdater() {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus({
      status: "available",
      version: info?.version || null
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    sendUpdateStatus({
      status: "not-available",
      version: info?.version || null
    });
  });

  autoUpdater.on("download-progress", (progressObj) => {
    sendUpdateStatus({
      status: "downloading",
      percent: Math.round(progressObj?.percent || 0)
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus({
      status: "downloaded",
      version: info?.version || null
    });
  });

  autoUpdater.on("error", (err) => {
    sendUpdateStatus({
      status: "error",
      message: err?.message || "Error comprobando actualizaciones"
    });
  });

  autoUpdater.checkForUpdatesAndNotify().catch(() => {});
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 840,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    backgroundColor: "#090a0d",
    icon: resolveAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
}

app.whenReady().then(() => {
  createWindow();
  setupAutoUpdater();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      setupAutoUpdater();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function getAvailableDrives() {
  if (process.platform !== "win32") return [os.homedir()];

  const detected = new Set();
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-PSDrive -PSProvider FileSystem | Select-Object -ExpandProperty Name"],
      { windowsHide: true, encoding: "utf8", timeout: 4000 }
    );
    for (const line of out.split(/\r?\n/)) {
      const letter = line.trim().toUpperCase();
      if (/^[A-Z]$/.test(letter)) {
        const root = `${letter}:\\`;
        if (fs.existsSync(root)) detected.add(root);
      }
    }
  } catch {}

  if (detected.size === 0) {
    for (let code = 67; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (fs.existsSync(drive)) detected.add(drive);
    }
  }

  return Array.from(detected);
}

function execRegQuery(regKey) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve("");
    exec(`reg query "${regKey}" /s`, { windowsHide: true, maxBuffer: 1024 * 1024 * 8 }, (err, stdout) => {
      if (err || !stdout) return resolve("");
      resolve(stdout);
    });
  });
}

function minimizeExternalLaunchers() {
  if (process.platform !== "win32") return Promise.resolve({ ok: false });

  const psScript = `
$targets = @('steam','EpicGamesLauncher','RiotClientServices','Riot Client','EADesktop','upc','upc_cr','Battle.net')
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinApi {
  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
foreach ($name in $targets) {
  Get-Process -Name $name -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.MainWindowHandle -ne 0) {
      [WinApi]::ShowWindowAsync($_.MainWindowHandle, 6) | Out-Null
    }
  }
}
`;

  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { windowsHide: true, timeout: 5000 },
      (err) => {
        if (err) return resolve({ ok: false, error: err.message });
        resolve({ ok: true });
      }
    );
  });
}

function extractSteamLibraryPaths() {
  const libs = new Set();
  const candidates = [
    "C:\\Program Files (x86)\\Steam",
    "C:\\Program Files\\Steam",
    path.join(os.homedir(), "AppData\\Local\\Steam")
  ];

  for (const drive of getAvailableDrives()) {
    candidates.push(path.join(drive, "Steam"));
    candidates.push(path.join(drive, "SteamLibrary"));
    candidates.push(path.join(drive, "Games\\Steam"));
    candidates.push(path.join(drive, "Program Files (x86)\\Steam"));
    candidates.push(path.join(drive, "Program Files\\Steam"));
  }

  for (const base of candidates) {
    const vdfPath = path.join(base, "steamapps", "libraryfolders.vdf");
    if (fs.existsSync(base)) libs.add(path.normalize(base));
    if (fs.existsSync(vdfPath)) {
      try {
        const raw = fs.readFileSync(vdfPath, "utf8");
        const pathMatches = [...raw.matchAll(/"path"\s+"([^"]+)"/gi)];
        for (const m of pathMatches) {
          const cleanPath = path.normalize(m[1].replace(/\\\\/g, "\\"));
          if (fs.existsSync(cleanPath)) libs.add(cleanPath);
        }
      } catch {}
    }
  }

  return Array.from(libs);
}

function scanSteamGames() {
  const found = [];
  const seenIds = new Set();
  const libraries = extractSteamLibraryPaths();

  for (const lib of libraries) {
    const steamappsDir = path.join(lib, "steamapps");
    if (!fs.existsSync(steamappsDir)) continue;

    let files = [];
    try {
      files = fs.readdirSync(steamappsDir).filter(f => /^appmanifest_\d+\.acf$/i.test(f));
    } catch {
      continue;
    }

    for (const file of files) {
      const fullPath = path.join(steamappsDir, file);
      try {
        const content = fs.readFileSync(fullPath, "utf8");
        const appIdMatch = content.match(/"appid"\s+"(\d+)"/i);
        const nameMatch = content.match(/"name"\s+"([^"]+)"/i);
        const installDirMatch = content.match(/"installdir"\s+"([^"]+)"/i);

        const appId = appIdMatch ? appIdMatch[1] : file.replace(/\D/g, "");
        const title = nameMatch ? nameMatch[1] : `Steam App ${appId}`;
        const installFolder = installDirMatch ? installDirMatch[1] : "";
        const fullGameDir = installFolder ? path.join(steamappsDir, "common", installFolder) : steamappsDir;

        if (!appId || seenIds.has(appId)) continue;
        if (/^steamworks common redistributables$/i.test(title)) continue;

        seenIds.add(appId);
        found.push({
          id: `steam-${appId}`,
          steamAppId: appId,
          title,
          platform: "Steam",
          installed: true,
          developer: "Steam",
          publisher: "Steam",
          genre: "PC Game",
          uri: `steam://rungameid/${appId}`,
          installDir: fullGameDir,
          description: `Juego instalado en biblioteca de Steam (${lib}).`
        });
      } catch {}
    }
  }

  return found;
}

function isNonEmptyDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  try {
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function findExecutableInTree(rootDir, preferredNames = [], maxDepth = 4) {
  if (!rootDir || !fs.existsSync(rootDir)) return "";
  const lowerPrefs = preferredNames.map(n => n.toLowerCase());
  let fallbackExe = "";

  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    if (depth > maxDepth) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && /\.exe$/i.test(entry.name)) {
        const lowerName = entry.name.toLowerCase();
        if (lowerPrefs.includes(lowerName)) {
          return full;
        }
        if (!fallbackExe && !/(unins|crash|setup|redist|vc_|eac|battleye|bootstrap|helper)/i.test(lowerName)) {
          fallbackExe = full;
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }

  return fallbackExe;
}

function findRiotClientExe(drives = getAvailableDrives()) {
  const candidates = new Set([
    "C:\\Riot Games\\Riot Client\\RiotClientServices.exe",
    "C:\\Riot Games\\Riot Client\\Riot Client.exe"
  ]);

  for (const d of drives) {
    candidates.add(path.join(d, "Riot Games\\Riot Client\\RiotClientServices.exe"));
    candidates.add(path.join(d, "Riot Games\\Riot Client\\Riot Client.exe"));
    candidates.add(path.join(d, "Games\\Riot Games\\Riot Client\\RiotClientServices.exe"));
  }

  const riotInstallFile = "C:\\ProgramData\\Riot Games\\RiotClientInstalls.json";
  if (fs.existsSync(riotInstallFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(riotInstallFile, "utf8"));
      for (const p of [raw.rc_live, raw.rc_default]) {
        if (p && fs.existsSync(p)) candidates.add(path.normalize(p));
      }
    } catch {}
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "";
}

function inferFriendlyEpicTitle(appName, rawDisplayName, installLocation) {
  const folderBase = installLocation ? path.basename(installLocation) : "";
  const combined = `${appName || ""} ${rawDisplayName || ""} ${folderBase}`.toLowerCase();

  if (combined.includes("fortnite")) return "Fortnite";
  if (/\bfc[\s_-]*26\b/.test(combined) || combined.includes("fc26")) return "EA SPORTS FC 26";
  if (rawDisplayName && rawDisplayName.trim()) return rawDisplayName.trim();
  if (folderBase && folderBase.trim()) return folderBase.trim();
  return appName || "Epic Game";
}

function scanEpicGames() {
  const found = [];
  const seen = new Set();
  const drives = getAvailableDrives();

  function addEpicEntry({ title, appName, installLocation, developer, publisher, genre, launchExe, sourceDesc }) {
    const cleanTitle = (title || "").trim();
    if (!cleanTitle) return;
    if (installLocation && !fs.existsSync(installLocation)) return;

    const normTitle = cleanTitle.toLowerCase();
    if (seen.has(normTitle)) return;
    seen.add(normTitle);

    const safeAppName = (appName || "").trim();
    const uri = safeAppName
      ? `com.epicgames.launcher://apps/${encodeURIComponent(safeAppName)}?action=launch&silent=true`
      : (launchExe || installLocation || "");

    found.push({
      id: `epic-${safeAppName || crypto.createHash("md5").update(normTitle).digest("hex").slice(0, 8)}`,
      title: cleanTitle,
      platform: "Epic Games",
      installed: true,
      developer: developer || "Epic Games",
      publisher: publisher || "Epic Games Store",
      genre: genre || "PC Game",
      uri,
      exePath: launchExe || "",
      installDir: installLocation || "",
      description: sourceDesc || "Juego instalado vía Epic Games Store."
    });
  }

  const launcherDatCandidates = new Set([
    "C:\\ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat",
    path.join(os.homedir(), "AppData\\Local\\EpicGamesLauncher\\Saved\\Data\\LauncherInstalled.dat")
  ]);
  for (const drive of drives) {
    launcherDatCandidates.add(path.join(drive, "ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat"));
  }

  for (const datPath of launcherDatCandidates) {
    if (!fs.existsSync(datPath)) continue;
    try {
      const rawDat = fs.readFileSync(datPath, "utf8");
      const parsed = JSON.parse(rawDat);
      const list = Array.isArray(parsed?.InstallationList) ? parsed.InstallationList : [];
      for (const item of list) {
        const installLocation = item.InstallLocation ? path.normalize(item.InstallLocation) : "";
        const appName = item.AppName || "";
        const friendlyTitle = inferFriendlyEpicTitle(appName, "", installLocation);
        addEpicEntry({
          title: friendlyTitle,
          appName,
          installLocation,
          sourceDesc: `Detectado en LauncherInstalled.dat (${installLocation || "Epic Games"}).`
        });
      }
    } catch {}
  }

  const manifestDirs = new Set([
    "C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests",
    path.join(os.homedir(), "AppData\\Local\\EpicGamesLauncher\\Data\\Manifests")
  ]);
  for (const drive of drives) {
    manifestDirs.add(path.join(drive, "ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests"));
  }

  for (const dir of manifestDirs) {
    if (!fs.existsSync(dir)) continue;
    let items = [];
    try {
      items = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(".item"));
    } catch {
      continue;
    }

    for (const itemFile of items) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, itemFile), "utf8"));
        const installLocation = data.InstallLocation ? path.normalize(data.InstallLocation) : "";
        const appName = data.AppName || "";
        const title = inferFriendlyEpicTitle(appName, data.DisplayName || "", installLocation);
        const launchExe = data.LaunchExecutable && installLocation
          ? path.join(installLocation, data.LaunchExecutable)
          : "";

        addEpicEntry({
          title,
          appName,
          installLocation,
          developer: data.Developer,
          publisher: data.Publisher,
          launchExe,
          sourceDesc: `Juego instalado vía Epic Games Store (${installLocation || dir}).`
        });
      } catch {}
    }
  }

  const knownGamePatterns = [
    { regex: /fortnite/i, title: "Fortnite", appName: "Fortnite", genre: "Battle Royale" },
    { regex: /(\bfc[\s_-]*26\b|\bfc26\b|\bfc[\s_-]*2026\b)/i, title: "EA SPORTS FC 26", appName: "FC26", genre: "Sports" }
  ];

  const rootCandidates = new Set();
  for (const drive of drives) {
    rootCandidates.add(drive);
    try {
      const topEntries = fs.readdirSync(drive, { withFileTypes: true });
      for (const top of topEntries) {
        if (!top.isDirectory()) continue;
        if (/^(windows|\$recycle\.bin|system volume information|perflogs|recovery|boot|appdata)$/i.test(top.name)) {
          continue;
        }
        rootCandidates.add(path.join(drive, top.name));
      }
    } catch {}
  }

  for (const root of rootCandidates) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(root, entry.name);

      for (const pat of knownGamePatterns) {
        if (pat.regex.test(entry.name) && isNonEmptyDir(fullPath)) {
          addEpicEntry({
            title: pat.title,
            appName: pat.appName,
            installLocation: fullPath,
            developer: pat.title.includes("FC") ? "EA Sports" : "Epic Games",
            publisher: pat.title.includes("FC") ? "Electronic Arts" : "Epic Games",
            genre: pat.genre,
            sourceDesc: `Detectado en disco (${fullPath}).`
          });
        }
      }
    }
  }

  return found;
}

function scanRiotGames() {
  const found = [];
  const drives = getAvailableDrives();
  const riotInstallFile = "C:\\ProgramData\\Riot Games\\RiotClientInstalls.json";
  const riotClientExe = findRiotClientExe(drives);

  const knownRiotTitles = [
    {
      key: "valorant",
      title: "VALORANT",
      product: "valorant",
      exes: ["VALORANT.exe", "VALORANT-Win64-Shipping.exe"]
    },
    {
      key: "league of legends",
      title: "League of Legends",
      product: "league_of_legends",
      exes: ["LeagueClient.exe", "League of Legends.exe"]
    },
    {
      key: "legends of runeterra",
      title: "Legends of Runeterra",
      product: "bacon",
      exes: ["LoR.exe"]
    },
    {
      key: "2xko",
      title: "2XKO",
      product: "lion",
      exes: ["2XKO.exe", "Lion.exe"]
    }
  ];

  const searchRoots = new Set(["C:\\Riot Games"]);
  for (const drive of drives) {
    searchRoots.add(path.join(drive, "Riot Games"));
    searchRoots.add(path.join(drive, "Games\\Riot Games"));
    searchRoots.add(path.join(drive, "Juegos\\Riot Games"));
  }

  if (fs.existsSync(riotInstallFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(riotInstallFile, "utf8"));
      const clientPath = raw.rc_live || raw.rc_default || "";
      if (clientPath) {
        searchRoots.add(path.dirname(path.dirname(clientPath)));
      }
      if (raw.associated_client && typeof raw.associated_client === "object") {
        for (const p of Object.keys(raw.associated_client)) {
          if (p) {
            searchRoots.add(path.dirname(p));
            searchRoots.add(path.dirname(path.dirname(p)));
          }
        }
      }
    } catch {}
  }

  const detectedTitles = new Set();

  for (const root of searchRoots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folderName = entry.name.toLowerCase();
      if (folderName === "riot client") continue;

      const fullDir = path.join(root, entry.name);
      if (!isNonEmptyDir(fullDir)) continue;

      for (const item of knownRiotTitles) {
        if (folderName.includes(item.key) && !detectedTitles.has(item.title)) {
          detectedTitles.add(item.title);
          const gameExe = findExecutableInTree(fullDir, item.exes, 4);
          const launchTarget = riotClientExe || gameExe || fullDir;

          found.push({
            id: `riot-${item.key.replace(/\s+/g, "-")}`,
            title: item.title,
            platform: "Riot",
            riotProduct: item.product,
            riotClientExe,
            exePath: gameExe || "",
            installed: true,
            developer: "Riot Games",
            publisher: "Riot Games",
            genre: "Multiplayer",
            uri: launchTarget,
            installDir: fullDir,
            description: `Título de Riot Games detectado en ${fullDir}.`
          });
        }
      }
    }
  }

  return found;
}

async function scanUbisoftGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher\\Installs");
  const idMatches = [...regOut.matchAll(/Installs\\(\d+)/gi)];

  for (const m of idMatches) {
    const gameId = m[1];
    const blockStart = regOut.indexOf(m[0]);
    const block = regOut.slice(blockStart, blockStart + 600);
    const dirMatch = block.match(/InstallDir\s+REG_SZ\s+(.+)/i);
    if (!dirMatch) continue;
    const installDir = path.normalize(dirMatch[1].trim());
    if (!fs.existsSync(installDir)) continue;

    const title = path.basename(installDir);
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `ubisoft-${gameId}`,
      title,
      platform: "Ubisoft",
      installed: true,
      developer: "Ubisoft",
      publisher: "Ubisoft Connect",
      genre: "PC Game",
      uri: `uplay://launch/${gameId}/0`,
      installDir,
      description: `Juego de Ubisoft Connect detectado en ${installDir}.`
    });
  }

  return found;
}

async function scanBattleNetGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall");
  const blocks = regOut.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    if (!/Blizzard Entertainment/i.test(block)) continue;
    const nameMatch = block.match(/DisplayName\s+REG_SZ\s+(.+)/i);
    const locMatch = block.match(/InstallLocation\s+REG_SZ\s+(.+)/i);
    if (!nameMatch) continue;
    const title = nameMatch[1].trim();
    const installDir = locMatch ? path.normalize(locMatch[1].trim()) : "";
    if (installDir && !fs.existsSync(installDir)) continue;
    if (/Battle\.net/i.test(title) && !/World of Warcraft|Overwatch|Diablo|Starcraft|Hearthstone|Call of Duty/i.test(title)) {
      continue;
    }
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `bnet-${crypto.createHash("md5").update(key).digest("hex").slice(0, 8)}`,
      title,
      platform: "Battle.net",
      installed: true,
      developer: "Blizzard Entertainment",
      publisher: "Battle.net",
      genre: "PC Game",
      uri: installDir ? path.join(installDir, `${title}.exe`) : "battlenet://",
      installDir,
      description: "Juego de Battle.net detectado en el sistema."
    });
  }

  return found;
}

async function scanEaGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\EA Games");
  const subkeys = [...regOut.matchAll(/EA Games\\([^\r\n]+)/gi)];

  for (const m of subkeys) {
    const rawName = m[1].trim();
    if (!rawName || rawName.includes("\\")) continue;
    const blockStart = regOut.indexOf(m[0]);
    const block = regOut.slice(blockStart, blockStart + 600);
    const dirMatch = block.match(/Install Dir\s+REG_SZ\s+(.+)/i);
    const installDir = dirMatch ? path.normalize(dirMatch[1].trim()) : "";
    if (installDir && !fs.existsSync(installDir)) continue;
    const key = rawName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `ea-${crypto.createHash("md5").update(key).digest("hex").slice(0, 8)}`,
      title: rawName,
      platform: "EA",
      installed: true,
      developer: "Electronic Arts",
      publisher: "EA App",
      genre: "PC Game",
      uri: installDir || "origin2://",
      installDir,
      description: `Juego de EA App detectado en ${installDir || "el equipo"}.`
    });
  }

  return found;
}

async function scanAllGames() {
  const [ubisoft, bnet, ea] = await Promise.all([
    scanUbisoftGames(),
    scanBattleNetGames(),
    scanEaGames()
  ]);

  const steam = scanSteamGames();
  const epic = scanEpicGames();
  const riot = scanRiotGames();

  console.log(
    `[Vortex Scan] Drives=${getAvailableDrives().join(",")} | Steam=${steam.length}, Epic=${epic.length}, Riot=${riot.length}, Ubisoft=${ubisoft.length}, BNet=${bnet.length}, EA=${ea.length}`
  );

  const merged = [...steam, ...epic, ...riot, ...ubisoft, ...bnet, ...ea];
  const uniqueById = new Map();
  for (const g of merged) {
    if (!uniqueById.has(g.id)) uniqueById.set(g.id, g);
  }
  return Array.from(uniqueById.values());
}

function checkLaunchersStatus() {
  const drives = getAvailableDrives();
  const hasSteam = extractSteamLibraryPaths().length > 0;
  const hasEpic =
    drives.some(d => fs.existsSync(path.join(d, "ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests"))) ||
    drives.some(d => fs.existsSync(path.join(d, "ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat")));
  const hasRiot = Boolean(findRiotClientExe(drives)) || fs.existsSync("C:\\ProgramData\\Riot Games\\RiotClientInstalls.json") || drives.some(d => fs.existsSync(path.join(d, "Riot Games")));
  const hasUbisoft = drives.some(d => fs.existsSync(path.join(d, "Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher")));
  const hasBattleNet = drives.some(d => fs.existsSync(path.join(d, "Program Files (x86)\\Battle.net")));
  const hasEa = drives.some(d => fs.existsSync(path.join(d, "Program Files\\Electronic Arts\\EA Desktop\\EA Desktop")));

  return {
    Steam: hasSteam,
    "Epic Games": hasEpic,
    Riot: hasRiot,
    Ubisoft: hasUbisoft,
    "Battle.net": hasBattleNet,
    EA: hasEa
  };
}

function getSteamAccounts() {
  const libs = extractSteamLibraryPaths();
  for (const lib of libs) {
    const loginUsersPath = path.join(lib, "config", "loginusers.vdf");
    if (!fs.existsSync(loginUsersPath)) continue;

    try {
      const content = fs.readFileSync(loginUsersPath, "utf8");
      const accounts = [];
      const userBlocks = [...content.matchAll(/"(\d{17})"\s*\{([\s\S]*?)\n\t\}/g)];
      for (const blk of userBlocks) {
        const steamId64 = blk[1];
        const body = blk[2];
        const accName = (body.match(/"AccountName"\s+"([^"]*)"/i) || [])[1] || steamId64;
        const personaName = (body.match(/"PersonaName"\s+"([^"]*)"/i) || [])[1] || accName;
        const mostRecent = (body.match(/"mostrecent"\s+"(\d+)"/i) || [])[1] === "1";
        accounts.push({ steamId64, accountName: accName, personaName, mostRecent });
      }
      return { ok: true, accounts };
    } catch (err) {
      return { ok: false, error: err.message, accounts: [] };
    }
  }
  return { ok: false, error: "No se encontró loginusers.vdf", accounts: [] };
}

function switchSteamAccount(accountName) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve({ ok: false, error: "Solo disponible en Windows" });
    const libs = extractSteamLibraryPaths();
    const steamExe = libs.map(l => path.join(l, "steam.exe")).find(p => fs.existsSync(p));
    if (!steamExe) return resolve({ ok: false, error: "No se encontró steam.exe" });

    exec("taskkill /F /IM steam.exe", { windowsHide: true }, () => {
      setTimeout(() => {
        try {
          const child = spawn(steamExe, ["-login", accountName], {
            detached: true,
            stdio: "ignore"
          });
          child.unref();
          resolve({ ok: true });
        } catch (err) {
          resolve({ ok: false, error: err.message });
        }
      }, 900);
    });
  });
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https.get(url, { headers: { "User-Agent": "VortexLauncher/1.0" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlink(destPath, () => {});
        return resolve(downloadFile(res.headers.location, destPath));
      }
      if (res.statusCode !== 200) {
        file.close();
        fs.unlink(destPath, () => {});
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve(destPath)));
    }).on("error", (err) => {
      file.close();
      fs.unlink(destPath, () => {});
      reject(err);
    });
  });
}

function sgdbRequest(endpointPath, apiKey) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "www.steamgriddb.com",
      path: `/api/v2${endpointPath}`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "VortexLauncher/1.0"
      }
    };
    https.get(options, (res) => {
      let body = "";
      res.on("data", chunk => (body += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          if (!json.success) return reject(new Error(json.errors?.[0] || "SteamGridDB error"));
          resolve(json.data || []);
        } catch (e) {
          reject(e);
        }
      });
    }).on("error", reject);
  });
}

async function downloadFirstWorkingUrl(items, destPath) {
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    const targetUrl = item?.url || item?.thumb;
    if (!targetUrl) continue;
    try {
      await downloadFile(targetUrl, destPath);
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        return item;
      }
    } catch {}
  }
  return null;
}

async function fetchArtwork({ title, steamAppId, apiKey, forceRefresh = false }) {
  const safeKey = crypto.createHash("md5").update(`${title}::${steamAppId || ""}`).digest("hex");
  const localCover = path.join(ARTWORK_CACHE_DIR, `${safeKey}_cover.jpg`);
  const localHero = path.join(ARTWORK_CACHE_DIR, `${safeKey}_hero.jpg`);

  if (!forceRefresh && fs.existsSync(localCover) && fs.statSync(localCover).size > 0) {
    return {
      cover: `file://${localCover.replace(/\\/g, "/")}`,
      hero: fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
      animatedCover: false,
      animatedHero: false
    };
  }

  const effectiveKey = resolveSgdbKey(apiKey);
  if (effectiveKey) {
    try {
      const gamesFound = await sgdbRequest(`/search/autocomplete/${encodeURIComponent(title)}`, effectiveKey);
      if (gamesFound.length > 0) {
        const sgdbGameId = gamesFound[0].id;
        let grids = await sgdbRequest(`/grids/game/${sgdbGameId}?dimensions=600x900`, effectiveKey);
        if (!grids.length) {
          grids = await sgdbRequest(`/grids/game/${sgdbGameId}`, effectiveKey);
        }
        const heroes = await sgdbRequest(`/heroes/game/${sgdbGameId}`, effectiveKey);

        const chosenGrid = await downloadFirstWorkingUrl(grids.slice(0, 6), localCover);
        const chosenHero = await downloadFirstWorkingUrl(heroes.slice(0, 5), localHero);

        if (chosenGrid && fs.existsSync(localCover)) {
          return {
            cover: `file://${localCover.replace(/\\/g, "/")}`,
            hero: chosenHero && fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
            animatedCover: chosenGrid?.mime === "image/webp" || chosenGrid?.mime === "image/gif",
            animatedHero: chosenHero?.mime === "image/webp" || chosenHero?.mime === "image/gif"
          };
        }
      }
    } catch (err) {
      console.warn(`[SteamGridDB] Error para "${title}":`, err.message);
    }
  } else {
    console.warn(`[SteamGridDB] Sin API Key disponible para "${title}".`);
  }

  if (steamAppId && /^\d+$/.test(String(steamAppId))) {
    const cdnCover = `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/library_600x900_2x.jpg`;
    const cdnHero = `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/library_hero.jpg`;
    try {
      await downloadFile(cdnCover, localCover);
      try { await downloadFile(cdnHero, localHero); } catch {}
      if (fs.existsSync(localCover)) {
        return {
          cover: `file://${localCover.replace(/\\/g, "/")}`,
          hero: fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
          animatedCover: false,
          animatedHero: false
        };
      }
    } catch {}
  }

  return null;
}

async function listArtworkOptions({ title, steamAppId, apiKey }) {
  const effectiveKey = resolveSgdbKey(apiKey);
  if (!effectiveKey) {
    return { ok: false, error: "Configura tu SteamGridDB API Key en Settings → Game Metadata." };
  }
  try {
    const gamesFound = await sgdbRequest(`/search/autocomplete/${encodeURIComponent(title)}`, effectiveKey);
    if (!gamesFound.length) {
      return { ok: false, error: "No se encontró el juego en SteamGridDB." };
    }
    const gameMatch = gamesFound[0];
    const [grids, heroes] = await Promise.all([
      sgdbRequest(`/grids/game/${gameMatch.id}`, effectiveKey),
      sgdbRequest(`/heroes/game/${gameMatch.id}`, effectiveKey)
    ]);

    return {
      ok: true,
      sgdbGameName: gameMatch.name,
      covers: grids.slice(0, 24).map(g => ({
        url: g.url,
        thumb: g.thumb || g.url,
        animated: g.mime === "image/webp" || g.mime === "image/gif"
      })),
      heroes: heroes.slice(0, 16).map(h => ({
        url: h.url,
        thumb: h.thumb || h.url,
        animated: h.mime === "image/webp" || h.mime === "image/gif"
      }))
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function applyArtworkChoice({ title, kind, url }) {
  try {
    const safeKey = crypto.createHash("md5").update(`${title}::`).digest("hex");
    const targetFile = path.join(
      ARTWORK_CACHE_DIR,
      kind === "hero" ? `${safeKey}_hero.jpg` : `${safeKey}_cover.jpg`
    );
    await downloadFile(url, targetFile);
    const coverPath = path.join(ARTWORK_CACHE_DIR, `${safeKey}_cover.jpg`);
    const heroPath = path.join(ARTWORK_CACHE_DIR, `${safeKey}_hero.jpg`);

    return {
      ok: true,
      cover: fs.existsSync(coverPath) ? `file://${coverPath.replace(/\\/g, "/")}` : `file://${targetFile.replace(/\\/g, "/")}`,
      hero: fs.existsSync(heroPath) ? `file://${heroPath.replace(/\\/g, "/")}` : `file://${targetFile.replace(/\\/g, "/")}`,
      animatedCover: false,
      animatedHero: false
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function openTarget(target, game = {}) {
  const raw = (target || "").trim();
  if (!raw) throw new Error("URI o ejecutable vacío");

  const isCustomProtocol = /^[a-z0-9+.-]+:\/\//i.test(raw) && !/^[a-z]:\\/i.test(raw);
  if (isCustomProtocol) {
    await shell.openExternal(raw);
    return;
  }

  const riotClient = game.riotClientExe && fs.existsSync(game.riotClientExe)
    ? game.riotClientExe
    : findRiotClientExe();

  if (game.platform === "Riot" && riotClient && game.riotProduct) {
    const child = spawn(
      riotClient,
      [`--launch-product=${game.riotProduct}`, "--launch-patchline=live"],
      { detached: true, stdio: "ignore", cwd: path.dirname(riotClient) }
    );
    child.unref();
    return;
  }

  if (raw.toLowerCase().endsWith(".exe") && fs.existsSync(raw)) {
    const child = spawn(raw, [], {
      detached: true,
      stdio: "ignore",
      cwd: path.dirname(raw)
    });
    child.unref();
    return;
  }

  const openRes = await shell.openPath(raw);
  if (openRes) {
    throw new Error(openRes);
  }
}

ipcMain.handle("send-verification-email", async (_e, payload = {}) => {
  const { to, name, code, subject, text } = payload || {};
  if (!to || !String(to).includes("@")) {
    return { ok: false, error: "Correo de destino inválido." };
  }

  if (!VERIFICATION_MAIL_ENDPOINT) {
    return {
      ok: false,
      error: "El servicio de envío de correos no está configurado en el servidor."
    };
  }

  try {
    const headers = { "Content-Type": "application/json" };
    if (VERIFICATION_MAIL_TOKEN) {
      headers.Authorization = `Bearer ${VERIFICATION_MAIL_TOKEN}`;
    }

    const resp = await fetch(VERIFICATION_MAIL_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({ to, name, code, subject, text })
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      return {
        ok: false,
        error: errBody || `Error del servicio de correo (HTTP ${resp.status}).`
      };
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || "No se pudo conectar con el servicio de correo."
    };
  }
});

ipcMain.handle("load-settings", () => loadSettings());
ipcMain.handle("save-settings", (_e, data) => saveSettings(data));
ipcMain.handle("scan-games", () => scanAllGames());
ipcMain.handle("check-launchers-status", () => checkLaunchersStatus());
ipcMain.handle("get-steam-accounts", () => getSteamAccounts());
ipcMain.handle("switch-steam-account", (_e, accName) => switchSteamAccount(accName));
ipcMain.handle("fetch-artwork", (_e, payload) => fetchArtwork(payload));
ipcMain.handle("list-artwork-options", (_e, payload) => listArtworkOptions(payload));
ipcMain.handle("apply-artwork-choice", (_e, payload) => applyArtworkChoice(payload));
ipcMain.handle("minimize-external-launchers", () => minimizeExternalLaunchers());

ipcMain.handle("check-for-updates", async () => {
  if (!app.isPackaged) {
    return { ok: false, message: "Solo disponible en la aplicación empaquetada." };
  }
  try {
    const res = await autoUpdater.checkForUpdates();
    return { ok: true, version: res?.updateInfo?.version || null };
  } catch (err) {
    return { ok: false, message: err?.message || "Error al comprobar actualizaciones" };
  }
});

ipcMain.handle("install-update-now", () => {
  if (!app.isPackaged) return { ok: false };
  autoUpdater.quitAndInstall();
  return { ok: true };
});

ipcMain.handle("launch-game", async (_e, game, opts = {}) => {
  try {
    const target = game?.uri || game?.exePath || game?.installDir;
    if (!target) return { ok: false, error: "URI o ejecutable vacío" };

    if (opts.minimizeLauncher && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize();
    }

    await openTarget(target, game);

    if (opts.minimizeClients !== false) {
      setTimeout(() => {
        minimizeExternalLaunchers().catch(() => {});
      }, 2200);
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("open-folder", async (_e, folderPath) => {
  if (!folderPath || !fs.existsSync(folderPath)) return false;
  const res = await shell.openPath(folderPath);
  return res === "";
});

ipcMain.handle("window-control", (_e, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === "minimize") mainWindow.minimize();
  else if (action === "maximize") {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === "close") mainWindow.close();
});const { app, BrowserWindow, ipcMain, shell } = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { exec, execFile, execFileSync, spawn } = require("child_process");
const crypto = require("crypto");
const https = require("https");

// Identificador de aplicación en Windows para barra de tareas y accesos directos
if (process.platform === "win32") {
  app.setAppUserModelId("com.botliq.vortex");
}

// Pon aquí tu API key fija de SteamGridDB si quieres respaldo automático sin configurar nada
const DEFAULT_SGDB_API_KEY = "ac681936423ed6df0ecb7519d82c194d";

// Configura aquí tu endpoint HTTP de envío de correos si el envío se hace desde un servidor/API externo
const VERIFICATION_MAIL_ENDPOINT = process.env.VORTEX_MAIL_ENDPOINT || "";
const VERIFICATION_MAIL_TOKEN = process.env.VORTEX_MAIL_TOKEN || "";

let mainWindow = null;

const USER_DATA_DIR = app.getPath("userData");
const SETTINGS_FILE = path.join(USER_DATA_DIR, "vortex-settings.json");
const ARTWORK_CACHE_DIR = path.join(USER_DATA_DIR, "artwork-cache");
fs.mkdirSync(ARTWORK_CACHE_DIR, { recursive: true });

function resolveAppIconPath() {
  const icoPath = path.join(__dirname, "assets", "icons", "vortex.ico");
  const buildIcoPath = path.join(__dirname, "build", "icon.ico");
  const pngPath = path.join(__dirname, "assets", "icons", "vortex.png");

  if (fs.existsSync(icoPath)) return icoPath;
  if (fs.existsSync(buildIcoPath)) return buildIcoPath;
  if (fs.existsSync(pngPath)) return pngPath;
  return undefined;
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    }
  } catch (err) {
    console.error("Error leyendo settings:", err);
  }
  return {};
}

function saveSettings(data) {
  try {
    const current = loadSettings();
    const merged = {
      ...current,
      ...(data || {}),
      enabledPlatforms: {
        ...(current.enabledPlatforms || {}),
        ...((data && data.enabledPlatforms) || {})
      },
      general: {
        ...(current.general || {}),
        ...((data && data.general) || {})
      },
      metadataSettings: {
        ...(current.metadataSettings || {}),
        ...((data && data.metadataSettings) || {})
      }
    };
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), "utf8");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function resolveSgdbKey(apiKey) {
  const fromCaller = (apiKey || "").trim();
  if (fromCaller) return fromCaller;

  const settings = loadSettings();
  const fromSettings = (
    settings?.steamGridDbApiKey ||
    settings?.sgdbApiKey ||
    settings?.apiKey ||
    ""
  ).trim();
  if (fromSettings) return fromSettings;

  return (DEFAULT_SGDB_API_KEY || "").trim();
}

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("update-status", payload);
  }
}

function setupAutoUpdater() {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus({
      status: "available",
      version: info?.version || null
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    sendUpdateStatus({
      status: "not-available",
      version: info?.version || null
    });
  });

  autoUpdater.on("download-progress", (progressObj) => {
    sendUpdateStatus({
      status: "downloading",
      percent: Math.round(progressObj?.percent || 0)
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus({
      status: "downloaded",
      version: info?.version || null
    });
  });

  autoUpdater.on("error", (err) => {
    sendUpdateStatus({
      status: "error",
      message: err?.message || "Error comprobando actualizaciones"
    });
  });

  autoUpdater.checkForUpdatesAndNotify().catch(() => {});
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 840,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    backgroundColor: "#090a0d",
    icon: resolveAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
}

app.whenReady().then(() => {
  createWindow();
  setupAutoUpdater();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      setupAutoUpdater();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function getAvailableDrives() {
  if (process.platform !== "win32") return [os.homedir()];

  const detected = new Set();
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-PSDrive -PSProvider FileSystem | Select-Object -ExpandProperty Name"],
      { windowsHide: true, encoding: "utf8", timeout: 4000 }
    );
    for (const line of out.split(/\r?\n/)) {
      const letter = line.trim().toUpperCase();
      if (/^[A-Z]$/.test(letter)) {
        const root = `${letter}:\\`;
        if (fs.existsSync(root)) detected.add(root);
      }
    }
  } catch {}

  if (detected.size === 0) {
    for (let code = 67; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (fs.existsSync(drive)) detected.add(drive);
    }
  }

  return Array.from(detected);
}

function execRegQuery(regKey) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve("");
    exec(`reg query "${regKey}" /s`, { windowsHide: true, maxBuffer: 1024 * 1024 * 8 }, (err, stdout) => {
      if (err || !stdout) return resolve("");
      resolve(stdout);
    });
  });
}

function minimizeExternalLaunchers() {
  if (process.platform !== "win32") return Promise.resolve({ ok: false });

  const psScript = `
$targets = @('steam','EpicGamesLauncher','RiotClientServices','Riot Client','EADesktop','upc','upc_cr','Battle.net')
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinApi {
  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
foreach ($name in $targets) {
  Get-Process -Name $name -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.MainWindowHandle -ne 0) {
      [WinApi]::ShowWindowAsync($_.MainWindowHandle, 6) | Out-Null
    }
  }
}
`;

  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { windowsHide: true, timeout: 5000 },
      (err) => {
        if (err) return resolve({ ok: false, error: err.message });
        resolve({ ok: true });
      }
    );
  });
}

function extractSteamLibraryPaths() {
  const libs = new Set();
  const candidates = [
    "C:\\Program Files (x86)\\Steam",
    "C:\\Program Files\\Steam",
    path.join(os.homedir(), "AppData\\Local\\Steam")
  ];

  for (const drive of getAvailableDrives()) {
    candidates.push(path.join(drive, "Steam"));
    candidates.push(path.join(drive, "SteamLibrary"));
    candidates.push(path.join(drive, "Games\\Steam"));
    candidates.push(path.join(drive, "Program Files (x86)\\Steam"));
    candidates.push(path.join(drive, "Program Files\\Steam"));
  }

  for (const base of candidates) {
    const vdfPath = path.join(base, "steamapps", "libraryfolders.vdf");
    if (fs.existsSync(base)) libs.add(path.normalize(base));
    if (fs.existsSync(vdfPath)) {
      try {
        const raw = fs.readFileSync(vdfPath, "utf8");
        const pathMatches = [...raw.matchAll(/"path"\s+"([^"]+)"/gi)];
        for (const m of pathMatches) {
          const cleanPath = path.normalize(m[1].replace(/\\\\/g, "\\"));
          if (fs.existsSync(cleanPath)) libs.add(cleanPath);
        }
      } catch {}
    }
  }

  return Array.from(libs);
}

function scanSteamGames() {
  const found = [];
  const seenIds = new Set();
  const libraries = extractSteamLibraryPaths();

  for (const lib of libraries) {
    const steamappsDir = path.join(lib, "steamapps");
    if (!fs.existsSync(steamappsDir)) continue;

    let files = [];
    try {
      files = fs.readdirSync(steamappsDir).filter(f => /^appmanifest_\d+\.acf$/i.test(f));
    } catch {
      continue;
    }

    for (const file of files) {
      const fullPath = path.join(steamappsDir, file);
      try {
        const content = fs.readFileSync(fullPath, "utf8");
        const appIdMatch = content.match(/"appid"\s+"(\d+)"/i);
        const nameMatch = content.match(/"name"\s+"([^"]+)"/i);
        const installDirMatch = content.match(/"installdir"\s+"([^"]+)"/i);

        const appId = appIdMatch ? appIdMatch[1] : file.replace(/\D/g, "");
        const title = nameMatch ? nameMatch[1] : `Steam App ${appId}`;
        const installFolder = installDirMatch ? installDirMatch[1] : "";
        const fullGameDir = installFolder ? path.join(steamappsDir, "common", installFolder) : steamappsDir;

        if (!appId || seenIds.has(appId)) continue;
        if (/^steamworks common redistributables$/i.test(title)) continue;

        seenIds.add(appId);
        found.push({
          id: `steam-${appId}`,
          steamAppId: appId,
          title,
          platform: "Steam",
          installed: true,
          developer: "Steam",
          publisher: "Steam",
          genre: "PC Game",
          uri: `steam://rungameid/${appId}`,
          installDir: fullGameDir,
          description: `Juego instalado en biblioteca de Steam (${lib}).`
        });
      } catch {}
    }
  }

  return found;
}

function isNonEmptyDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  try {
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function findExecutableInTree(rootDir, preferredNames = [], maxDepth = 4) {
  if (!rootDir || !fs.existsSync(rootDir)) return "";
  const lowerPrefs = preferredNames.map(n => n.toLowerCase());
  let fallbackExe = "";

  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    if (depth > maxDepth) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && /\.exe$/i.test(entry.name)) {
        const lowerName = entry.name.toLowerCase();
        if (lowerPrefs.includes(lowerName)) {
          return full;
        }
        if (!fallbackExe && !/(unins|crash|setup|redist|vc_|eac|battleye|bootstrap|helper)/i.test(lowerName)) {
          fallbackExe = full;
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }

  return fallbackExe;
}

function findRiotClientExe(drives = getAvailableDrives()) {
  const candidates = new Set([
    "C:\\Riot Games\\Riot Client\\RiotClientServices.exe",
    "C:\\Riot Games\\Riot Client\\Riot Client.exe"
  ]);

  for (const d of drives) {
    candidates.add(path.join(d, "Riot Games\\Riot Client\\RiotClientServices.exe"));
    candidates.add(path.join(d, "Riot Games\\Riot Client\\Riot Client.exe"));
    candidates.add(path.join(d, "Games\\Riot Games\\Riot Client\\RiotClientServices.exe"));
  }

  const riotInstallFile = "C:\\ProgramData\\Riot Games\\RiotClientInstalls.json";
  if (fs.existsSync(riotInstallFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(riotInstallFile, "utf8"));
      for (const p of [raw.rc_live, raw.rc_default]) {
        if (p && fs.existsSync(p)) candidates.add(path.normalize(p));
      }
    } catch {}
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "";
}

function inferFriendlyEpicTitle(appName, rawDisplayName, installLocation) {
  const folderBase = installLocation ? path.basename(installLocation) : "";
  const combined = `${appName || ""} ${rawDisplayName || ""} ${folderBase}`.toLowerCase();

  if (combined.includes("fortnite")) return "Fortnite";
  if (/\bfc[\s_-]*26\b/.test(combined) || combined.includes("fc26")) return "EA SPORTS FC 26";
  if (rawDisplayName && rawDisplayName.trim()) return rawDisplayName.trim();
  if (folderBase && folderBase.trim()) return folderBase.trim();
  return appName || "Epic Game";
}

function scanEpicGames() {
  const found = [];
  const seen = new Set();
  const drives = getAvailableDrives();

  function addEpicEntry({ title, appName, installLocation, developer, publisher, genre, launchExe, sourceDesc }) {
    const cleanTitle = (title || "").trim();
    if (!cleanTitle) return;
    if (installLocation && !fs.existsSync(installLocation)) return;

    const normTitle = cleanTitle.toLowerCase();
    if (seen.has(normTitle)) return;
    seen.add(normTitle);

    const safeAppName = (appName || "").trim();
    const uri = safeAppName
      ? `com.epicgames.launcher://apps/${encodeURIComponent(safeAppName)}?action=launch&silent=true`
      : (launchExe || installLocation || "");

    found.push({
      id: `epic-${safeAppName || crypto.createHash("md5").update(normTitle).digest("hex").slice(0, 8)}`,
      title: cleanTitle,
      platform: "Epic Games",
      installed: true,
      developer: developer || "Epic Games",
      publisher: publisher || "Epic Games Store",
      genre: genre || "PC Game",
      uri,
      exePath: launchExe || "",
      installDir: installLocation || "",
      description: sourceDesc || "Juego instalado vía Epic Games Store."
    });
  }

  const launcherDatCandidates = new Set([
    "C:\\ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat",
    path.join(os.homedir(), "AppData\\Local\\EpicGamesLauncher\\Saved\\Data\\LauncherInstalled.dat")
  ]);
  for (const drive of drives) {
    launcherDatCandidates.add(path.join(drive, "ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat"));
  }

  for (const datPath of launcherDatCandidates) {
    if (!fs.existsSync(datPath)) continue;
    try {
      const rawDat = fs.readFileSync(datPath, "utf8");
      const parsed = JSON.parse(rawDat);
      const list = Array.isArray(parsed?.InstallationList) ? parsed.InstallationList : [];
      for (const item of list) {
        const installLocation = item.InstallLocation ? path.normalize(item.InstallLocation) : "";
        const appName = item.AppName || "";
        const friendlyTitle = inferFriendlyEpicTitle(appName, "", installLocation);
        addEpicEntry({
          title: friendlyTitle,
          appName,
          installLocation,
          sourceDesc: `Detectado en LauncherInstalled.dat (${installLocation || "Epic Games"}).`
        });
      }
    } catch {}
  }

  const manifestDirs = new Set([
    "C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests",
    path.join(os.homedir(), "AppData\\Local\\EpicGamesLauncher\\Data\\Manifests")
  ]);
  for (const drive of drives) {
    manifestDirs.add(path.join(drive, "ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests"));
  }

  for (const dir of manifestDirs) {
    if (!fs.existsSync(dir)) continue;
    let items = [];
    try {
      items = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(".item"));
    } catch {
      continue;
    }

    for (const itemFile of items) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, itemFile), "utf8"));
        const installLocation = data.InstallLocation ? path.normalize(data.InstallLocation) : "";
        const appName = data.AppName || "";
        const title = inferFriendlyEpicTitle(appName, data.DisplayName || "", installLocation);
        const launchExe = data.LaunchExecutable && installLocation
          ? path.join(installLocation, data.LaunchExecutable)
          : "";

        addEpicEntry({
          title,
          appName,
          installLocation,
          developer: data.Developer,
          publisher: data.Publisher,
          launchExe,
          sourceDesc: `Juego instalado vía Epic Games Store (${installLocation || dir}).`
        });
      } catch {}
    }
  }

  const knownGamePatterns = [
    { regex: /fortnite/i, title: "Fortnite", appName: "Fortnite", genre: "Battle Royale" },
    { regex: /(\bfc[\s_-]*26\b|\bfc26\b|\bfc[\s_-]*2026\b)/i, title: "EA SPORTS FC 26", appName: "FC26", genre: "Sports" }
  ];

  const rootCandidates = new Set();
  for (const drive of drives) {
    rootCandidates.add(drive);
    try {
      const topEntries = fs.readdirSync(drive, { withFileTypes: true });
      for (const top of topEntries) {
        if (!top.isDirectory()) continue;
        if (/^(windows|\$recycle\.bin|system volume information|perflogs|recovery|boot|appdata)$/i.test(top.name)) {
          continue;
        }
        rootCandidates.add(path.join(drive, top.name));
      }
    } catch {}
  }

  for (const root of rootCandidates) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(root, entry.name);

      for (const pat of knownGamePatterns) {
        if (pat.regex.test(entry.name) && isNonEmptyDir(fullPath)) {
          addEpicEntry({
            title: pat.title,
            appName: pat.appName,
            installLocation: fullPath,
            developer: pat.title.includes("FC") ? "EA Sports" : "Epic Games",
            publisher: pat.title.includes("FC") ? "Electronic Arts" : "Epic Games",
            genre: pat.genre,
            sourceDesc: `Detectado en disco (${fullPath}).`
          });
        }
      }
    }
  }

  return found;
}

function scanRiotGames() {
  const found = [];
  const drives = getAvailableDrives();
  const riotInstallFile = "C:\\ProgramData\\Riot Games\\RiotClientInstalls.json";
  const riotClientExe = findRiotClientExe(drives);

  const knownRiotTitles = [
    {
      key: "valorant",
      title: "VALORANT",
      product: "valorant",
      exes: ["VALORANT.exe", "VALORANT-Win64-Shipping.exe"]
    },
    {
      key: "league of legends",
      title: "League of Legends",
      product: "league_of_legends",
      exes: ["LeagueClient.exe", "League of Legends.exe"]
    },
    {
      key: "legends of runeterra",
      title: "Legends of Runeterra",
      product: "bacon",
      exes: ["LoR.exe"]
    },
    {
      key: "2xko",
      title: "2XKO",
      product: "lion",
      exes: ["2XKO.exe", "Lion.exe"]
    }
  ];

  const searchRoots = new Set(["C:\\Riot Games"]);
  for (const drive of drives) {
    searchRoots.add(path.join(drive, "Riot Games"));
    searchRoots.add(path.join(drive, "Games\\Riot Games"));
    searchRoots.add(path.join(drive, "Juegos\\Riot Games"));
  }

  if (fs.existsSync(riotInstallFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(riotInstallFile, "utf8"));
      const clientPath = raw.rc_live || raw.rc_default || "";
      if (clientPath) {
        searchRoots.add(path.dirname(path.dirname(clientPath)));
      }
      if (raw.associated_client && typeof raw.associated_client === "object") {
        for (const p of Object.keys(raw.associated_client)) {
          if (p) {
            searchRoots.add(path.dirname(p));
            searchRoots.add(path.dirname(path.dirname(p)));
          }
        }
      }
    } catch {}
  }

  const detectedTitles = new Set();

  for (const root of searchRoots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folderName = entry.name.toLowerCase();
      if (folderName === "riot client") continue;

      const fullDir = path.join(root, entry.name);
      if (!isNonEmptyDir(fullDir)) continue;

      for (const item of knownRiotTitles) {
        if (folderName.includes(item.key) && !detectedTitles.has(item.title)) {
          detectedTitles.add(item.title);
          const gameExe = findExecutableInTree(fullDir, item.exes, 4);
          const launchTarget = riotClientExe || gameExe || fullDir;

          found.push({
            id: `riot-${item.key.replace(/\s+/g, "-")}`,
            title: item.title,
            platform: "Riot",
            riotProduct: item.product,
            riotClientExe,
            exePath: gameExe || "",
            installed: true,
            developer: "Riot Games",
            publisher: "Riot Games",
            genre: "Multiplayer",
            uri: launchTarget,
            installDir: fullDir,
            description: `Título de Riot Games detectado en ${fullDir}.`
          });
        }
      }
    }
  }

  return found;
}

async function scanUbisoftGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher\\Installs");
  const idMatches = [...regOut.matchAll(/Installs\\(\d+)/gi)];

  for (const m of idMatches) {
    const gameId = m[1];
    const blockStart = regOut.indexOf(m[0]);
    const block = regOut.slice(blockStart, blockStart + 600);
    const dirMatch = block.match(/InstallDir\s+REG_SZ\s+(.+)/i);
    if (!dirMatch) continue;
    const installDir = path.normalize(dirMatch[1].trim());
    if (!fs.existsSync(installDir)) continue;

    const title = path.basename(installDir);
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `ubisoft-${gameId}`,
      title,
      platform: "Ubisoft",
      installed: true,
      developer: "Ubisoft",
      publisher: "Ubisoft Connect",
      genre: "PC Game",
      uri: `uplay://launch/${gameId}/0`,
      installDir,
      description: `Juego de Ubisoft Connect detectado en ${installDir}.`
    });
  }

  return found;
}

async function scanBattleNetGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall");
  const blocks = regOut.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    if (!/Blizzard Entertainment/i.test(block)) continue;
    const nameMatch = block.match(/DisplayName\s+REG_SZ\s+(.+)/i);
    const locMatch = block.match(/InstallLocation\s+REG_SZ\s+(.+)/i);
    if (!nameMatch) continue;
    const title = nameMatch[1].trim();
    const installDir = locMatch ? path.normalize(locMatch[1].trim()) : "";
    if (installDir && !fs.existsSync(installDir)) continue;
    if (/Battle\.net/i.test(title) && !/World of Warcraft|Overwatch|Diablo|Starcraft|Hearthstone|Call of Duty/i.test(title)) {
      continue;
    }
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `bnet-${crypto.createHash("md5").update(key).digest("hex").slice(0, 8)}`,
      title,
      platform: "Battle.net",
      installed: true,
      developer: "Blizzard Entertainment",
      publisher: "Battle.net",
      genre: "PC Game",
      uri: installDir ? path.join(installDir, `${title}.exe`) : "battlenet://",
      installDir,
      description: "Juego de Battle.net detectado en el sistema."
    });
  }

  return found;
}

async function scanEaGames() {
  const found = [];
  const seen = new Set();
  const regOut = await execRegQuery("HKLM\\SOFTWARE\\WOW6432Node\\EA Games");
  const subkeys = [...regOut.matchAll(/EA Games\\([^\r\n]+)/gi)];

  for (const m of subkeys) {
    const rawName = m[1].trim();
    if (!rawName || rawName.includes("\\")) continue;
    const blockStart = regOut.indexOf(m[0]);
    const block = regOut.slice(blockStart, blockStart + 600);
    const dirMatch = block.match(/Install Dir\s+REG_SZ\s+(.+)/i);
    const installDir = dirMatch ? path.normalize(dirMatch[1].trim()) : "";
    if (installDir && !fs.existsSync(installDir)) continue;
    const key = rawName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    found.push({
      id: `ea-${crypto.createHash("md5").update(key).digest("hex").slice(0, 8)}`,
      title: rawName,
      platform: "EA",
      installed: true,
      developer: "Electronic Arts",
      publisher: "EA App",
      genre: "PC Game",
      uri: installDir || "origin2://",
      installDir,
      description: `Juego de EA App detectado en ${installDir || "el equipo"}.`
    });
  }

  return found;
}

async function scanAllGames() {
  const [ubisoft, bnet, ea] = await Promise.all([
    scanUbisoftGames(),
    scanBattleNetGames(),
    scanEaGames()
  ]);

  const steam = scanSteamGames();
  const epic = scanEpicGames();
  const riot = scanRiotGames();

  console.log(
    `[Vortex Scan] Drives=${getAvailableDrives().join(",")} | Steam=${steam.length}, Epic=${epic.length}, Riot=${riot.length}, Ubisoft=${ubisoft.length}, BNet=${bnet.length}, EA=${ea.length}`
  );

  const merged = [...steam, ...epic, ...riot, ...ubisoft, ...bnet, ...ea];
  const uniqueById = new Map();
  for (const g of merged) {
    if (!uniqueById.has(g.id)) uniqueById.set(g.id, g);
  }
  return Array.from(uniqueById.values());
}

function checkLaunchersStatus() {
  const drives = getAvailableDrives();
  const hasSteam = extractSteamLibraryPaths().length > 0;
  const hasEpic =
    drives.some(d => fs.existsSync(path.join(d, "ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests"))) ||
    drives.some(d => fs.existsSync(path.join(d, "ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat")));
  const hasRiot = Boolean(findRiotClientExe(drives)) || fs.existsSync("C:\\ProgramData\\Riot Games\\RiotClientInstalls.json") || drives.some(d => fs.existsSync(path.join(d, "Riot Games")));
  const hasUbisoft = drives.some(d => fs.existsSync(path.join(d, "Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher")));
  const hasBattleNet = drives.some(d => fs.existsSync(path.join(d, "Program Files (x86)\\Battle.net")));
  const hasEa = drives.some(d => fs.existsSync(path.join(d, "Program Files\\Electronic Arts\\EA Desktop\\EA Desktop")));

  return {
    Steam: hasSteam,
    "Epic Games": hasEpic,
    Riot: hasRiot,
    Ubisoft: hasUbisoft,
    "Battle.net": hasBattleNet,
    EA: hasEa
  };
}

function getSteamAccounts() {
  const libs = extractSteamLibraryPaths();
  for (const lib of libs) {
    const loginUsersPath = path.join(lib, "config", "loginusers.vdf");
    if (!fs.existsSync(loginUsersPath)) continue;

    try {
      const content = fs.readFileSync(loginUsersPath, "utf8");
      const accounts = [];
      const userBlocks = [...content.matchAll(/"(\d{17})"\s*\{([\s\S]*?)\n\t\}/g)];
      for (const blk of userBlocks) {
        const steamId64 = blk[1];
        const body = blk[2];
        const accName = (body.match(/"AccountName"\s+"([^"]*)"/i) || [])[1] || steamId64;
        const personaName = (body.match(/"PersonaName"\s+"([^"]*)"/i) || [])[1] || accName;
        const mostRecent = (body.match(/"mostrecent"\s+"(\d+)"/i) || [])[1] === "1";
        accounts.push({ steamId64, accountName: accName, personaName, mostRecent });
      }
      return { ok: true, accounts };
    } catch (err) {
      return { ok: false, error: err.message, accounts: [] };
    }
  }
  return { ok: false, error: "No se encontró loginusers.vdf", accounts: [] };
}

function switchSteamAccount(accountName) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve({ ok: false, error: "Solo disponible en Windows" });
    const libs = extractSteamLibraryPaths();
    const steamExe = libs.map(l => path.join(l, "steam.exe")).find(p => fs.existsSync(p));
    if (!steamExe) return resolve({ ok: false, error: "No se encontró steam.exe" });

    exec("taskkill /F /IM steam.exe", { windowsHide: true }, () => {
      setTimeout(() => {
        try {
          const child = spawn(steamExe, ["-login", accountName], {
            detached: true,
            stdio: "ignore"
          });
          child.unref();
          resolve({ ok: true });
        } catch (err) {
          resolve({ ok: false, error: err.message });
        }
      }, 900);
    });
  });
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https.get(url, { headers: { "User-Agent": "VortexLauncher/1.0" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlink(destPath, () => {});
        return resolve(downloadFile(res.headers.location, destPath));
      }
      if (res.statusCode !== 200) {
        file.close();
        fs.unlink(destPath, () => {});
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve(destPath)));
    }).on("error", (err) => {
      file.close();
      fs.unlink(destPath, () => {});
      reject(err);
    });
  });
}

function sgdbRequest(endpointPath, apiKey) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "www.steamgriddb.com",
      path: `/api/v2${endpointPath}`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "VortexLauncher/1.0"
      }
    };
    https.get(options, (res) => {
      let body = "";
      res.on("data", chunk => (body += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          if (!json.success) return reject(new Error(json.errors?.[0] || "SteamGridDB error"));
          resolve(json.data || []);
        } catch (e) {
          reject(e);
        }
      });
    }).on("error", reject);
  });
}

async function downloadFirstWorkingUrl(items, destPath) {
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    const targetUrl = item?.url || item?.thumb;
    if (!targetUrl) continue;
    try {
      await downloadFile(targetUrl, destPath);
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        return item;
      }
    } catch {}
  }
  return null;
}

async function fetchArtwork({ title, steamAppId, apiKey, forceRefresh = false }) {
  const safeKey = crypto.createHash("md5").update(`${title}::${steamAppId || ""}`).digest("hex");
  const localCover = path.join(ARTWORK_CACHE_DIR, `${safeKey}_cover.jpg`);
  const localHero = path.join(ARTWORK_CACHE_DIR, `${safeKey}_hero.jpg`);

  if (!forceRefresh && fs.existsSync(localCover) && fs.statSync(localCover).size > 0) {
    return {
      cover: `file://${localCover.replace(/\\/g, "/")}`,
      hero: fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
      animatedCover: false,
      animatedHero: false
    };
  }

  const effectiveKey = resolveSgdbKey(apiKey);
  if (effectiveKey) {
    try {
      const gamesFound = await sgdbRequest(`/search/autocomplete/${encodeURIComponent(title)}`, effectiveKey);
      if (gamesFound.length > 0) {
        const sgdbGameId = gamesFound[0].id;
        let grids = await sgdbRequest(`/grids/game/${sgdbGameId}?dimensions=600x900`, effectiveKey);
        if (!grids.length) {
          grids = await sgdbRequest(`/grids/game/${sgdbGameId}`, effectiveKey);
        }
        const heroes = await sgdbRequest(`/heroes/game/${sgdbGameId}`, effectiveKey);

        const chosenGrid = await downloadFirstWorkingUrl(grids.slice(0, 6), localCover);
        const chosenHero = await downloadFirstWorkingUrl(heroes.slice(0, 5), localHero);

        if (chosenGrid && fs.existsSync(localCover)) {
          return {
            cover: `file://${localCover.replace(/\\/g, "/")}`,
            hero: chosenHero && fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
            animatedCover: chosenGrid?.mime === "image/webp" || chosenGrid?.mime === "image/gif",
            animatedHero: chosenHero?.mime === "image/webp" || chosenHero?.mime === "image/gif"
          };
        }
      }
    } catch (err) {
      console.warn(`[SteamGridDB] Error para "${title}":`, err.message);
    }
  } else {
    console.warn(`[SteamGridDB] Sin API Key disponible para "${title}".`);
  }

  if (steamAppId && /^\d+$/.test(String(steamAppId))) {
    const cdnCover = `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/library_600x900_2x.jpg`;
    const cdnHero = `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/library_hero.jpg`;
    try {
      await downloadFile(cdnCover, localCover);
      try { await downloadFile(cdnHero, localHero); } catch {}
      if (fs.existsSync(localCover)) {
        return {
          cover: `file://${localCover.replace(/\\/g, "/")}`,
          hero: fs.existsSync(localHero) ? `file://${localHero.replace(/\\/g, "/")}` : `file://${localCover.replace(/\\/g, "/")}`,
          animatedCover: false,
          animatedHero: false
        };
      }
    } catch {}
  }

  return null;
}

async function listArtworkOptions({ title, steamAppId, apiKey }) {
  const effectiveKey = resolveSgdbKey(apiKey);
  if (!effectiveKey) {
    return { ok: false, error: "Configura tu SteamGridDB API Key en Settings → Game Metadata." };
  }
  try {
    const gamesFound = await sgdbRequest(`/search/autocomplete/${encodeURIComponent(title)}`, effectiveKey);
    if (!gamesFound.length) {
      return { ok: false, error: "No se encontró el juego en SteamGridDB." };
    }
    const gameMatch = gamesFound[0];
    const [grids, heroes] = await Promise.all([
      sgdbRequest(`/grids/game/${gameMatch.id}`, effectiveKey),
      sgdbRequest(`/heroes/game/${gameMatch.id}`, effectiveKey)
    ]);

    return {
      ok: true,
      sgdbGameName: gameMatch.name,
      covers: grids.slice(0, 24).map(g => ({
        url: g.url,
        thumb: g.thumb || g.url,
        animated: g.mime === "image/webp" || g.mime === "image/gif"
      })),
      heroes: heroes.slice(0, 16).map(h => ({
        url: h.url,
        thumb: h.thumb || h.url,
        animated: h.mime === "image/webp" || h.mime === "image/gif"
      }))
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function applyArtworkChoice({ title, kind, url }) {
  try {
    const safeKey = crypto.createHash("md5").update(`${title}::`).digest("hex");
    const targetFile = path.join(
      ARTWORK_CACHE_DIR,
      kind === "hero" ? `${safeKey}_hero.jpg` : `${safeKey}_cover.jpg`
    );
    await downloadFile(url, targetFile);
    const coverPath = path.join(ARTWORK_CACHE_DIR, `${safeKey}_cover.jpg`);
    const heroPath = path.join(ARTWORK_CACHE_DIR, `${safeKey}_hero.jpg`);

    return {
      ok: true,
      cover: fs.existsSync(coverPath) ? `file://${coverPath.replace(/\\/g, "/")}` : `file://${targetFile.replace(/\\/g, "/")}`,
      hero: fs.existsSync(heroPath) ? `file://${heroPath.replace(/\\/g, "/")}` : `file://${targetFile.replace(/\\/g, "/")}`,
      animatedCover: false,
      animatedHero: false
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function openTarget(target, game = {}) {
  const raw = (target || "").trim();
  if (!raw) throw new Error("URI o ejecutable vacío");

  const isCustomProtocol = /^[a-z0-9+.-]+:\/\//i.test(raw) && !/^[a-z]:\\/i.test(raw);
  if (isCustomProtocol) {
    await shell.openExternal(raw);
    return;
  }

  const riotClient = game.riotClientExe && fs.existsSync(game.riotClientExe)
    ? game.riotClientExe
    : findRiotClientExe();

  if (game.platform === "Riot" && riotClient && game.riotProduct) {
    const child = spawn(
      riotClient,
      [`--launch-product=${game.riotProduct}`, "--launch-patchline=live"],
      { detached: true, stdio: "ignore", cwd: path.dirname(riotClient) }
    );
    child.unref();
    return;
  }

  if (raw.toLowerCase().endsWith(".exe") && fs.existsSync(raw)) {
    const child = spawn(raw, [], {
      detached: true,
      stdio: "ignore",
      cwd: path.dirname(raw)
    });
    child.unref();
    return;
  }

  const openRes = await shell.openPath(raw);
  if (openRes) {
    throw new Error(openRes);
  }
}

ipcMain.handle("send-verification-email", async (_e, payload = {}) => {
  const { to, name, code, subject, text } = payload || {};
  if (!to || !String(to).includes("@")) {
    return { ok: false, error: "Correo de destino inválido." };
  }

  if (!VERIFICATION_MAIL_ENDPOINT) {
    return {
      ok: false,
      error: "El servicio de envío de correos no está configurado en el servidor."
    };
  }

  try {
    const headers = { "Content-Type": "application/json" };
    if (VERIFICATION_MAIL_TOKEN) {
      headers.Authorization = `Bearer ${VERIFICATION_MAIL_TOKEN}`;
    }

    const resp = await fetch(VERIFICATION_MAIL_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({ to, name, code, subject, text })
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      return {
        ok: false,
        error: errBody || `Error del servicio de correo (HTTP ${resp.status}).`
      };
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || "No se pudo conectar con el servicio de correo."
    };
  }
});

ipcMain.handle("load-settings", () => loadSettings());
ipcMain.handle("save-settings", (_e, data) => saveSettings(data));
ipcMain.handle("scan-games", () => scanAllGames());
ipcMain.handle("check-launchers-status", () => checkLaunchersStatus());
ipcMain.handle("get-steam-accounts", () => getSteamAccounts());
ipcMain.handle("switch-steam-account", (_e, accName) => switchSteamAccount(accName));
ipcMain.handle("fetch-artwork", (_e, payload) => fetchArtwork(payload));
ipcMain.handle("list-artwork-options", (_e, payload) => listArtworkOptions(payload));
ipcMain.handle("apply-artwork-choice", (_e, payload) => applyArtworkChoice(payload));
ipcMain.handle("minimize-external-launchers", () => minimizeExternalLaunchers());

ipcMain.handle("check-for-updates", async () => {
  if (!app.isPackaged) {
    return { ok: false, message: "Solo disponible en la aplicación empaquetada." };
  }
  try {
    const res = await autoUpdater.checkForUpdates();
    return { ok: true, version: res?.updateInfo?.version || null };
  } catch (err) {
    return { ok: false, message: err?.message || "Error al comprobar actualizaciones" };
  }
});

ipcMain.handle("install-update-now", () => {
  if (!app.isPackaged) return { ok: false };
  autoUpdater.quitAndInstall();
  return { ok: true };
});

ipcMain.handle("launch-game", async (_e, game, opts = {}) => {
  try {
    const target = game?.uri || game?.exePath || game?.installDir;
    if (!target) return { ok: false, error: "URI o ejecutable vacío" };

    if (opts.minimizeLauncher && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize();
    }

    await openTarget(target, game);

    if (opts.minimizeClients !== false) {
      setTimeout(() => {
        minimizeExternalLaunchers().catch(() => {});
      }, 2200);
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("open-folder", async (_e, folderPath) => {
  if (!folderPath || !fs.existsSync(folderPath)) return false;
  const res = await shell.openPath(folderPath);
  return res === "";
});

ipcMain.handle("window-control", (_e, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === "minimize") mainWindow.minimize();
  else if (action === "maximize") {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === "close") mainWindow.close();
});