const LAUNCH_PREF_PLATFORMS = ["Steam", "Epic Games", "Ubisoft", "Battle.net", "Riot"];
const LIBRARY_PLATFORMS = [
  { key: "Steam", label: "Steam" },
  { key: "Epic Games", label: "Epic Games Store" },
  { key: "Ubisoft", label: "Ubisoft Connect" },
  { key: "Battle.net", label: "Battle.net" },
  { key: "Riot", label: "Riot Client" },
  { key: "EA", label: "EA App" }
];

let appSettings = {
  account: null,
  sgdbApiKey: "",
  customGames: [],
  hiddenIds: [],
  general: {
    autoScanOnStartup: true,
    autoMetadataOnStartup: true,
    showSourceBadges: true,
    coverSize: 175
  },
  launchPreferences: {
    Steam: true,
    "Epic Games": true,
    GOG: true,
    Ubisoft: true,
    "Battle.net": true,
    Riot: true
  },
  metadataSettings: {
    autoBackfill: true,
    preferAnimated: true,
    providers: [
      { id: "steamgriddb", name: "SteamGridDB / IGDB", desc: "Enrich game metadata and high-res/animated artwork.", enabled: true },
      { id: "local", name: "Local Metadata", desc: "Use game details available locally from your launchers and stores.", enabled: true }
    ]
  }
};

let allGames = [];
let artworkMap = {};
let activeFilter = "ALL";
let searchQuery = "";
let selectedGameId = null;
let pendingVerification = null;
let activeSettingsTab = "general";
let launchersStatusCache = null;

let artModalGame = null;
let artModalKind = "cover";
let artModalAnimFilter = "all";
let artModalOptions = { covers: [], heroes: [] };

function setToast(msg) {
  const el = document.getElementById("status-toast");
  if (!el) return;
  el.textContent = msg || "";
}

function ensureSettingsStructure(s) {
  const base = s || {};
  return {
    ...base,
    sgdbApiKey: base.sgdbApiKey || "",
    customGames: Array.isArray(base.customGames) ? base.customGames : [],
    hiddenIds: Array.isArray(base.hiddenIds) ? base.hiddenIds : [],
    general: {
      autoScanOnStartup: base.general?.autoScanOnStartup ?? true,
      autoMetadataOnStartup: base.general?.autoMetadataOnStartup ?? true,
      showSourceBadges: base.general?.showSourceBadges ?? true,
      coverSize: Number(base.general?.coverSize ?? 175)
    },
    launchPreferences: {
      Steam: base.launchPreferences?.Steam ?? true,
      "Epic Games": base.launchPreferences?.["Epic Games"] ?? true,
      GOG: base.launchPreferences?.GOG ?? true,
      Ubisoft: base.launchPreferences?.Ubisoft ?? true,
      "Battle.net": base.launchPreferences?."Battle.net" ?? true,
      Riot: base.launchPreferences?.Riot ?? true
    },
    metadataSettings: {
      autoBackfill: base.metadataSettings?.autoBackfill ?? true,
      preferAnimated: base.metadataSettings?.preferAnimated ?? true,
      providers: Array.isArray(base.metadataSettings?.providers) && base.metadataSettings.providers.length
        ? base.metadataSettings.providers
        : [
            { id: "steamgriddb", name: "SteamGridDB / IGDB", desc: "Enrich game metadata and high-res/animated artwork.", enabled: true },
            { id: "local", name: "Local Metadata", desc: "Use game details available locally from your launchers and stores.", enabled: true }
          ]
    }
  };
}

function applyGridVisualSettings() {
  const g = ensureSettingsStructure(appSettings).general;
  document.documentElement.style.setProperty("--vortex-cover-size", `${g.coverSize}px`);
  document.querySelectorAll(".game-badge").forEach((el) => {
    el.style.display = g.showSourceBadges ? "" : "none";
  });
}

async function persistSettings() {
  appSettings = ensureSettingsStructure(appSettings);
  if (window.vortexAPI?.saveSettings) {
    await window.vortexAPI.saveSettings(appSettings);
  }
  applyGridVisualSettings();
  updateAccountUI();
}

function updateAccountUI() {
  const acc = appSettings.account;
  const authScreen = document.getElementById("auth-screen");
  const workspace = document.getElementById("main-workspace");
  const sideName = document.getElementById("sidebar-account-name");

  if (!acc || !acc.verified) {
    authScreen?.classList.remove("hidden");
    workspace?.classList.add("hidden");
    if (sideName) sideName.textContent = "Account: guest";
  } else {
    authScreen?.classList.add("hidden");
    workspace?.classList.remove("hidden");
    if (sideName) sideName.textContent = `Account: ${acc.name || acc.email}`;
  }
}

function showAuthScreen() {
  document.getElementById("auth-screen")?.classList.remove("hidden");
  document.getElementById("main-workspace")?.classList.add("hidden");
}

function getFilteredGames() {
  return allGames.filter((g) => {
    if (appSettings.hiddenIds.includes(g.id)) return false;
    if (activeFilter !== "ALL" && g.platform !== activeFilter) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      return String(g.title || "").toLowerCase().includes(q)
        || String(g.platform || "").toLowerCase().includes(q);
    }
    return true;
  });
}

function updateCounts() {
  const visible = allGames.filter((g) => !appSettings.hiddenIds.includes(g.id));
  const map = { ALL: visible.length };
  for (const g of visible) {
    map[g.platform] = (map[g.platform] || 0) + 1;
  }

  for (const id of [
    "count-all",
    "count-Steam",
    "count-Epic Games",
    "count-Riot",
    "count-Ubisoft",
    "count-Battle.net",
    "count-GOG",
    "count-EA",
    "count-Local"
  ]) {
    const el = document.getElementById(id);
    if (!el) continue;
    const key = id.replace("count-", "");
    el.textContent = String(map[key] || 0);
  }

  const filtered = getFilteredGames();
  const summary = document.getElementById("status-summary");
  if (summary) {
    summary.textContent = `Showing ${filtered.length} of ${visible.length} installed games`;
  }
}

function renderGamesGrid() {
  const grid = document.getElementById("games-grid");
  if (!grid) return;
  updateCounts();

  const games = getFilteredGames();
  if (!games.length) {
    grid.innerHTML = `<div class="detail-empty" style="grid-column:1/-1;">No se encontraron juegos con este filtro.</div>`;
    renderDetailPanel();
    return;
  }

  grid.innerHTML = games.map((g) => {
    const art = artworkMap[g.id];
    const isSelected = g.id === selectedGameId;
    return `
      <div class="game-card ${isSelected ? "selected" : ""}" data-id="${g.id}">
        <div class="game-cover-wrap">
          ${art?.cover
            ? `<img src="${art.cover}" alt="${g.title}" loading="lazy" />`
            : `<div class="cover-placeholder">${g.title}</div>`
          }
          <span class="game-badge">${g.platform}</span>
          ${art?.animatedCover ? `<span class="anim-badge">ANIM</span>` : ""}
        </div>
        <div class="game-card-title" title="${g.title}">${g.title}</div>
      </div>
    `;
  }).join("");

  grid.querySelectorAll(".game-card").forEach((card) => {
    card.addEventListener("click", () => {
      selectedGameId = card.dataset.id;
      renderGamesGrid();
      renderDetailPanel();
    });
  });

  applyGridVisualSettings();
  renderDetailPanel();
}

function renderDetailPanel() {
  const emptyEl = document.getElementById("detail-empty");
  const contentEl = document.getElementById("detail-content");
  const game = allGames.find((g) => g.id === selectedGameId && !appSettings.hiddenIds.includes(g.id));

  if (!game) {
    emptyEl?.classList.remove("hidden");
    contentEl?.classList.add("hidden");
    return;
  }

  emptyEl?.classList.add("hidden");
  contentEl?.classList.remove("hidden");

  const art = artworkMap[game.id];
  const heroImg = document.getElementById("detail-hero-img");
  if (heroImg) {
    heroImg.src = art?.hero || art?.cover || "";
  }

  document.getElementById("detail-title").textContent = game.title;
  document.getElementById("detail-source").textContent = game.platform || "—";
  document.getElementById("detail-dev").textContent = game.developer || "—";
  document.getElementById("detail-pub").textContent = game.publisher || "—";
  document.getElementById("detail-genre").textContent = game.genre || "—";
  document.getElementById("detail-uri").textContent = game.uri || "—";
  document.getElementById("detail-desc").textContent = game.description || "—";
}

async function loadAllArtworks(forceRefresh) {
  if (!window.vortexAPI?.fetchArtwork) return;
  const targets = allGames.filter((g) => !appSettings.hiddenIds.includes(g.id));
  if (!forceRefresh && !appSettings.metadataSettings?.autoBackfill) {
    return;
  }

  setToast("Cargando carátulas...");
  for (const g of targets) {
    const art = await window.vortexAPI.fetchArtwork({
      title: g.title,
      steamAppId: g.steamAppId,
      apiKey: appSettings.sgdbApiKey,
      forceRefresh: Boolean(forceRefresh)
    });
    if (art) {
      artworkMap[g.id] = art;
      renderGamesGrid();
    }
  }
  setToast("Carátulas actualizadas");
}

async function scanAndRenderGames() {
  if (!window.vortexAPI?.scanGames) return;
  setToast("Escaneando launchers...");
  const detected = await window.vortexAPI.scanGames();
  const custom = (appSettings.customGames || []).map((c) => ({
    ...c,
    platform: c.platform || "Local",
    installed: true
  }));

  allGames = [...detected, ...custom];
  if (!selectedGameId && allGames.length > 0) {
    selectedGameId = allGames[0].id;
  }

  renderGamesGrid();
  setToast(`Detectados ${allGames.length} juegos`);

  if (appSettings.general?.autoMetadataOnStartup !== false) {
    await loadAllArtworks(false);
  }
}

// Settings Modal
async function openSettingsModal(tabName) {
  if (tabName) activeSettingsTab = tabName;
  const modal = document.getElementById("settings-modal");
  if (!modal) return;
  modal.classList.remove("hidden");

  if (!launchersStatusCache && window.vortexAPI?.checkLaunchersStatus) {
    launchersStatusCache = await window.vortexAPI.checkLaunchersStatus();
  }
  renderSettingsTab();
}

function closeSettingsModal() {
  document.getElementById("settings-modal")?.classList.add("hidden");
}

function renderSettingsTab() {
  const container = document.getElementById("settings-panel-content");
  if (!container) return;
  appSettings = ensureSettingsStructure(appSettings);

  document.querySelectorAll(".vortex-nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === activeSettingsTab);
  });

  if (activeSettingsTab === "general") {
    const g = appSettings.general;
    container.innerHTML = `
      <div class="vortex-sec-title">STARTUP SETTINGS</div>
      <div class="vortex-sec-sub">Configure automatic tasks that run when the app starts.</div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-title">Automatic startup library scan</div>
          <div class="vortex-row-desc">Scans installed launchers and base store paths on startup.</div>
        </div>
        <label class="vortex-switch">
          <input type="checkbox" id="opt-auto-scan" ${g.autoScanOnStartup ? "checked" : ""}>
          <span class="vortex-slider-track"></span>
        </label>
      </div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-title">Automatic startup metadata scan</div>
          <div class="vortex-row-desc">Runs artwork refresh automatically after the startup library scan.</div>
        </div>
        <label class="vortex-switch">
          <input type="checkbox" id="opt-auto-meta" ${g.autoMetadataOnStartup ? "checked" : ""}>
          <span class="vortex-slider-track"></span>
        </label>
      </div>

      <div class="vortex-sec-title" style="margin-top:20px;">GRID LAYOUT</div>
      <div class="vortex-sec-sub">Customize display options for your game library.</div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-title">Show source badges for Launchers &amp; Storefronts</div>
          <div class="vortex-row-desc">Show launcher and storefront indicators on game covers.</div>
        </div>
        <label class="vortex-switch">
          <input type="checkbox" id="opt-badges" ${g.showSourceBadges ? "checked" : ""}>
          <span class="vortex-slider-track"></span>
        </label>
      </div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-title">Cover Size</div>
          <div class="vortex-row-desc">Adjust the size of game covers in the grid (<span id="cover-size-val">${g.coverSize}px</span>)</div>
        </div>
        <input type="range" id="opt-cover-size" class="vortex-range" min="130" max="260" step="5" value="${g.coverSize}">
      </div>
    `;

    container.querySelector("#opt-auto-scan").addEventListener("change", async (e) => {
      appSettings.general.autoScanOnStartup = e.target.checked;
      await persistSettings();
    });
    container.querySelector("#opt-auto-meta").addEventListener("change", async (e) => {
      appSettings.general.autoMetadataOnStartup = e.target.checked;
      await persistSettings();
    });
    container.querySelector("#opt-badges").addEventListener("change", async (e) => {
      appSettings.general.showSourceBadges = e.target.checked;
      await persistSettings();
    });
    container.querySelector("#opt-cover-size").addEventListener("input", async (e) => {
      const val = Number(e.target.value);
      appSettings.general.coverSize = val;
      container.querySelector("#cover-size-val").textContent = `${val}px`;
      await persistSettings();
    });
    return;
  }

  if (activeSettingsTab === "launch-preferences") {
    container.innerHTML = `
      <div class="vortex-sec-title">LAUNCH PREFERENCES</div>
      <div class="vortex-sec-sub">Choose how each platform's games are launched. "Open Client" uses the platform's URI; "Direct Launch" runs the executable directly.</div>
      ${LAUNCH_PREF_PLATFORMS.map((plat) => {
        const useClient = appSettings.launchPreferences[plat] !== false;
        return `
          <div class="vortex-row-card">
            <div class="vortex-row-title">${plat}</div>
            <div style="display:flex;align-items:center;gap:12px;">
              <label class="vortex-switch">
                <input type="checkbox" class="lp-toggle" data-plat="${plat}" ${useClient ? "checked" : ""}>
                <span class="vortex-slider-track"></span>
              </label>
              <span style="min-width:82px;text-align:right;font-size:12.5px;font-weight:600;color:#fb923c;">
                ${useClient ? "Open Client" : "Direct Launch"}
              </span>
            </div>
          </div>
        `;
      }).join("")}
    `;

    container.querySelectorAll(".lp-toggle").forEach((input) => {
      input.addEventListener("change", async (e) => {
        const plat = e.target.dataset.plat;
        appSettings.launchPreferences[plat] = e.target.checked;
        await persistSettings();
        renderSettingsTab();
      });
    });
    return;
  }

  if (activeSettingsTab === "game-library") {
    const status = launchersStatusCache || {};
    container.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <div>
          <div class="vortex-sec-title">STOREFRONT &amp; LAUNCHER PATHS</div>
          <div class="vortex-sec-sub" style="margin-bottom:0;">Base launcher folders detected locally across available drives.</div>
        </div>
        <button id="rescan-launchers-btn" class="vortex-btn-sm" type="button">Re-check</button>
      </div>
      ${LIBRARY_PLATFORMS.map((item) => {
        const found = Boolean(status[item.key]);
        return `
          <div class="vortex-row-card">
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="vortex-row-title">${item.label}</span>
              <span class="vortex-pill ${found ? "vortex-pill-ok" : "vortex-pill-no"}">${found ? "INSTALLED" : "NOT FOUND"}</span>
            </div>
            <span style="font-size:12px;color:#8b8d93;">${found ? "Base folder found" : "Not detected"}</span>
          </div>
        `;
      }).join("")}
    `;

    container.querySelector("#rescan-launchers-btn").addEventListener("click", async () => {
      launchersStatusCache = await window.vortexAPI.checkLaunchersStatus();
      renderSettingsTab();
    });
    return;
  }

  if (activeSettingsTab === "game-metadata") {
    const ms = appSettings.metadataSettings;
    container.innerHTML = `
      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-title">Refresh game metadata</div>
          <div class="vortex-row-desc">Update game covers and artwork in your library.</div>
        </div>
        <button id="refresh-meta-btn" class="vortex-btn-sm" type="button">↻ Refresh</button>
      </div>

      <div class="vortex-sec-title" style="margin-top:18px;">AUTOMATIC UPDATES</div>
      <div class="vortex-sec-sub">Choose what happens after Vortex scans your library.</div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-title">Auto-backfill existing library</div>
          <div class="vortex-row-desc">Refresh artwork for the full library instead of only newly detected games.</div>
        </div>
        <label class="vortex-switch">
          <input type="checkbox" id="opt-backfill" ${ms.autoBackfill ? "checked" : ""}>
          <span class="vortex-slider-track"></span>
        </label>
      </div>

      <div class="vortex-sec-title" style="margin-top:18px;">PROVIDERS ORDER</div>
      <div class="vortex-sec-sub">The provider at the top has priority. Use the arrows to change the order.</div>

      ${ms.providers.map((prov, idx) => `
        <div class="vortex-row-card">
          <div>
            <div class="vortex-row-title">${prov.name}</div>
            <div class="vortex-row-desc">${prov.desc}</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <button class="vortex-btn-sm prov-up" data-idx="${idx}" type="button" ${idx === 0 ? "disabled" : ""}>⌃</button>
            <button class="vortex-btn-sm prov-down" data-idx="${idx}" type="button" ${idx === ms.providers.length - 1 ? "disabled" : ""}>⌄</button>
            <label class="vortex-switch">
              <input type="checkbox" class="prov-toggle" data-idx="${idx}" ${prov.enabled ? "checked" : ""}>
              <span class="vortex-slider-track"></span>
            </label>
          </div>
        </div>
      `).join("")}
    `;

    container.querySelector("#refresh-meta-btn").addEventListener("click", async () => {
      await loadAllArtworks(true);
    });
    container.querySelector("#opt-backfill").addEventListener("change", async (e) => {
      appSettings.metadataSettings.autoBackfill = e.target.checked;
      await persistSettings();
    });
    container.querySelectorAll(".prov-up").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const i = Number(btn.dataset.idx);
        if (i <= 0) return;
        const arr = appSettings.metadataSettings.providers;
        [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
        await persistSettings();
        renderSettingsTab();
      });
    });
    container.querySelectorAll(".prov-down").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const i = Number(btn.dataset.idx);
        const arr = appSettings.metadataSettings.providers;
        if (i >= arr.length - 1) return;
        [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]];
        await persistSettings();
        renderSettingsTab();
      });
    });
    container.querySelectorAll(".prov-toggle").forEach((input) => {
      input.addEventListener("change", async (e) => {
        const i = Number(e.target.dataset.idx);
        appSettings.metadataSettings.providers[i].enabled = e.target.checked;
        await persistSettings();
      });
    });
    return;
  }

  if (activeSettingsTab === "my-account") {
    const acc = appSettings.account || { name: "rytoner", email: "—", plan: "FREE" };
    container.innerHTML = `
      <div class="vortex-sec-title">ACCOUNT INFORMATION</div>
      <div class="vortex-sec-sub">View your account details and manage your session.</div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-desc" style="margin-top:0;">NAME</div>
          <div class="vortex-row-title">${acc.name || "rytoner"}</div>
        </div>
      </div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-desc" style="margin-top:0;">EMAIL</div>
          <div class="vortex-row-title">${acc.email || "—"}</div>
        </div>
      </div>

      <div class="vortex-row-card">
        <div>
          <div class="vortex-row-desc" style="margin-top:0;">PLAN</div>
          <span class="vortex-pill vortex-pill-no">${acc.plan || "FREE"}</span>
        </div>
      </div>

      <div class="vortex-premium-banner">
        <div>
          <div>Vortex · BOTLIQ Suite</div>
          <div style="font-size:12px;font-weight:500;opacity:0.85;">Custom artwork, animated grids &amp; multi-launcher sync.</div>
        </div>
        <span>→</span>
      </div>

      <button id="settings-logout-btn" class="vortex-btn-danger" type="button">⇥ Logout</button>
    `;

    container.querySelector("#settings-logout-btn").addEventListener("click", async () => {
      appSettings.account = null;
      await persistSettings();
      closeSettingsModal();
      showAuthScreen();
    });
    return;
  }

  if (activeSettingsTab === "about") {
    container.innerHTML = `
      <div style="text-align:center;margin-bottom:20px;">
        <div class="vortex-row-title" style="font-size:18px;">Vortex</div>
        <div class="vortex-row-desc">Developed by Rytoner · BOTLIQ</div>
      </div>

      <div class="vortex-sec-title">VERSION</div>
      <div class="vortex-sec-sub">Application build and update channel.</div>

      <div class="vortex-row-card">
        <span class="vortex-row-title">v1.0.0-beta</span>
        <button id="about-rescan-btn" class="vortex-btn-sm" type="button">Scan Library</button>
      </div>

      <div class="vortex-sec-title" style="margin-top:18px;">SUPPORT</div>
      <div class="vortex-sec-sub">Quick actions for your local Vortex library.</div>
      <div class="vortex-row-card">
        <span class="vortex-row-desc" style="margin-top:0;">Use Scan &amp; Refresh or Re-check in Game Library to detect newly installed games.</span>
      </div>
    `;

    container.querySelector("#about-rescan-btn").addEventListener("click", async () => {
      closeSettingsModal();
      await scanAndRenderGames();
    });
  }
}

// Modal de carátulas
function renderArtworkModalGrid() {
  const grid = document.getElementById("artwork-grid");
  if (!grid) return;

  const list = artModalKind === "hero" ? artModalOptions.heroes : artModalOptions.covers;
  const filtered = list.filter((item) => {
    if (artModalAnimFilter === "animated") return Boolean(item.animated);
    if (artModalAnimFilter === "static") return !item.animated;
    return true;
  });

  if (!filtered.length) {
    grid.innerHTML = `<div class="detail-empty" style="grid-column:1/-1;">No hay opciones con este filtro.</div>`;
    return;
  }

  grid.innerHTML = filtered.map((item) => `
    <button class="art-option" data-url="${item.url}" type="button" title="${item.animated ? "Animada" : "Estática"}">
      <img src="${item.thumb || item.url}" alt="" loading="lazy" />
    </button>
  `).join("");

  grid.querySelectorAll(".art-option").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!artModalGame) return;
      const statusEl = document.getElementById("artwork-status");
      if (statusEl) statusEl.textContent = "Aplicando...";
      const res = await window.vortexAPI.applyArtworkChoice({
        title: artModalGame.title,
        steamAppId: artModalGame.steamAppId,
        kind: artModalKind,
        url: btn.dataset.url
      });
      if (res?.ok) {
        artworkMap[artModalGame.id] = {
          ...(artworkMap[artModalGame.id] || {}),
          ...res
        };
        renderGamesGrid();
        document.getElementById("artwork-modal")?.classList.add("hidden");
        setToast(`Carátula actualizada para ${artModalGame.title}`);
      } else if (statusEl) {
        statusEl.textContent = res?.error || "No se pudo aplicar";
      }
    });
  });
}

async function openArtworkModalForGame(game) {
  if (!game) return;
  artModalGame = game;
  artModalKind = "cover";
  artModalAnimFilter = "all";
  artModalOptions = { covers: [], heroes: [] };

  document.getElementById("artwork-modal-title").textContent = `Opciones de carátula — ${game.title}`;
  document.getElementById("artwork-status").textContent = "Buscando en SteamGridDB...";
  document.getElementById("artwork-grid").innerHTML = "";
  document.getElementById("artwork-modal")?.classList.remove("hidden");

  const res = await window.vortexAPI.listArtworkOptions({
    title: game.title,
    steamAppId: game.steamAppId,
    apiKey: appSettings.sgdbApiKey
  });

  if (!res?.ok) {
    document.getElementById("artwork-status").textContent = res?.error || "Error al consultar opciones";
    return;
  }

  artModalOptions = {
    covers: res.covers || [],
    heroes: res.heroes || []
  };
  document.getElementById("artwork-status").textContent = `Resultados: ${res.sgdbGameName || game.title}`;
  renderArtworkModalGrid();
}

// Eventos generales
document.addEventListener("DOMContentLoaded", async () => {
  if (window.vortexAPI?.loadSettings) {
    const loaded = await window.vortexAPI.loadSettings();
    appSettings = ensureSettingsStructure(loaded);
  }
  updateAccountUI();
  applyGridVisualSettings();

  // Controles ventana
  document.getElementById("win-min-btn")?.addEventListener("click", () => window.vortexAPI?.windowControl("minimize"));
  document.getElementById("win-max-btn")?.addEventListener("click", () => window.vortexAPI?.windowControl("maximize"));
  document.getElementById("win-close-btn")?.addEventListener("click", () => window.vortexAPI?.windowControl("close"));

  // Auth
  document.getElementById("send-code-btn")?.addEventListener("click", async () => {
    const name = document.getElementById("auth-name")?.value.trim() || "Jugador";
    const email = document.getElementById("auth-email")?.value.trim() || "";
    const statusEl = document.getElementById("auth-status");
    if (!email || !email.includes("@")) {
      if (statusEl) statusEl.textContent = "Introduce un correo válido.";
      return;
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    pendingVerification = { name, email, code };
    if (statusEl) statusEl.textContent = "Enviando código...";

    const res = await window.vortexAPI.sendVerificationEmail({ to: email, name, code });
    if (res?.ok) {
      document.getElementById("verify-box")?.classList.remove("hidden");
      if (statusEl) statusEl.textContent = "Código enviado. Revisa tu bandeja de entrada.";
    } else if (statusEl) {
      statusEl.textContent = res?.error || "No se pudo enviar el correo.";
    }
  });

  document.getElementById("confirm-code-btn")?.addEventListener("click", async () => {
    const inputVal = document.getElementById("verify-code-input")?.value.trim();
    const statusEl = document.getElementById("auth-status");
    if (!pendingVerification || inputVal !== pendingVerification.code) {
      if (statusEl) statusEl.textContent = "Código incorrecto.";
      return;
    }

    appSettings.account = {
      name: pendingVerification.name,
      email: pendingVerification.email,
      plan: "FREE",
      verified: true
    };
    pendingVerification = null;
    await persistSettings();
    await scanAndRenderGames();
  });

  document.getElementById("sidebar-logout-btn")?.addEventListener("click", async () => {
    appSettings.account = null;
    await persistSettings();
    showAuthScreen();
  });

  // Filtros y búsqueda
  document.getElementById("search-input")?.addEventListener("input", (e) => {
    searchQuery = e.target.value;
    renderGamesGrid();
  });

  document.getElementById("platform-filter")?.addEventListener("change", (e) => {
    activeFilter = e.target.value;
    document.querySelectorAll(".sidebar .nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.filter === activeFilter);
    });
    renderGamesGrid();
  });

  document.querySelectorAll(".sidebar .nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeFilter = btn.dataset.filter;
      const selectEl = document.getElementById("platform-filter");
      if (selectEl) selectEl.value = activeFilter;
      document.querySelectorAll(".sidebar .nav-item").forEach((b) => {
        b.classList.toggle("active", b.dataset.filter === activeFilter);
      });
      renderGamesGrid();
    });
  });

  document.getElementById("scan-refresh-btn")?.addEventListener("click", async () => {
    await scanAndRenderGames();
  });

  document.getElementById("toggle-collapse-btn")?.addEventListener("click", () => {
    document.getElementById("sidebar")?.classList.toggle("collapsed");
  });

  // Detalles del juego
  document.getElementById("detail-play-btn")?.addEventListener("click", async () => {
    const game = allGames.find((g) => g.id === selectedGameId);
    if (!game) return;
    const useClient = appSettings.launchPreferences?.[game.platform] !== false;
    setToast(`Lanzando ${game.title}...`);
    const res = await window.vortexAPI.launchGame(game, { useClient });
    if (!res?.ok) setToast(res?.error || "Error al lanzar");
  });

  document.getElementById("detail-folder-btn")?.addEventListener("click", async () => {
    const game = allGames.find((g) => g.id === selectedGameId);
    if (game?.installDir) await window.vortexAPI.openFolder(game.installDir);
  });

  document.getElementById("detail-art-btn")?.addEventListener("click", async () => {
    const game = allGames.find((g) => g.id === selectedGameId);
    if (game) await openArtworkModalForGame(game);
  });

  document.getElementById("copy-uri-btn")?.addEventListener("click", () => {
    const game = allGames.find((g) => g.id === selectedGameId);
    if (!game?.uri) return;
    navigator.clipboard?.writeText(game.uri);
    setToast("URI copiada");
  });

  // Modal Añadir juego
  document.getElementById("open-add-game-btn")?.addEventListener("click", () => {
    document.getElementById("add-game-modal")?.classList.remove("hidden");
  });
  document.getElementById("close-add-game-btn")?.addEventListener("click", () => {
    document.getElementById("add-game-modal")?.classList.add("hidden");
  });
  document.getElementById("save-custom-game-btn")?.addEventListener("click", async () => {
    const title = document.getElementById("custom-game-title")?.value.trim();
    const uri = document.getElementById("custom-game-uri")?.value.trim();
    if (!title || !uri) return;

    const newItem = {
      id: `local-${Date.now()}`,
      title,
      platform: "Local",
      installed: true,
      developer: "Custom",
      publisher: "Local",
      genre: "PC Game",
      uri,
      installDir: /^[a-zA-Z]:\\/.test(uri) ? uri : "",
      description: "Juego añadido manualmente."
    };

    appSettings.customGames.push(newItem);
    await persistSettings();
    document.getElementById("custom-game-title").value = "";
    document.getElementById("custom-game-uri").value = "";
    document.getElementById("add-game-modal")?.classList.add("hidden");
    await scanAndRenderGames();
  });

  // Modal Cuentas de Steam
  document.getElementById("steam-account-btn")?.addEventListener("click", async () => {
    const modal = document.getElementById("steam-accounts-modal");
    const listEl = document.getElementById("steam-accounts-list");
    modal?.classList.remove("hidden");
    if (listEl) listEl.innerHTML = `<div class="detail-empty">Cargando cuentas de Steam...</div>`;

    const res = await window.vortexAPI.getSteamAccounts();
    if (!res?.ok) {
      if (listEl) listEl.innerHTML = `<div class="detail-empty">${res?.error || "No disponible"}</div>`;
      return;
    }

    if (listEl) {
      listEl.innerHTML = res.accounts.map((acc) => `
        <div class="steam-acc-row">
          <div>
            <div class="vortex-row-title">${acc.personaName} ${acc.mostRecent ? "(Activa)" : ""}</div>
            <div class="vortex-row-desc">${acc.accountName} · ${acc.steamId64}</div>
          </div>
          <button class="btn-orange switch-steam-btn" data-acc="${acc.accountName}" type="button">Cambiar</button>
        </div>
      `).join("");

      listEl.querySelectorAll(".switch-steam-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await window.vortexAPI.switchSteamAccount(btn.dataset.acc);
          modal?.classList.add("hidden");
          setToast(`Cambiando a cuenta de Steam: ${btn.dataset.acc}`);
        });
      });
    }
  });
  document.getElementById("close-steam-modal-btn")?.addEventListener("click", () => {
    document.getElementById("steam-accounts-modal")?.classList.add("hidden");
  });

  // Modal Carátulas
  document.getElementById("close-artwork-modal-btn")?.addEventListener("click", () => {
    document.getElementById("artwork-modal")?.classList.add("hidden");
  });
  document.getElementById("art-kind-cover")?.addEventListener("click", () => {
    artModalKind = "cover";
    document.getElementById("art-kind-cover")?.classList.add("primary-pill");
    document.getElementById("art-kind-hero")?.classList.remove("primary-pill");
    renderArtworkModalGrid();
  });
  document.getElementById("art-kind-hero")?.addEventListener("click", () => {
    artModalKind = "hero";
    document.getElementById("art-kind-hero")?.classList.add("primary-pill");
    document.getElementById("art-kind-cover")?.classList.remove("primary-pill");
    renderArtworkModalGrid();
  });
  document.getElementById("art-anim-all")?.addEventListener("click", () => {
    artModalAnimFilter = "all";
    renderArtworkModalGrid();
  });
  document.getElementById("art-anim-yes")?.addEventListener("click", () => {
    artModalAnimFilter = "animated";
    renderArtworkModalGrid();
  });
  document.getElementById("art-anim-no")?.addEventListener("click", () => {
    artModalAnimFilter = "static";
    renderArtworkModalGrid();
  });

  // Modal Settings
  document.getElementById("open-settings-btn")?.addEventListener("click", () => openSettingsModal("general"));
  document.getElementById("close-settings-btn")?.addEventListener("click", closeSettingsModal);
  document.getElementById("settings-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "settings-modal") closeSettingsModal();
  });
  document.querySelectorAll(".vortex-nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeSettingsTab = btn.dataset.tab;
      renderSettingsTab();
    });
  });

  if (appSettings.account?.verified && appSettings.general?.autoScanOnStartup !== false) {
    await scanAndRenderGames();
  }
});