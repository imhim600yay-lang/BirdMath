const BIRD_MATH_CONFIG = {
  SUPABASE_URL: "https://YOUR_PROJECT_REF.supabase.co",
  SUPABASE_ANON_KEY: "YOUR_SUPABASE_ANON_KEY",
  GAMES_JSON_PATH: "games.json",
  CATEGORIES: [
    "All Games",
    "Action",
    "Arcade",
    "Sports",
    "Racing",
    "Puzzle",
    "Multiplayer",
    "Casual",
    "Strategy"
  ],
  SAVE_THROTTLE_MS: 3000,
  IFRAME_TIMEOUT_MS: 12000
};

const STORAGE_KEYS = {
  GUEST_SAVES: "birdmath_guest_saves_v1",
  GUEST_FAVORITES: "birdmath_guest_favorites_v1",
  GUEST_RECENT: "birdmath_guest_recent_v1",
  GUEST_PLAYS: "birdmath_guest_plays_v1",
  CONFIG_BANNER_DISMISSED: "birdmath_cfg_dismissed_v1"
};

const state = {
  games: [],
  activeCategory: "All Games",
  searchQuery: "",
  activeGame: null,
  activeGameOrigin: null,
  iframeLoadTimer: null,
  supabase: null,
  supabaseConfigured: false,
  session: null,
  user: null,
  profile: null,
  favorites: new Set(),
  recentIds: [],
  cloudSaves: {},
  gameStats: {},
  guestTotalPlays: 0,
  pendingVerifyEmail: "",
  resendCooldownTimer: null,
  lastSaveAttemptAt: 0,
  pendingSaveTimeout: null,
  pendingSaveGameId: null
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function showToast(message, type = "info") {
  const container = $("toast-container");
  const toast = document.createElement("div");
  toast.className = `toast toast--${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3600);
}

function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

const isEmailVerified = () => Boolean(state.user && state.user.email_confirmed_at);
const canCloudSync = () =>
  Boolean(state.supabaseConfigured && state.supabase && state.user && isEmailVerified() && navigator.onLine);
const resolveRelativeUrl = (path) => new URL(path, window.location.href).href;

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function loadGuestDataIntoState() {
  const favs = readJsonStorage(STORAGE_KEYS.GUEST_FAVORITES, []);
  const recent = readJsonStorage(STORAGE_KEYS.GUEST_RECENT, []);
  state.favorites = new Set(Array.isArray(favs) ? favs : []);
  state.recentIds = Array.isArray(recent) ? recent : [];
  state.cloudSaves = readJsonStorage(STORAGE_KEYS.GUEST_SAVES, {});
  state.gameStats = {};
  state.guestTotalPlays = Number(readJsonStorage(STORAGE_KEYS.GUEST_PLAYS, 0)) || 0;
}

function initSupabase() {
  const url = BIRD_MATH_CONFIG.SUPABASE_URL;
  const key = BIRD_MATH_CONFIG.SUPABASE_ANON_KEY;
  const configured =
    Boolean(window.supabase && window.supabase.createClient) &&
    url &&
    key &&
    !url.includes("YOUR_PROJECT_REF") &&
    !key.includes("YOUR_SUPABASE_ANON_KEY");

  state.supabaseConfigured = configured;
  if (!configured) {
    if (!localStorage.getItem(STORAGE_KEYS.CONFIG_BANNER_DISMISSED)) {
      $("supabase-config-banner").classList.remove("hidden");
    }
    return;
  }

  state.supabase = window.supabase.createClient(url, key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });

  state.supabase.auth.onAuthStateChange(async (event, session) => {
    state.session = session;
    state.user = session ? session.user : null;

    if (event === "PASSWORD_RECOVERY") {
      await syncAuthenticatedUserData();
      updateAuthUI();
      openDashboardModal();
      showToast("Recovery verified. Set your new password under Account Settings.", "success");
      return;
    }

    if (state.user) {
      await syncAuthenticatedUserData();
    } else {
      state.profile = null;
      loadGuestDataIntoState();
    }

    updateAuthUI();
    updatePlayerSaveBadge();
    updateFavoriteButtonUI();
    if (state.activeGame) sendSaveDataToActiveGame();
  });
}

async function restoreSessionOnBoot() {
  if (!state.supabaseConfigured || !state.supabase) {
    loadGuestDataIntoState();
    updateAuthUI();
    return;
  }
  try {
    const { data, error } = await state.supabase.auth.getSession();
    if (error) throw error;
    state.session = data.session;
    state.user = data.session ? data.session.user : null;
    if (state.user) await syncAuthenticatedUserData();
    else loadGuestDataIntoState();
  } catch (err) {
    console.warn("Session restore failed:", err.message);
    loadGuestDataIntoState();
  }
  updateAuthUI();
}

async function syncAuthenticatedUserData() {
  if (!state.supabase || !state.user) return;
  try {
    const [profileRes, favRes, recentRes, savesRes, statsRes] = await Promise.all([
      state.supabase.from("profiles").select("id, username, created_at").eq("id", state.user.id).maybeSingle(),
      state.supabase.from("favorite_games").select("game_id").eq("user_id", state.user.id),
      state.supabase
        .from("recently_played")
        .select("game_id, played_at")
        .eq("user_id", state.user.id)
        .order("played_at", { ascending: false })
        .limit(12),
      state.supabase
        .from("game_saves")
        .select("game_id, progress_data, current_level, high_score, achievements, settings, last_played_at")
        .eq("user_id", state.user.id),
      state.supabase
        .from("game_stats")
        .select("game_id, play_count, best_score, last_played_at")
        .eq("user_id", state.user.id)
    ]);

    state.profile = profileRes.data || {
      id: state.user.id,
      username:
        (state.user.user_metadata && state.user.user_metadata.username) ||
        state.user.email.split("@")[0],
      created_at: state.user.created_at
    };
    state.favorites = new Set((favRes.data || []).map((r) => r.game_id));
    state.recentIds = (recentRes.data || []).map((r) => r.game_id);

    const savesMap = {};
    (savesRes.data || []).forEach((r) => {
      savesMap[r.game_id] = {
        currentLevel: r.current_level || 1,
        highScore: r.high_score || 0,
        progressData: r.progress_data || {},
        achievements: r.achievements || [],
        settings: r.settings || {},
        lastPlayedAt: r.last_played_at
      };
    });
    state.cloudSaves = savesMap;

    const statsMap = {};
    (statsRes.data || []).forEach((r) => {
      statsMap[r.game_id] = {
        playCount: Number(r.play_count || 0),
        bestScore: Number(r.best_score || 0),
        lastPlayedAt: r.last_played_at
      };
    });
    state.gameStats = statsMap;
  } catch (err) {
    console.error("Failed syncing user data:", err);
    showToast("Could not sync some account data.", "error");
  }
}

function updateAuthUI() {
  const loggedIn = Boolean(state.user);
  $("auth-nav-btn").classList.toggle("hidden", loggedIn);
  $("profile-nav-btn").classList.toggle("hidden", !loggedIn);
  $("guest-notice-bar").classList.toggle("hidden", loggedIn);
  if (state.activeGame) $("player-guest-bar").classList.toggle("hidden", loggedIn);

  if (loggedIn) {
    const username =
      (state.profile && state.profile.username) ||
      (state.user.user_metadata && state.user.user_metadata.username) ||
      state.user.email.split("@")[0];
    $("profile-nav-username").textContent = username;
    $("profile-nav-initial").textContent = username.slice(0, 1).toUpperCase();
  }
}

async function loadGameCatalog() {
  $("catalog-error").classList.add("hidden");
  try {
    const res = await fetch(BIRD_MATH_CONFIG.GAMES_JSON_PATH, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status} while fetching games.json`);
    const data = await res.json();
    if (!data || !Array.isArray(data.games)) throw new Error('Invalid games.json format: expected { "games": [...] }');

    state.games = data.games.map((g) => ({
      id: String(g.id),
      title: String(g.title || "Untitled Game"),
      description: String(g.description || ""),
      category: String(g.category || "Arcade"),
      thumbnail: String(g.thumbnail || ""),
      url: String(g.url || ""),
      dateAdded: g.dateAdded || "2025-01-01",
      featured: Boolean(g.featured),
      popularity: Number(g.popularity || 0),
      supportsSave: Boolean(g.supportsSave),
      iframe: { allowFullscreen: g.iframe?.allowFullscreen !== false, loading: g.iframe?.loading || "lazy" }
    }));

    renderCategoryFilters();
    renderCatalogSections();
    handleRouteChange();
  } catch (err) {
    console.error("Catalog load error:", err);
    $("catalog-error-msg").textContent = err.message || "Failed to load games.json.";
    $("catalog-error").classList.remove("hidden");
  }
}

function renderCategoryFilters() {
  const pillsContainer = $("category-pills");
  const dropdown = $("categories-dropdown");
  const mobileCats = $("mobile-categories-list");
  pillsContainer.innerHTML = "";
  dropdown.innerHTML = "";
  mobileCats.innerHTML = "";

  BIRD_MATH_CONFIG.CATEGORIES.forEach((cat) => {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = `category-pill${state.activeCategory === cat ? " active" : ""}`;
    pill.textContent = cat;
    pill.setAttribute("role", "tab");
    pill.setAttribute("aria-selected", String(state.activeCategory === cat));
    pill.addEventListener("click", () => selectCategory(cat));
    pillsContainer.appendChild(pill);

    const dropItem = document.createElement("button");
    dropItem.type = "button";
    dropItem.className = `dropdown-item${state.activeCategory === cat ? " active" : ""}`;
    const count =
      cat === "All Games"
        ? state.games.length
        : state.games.filter((g) => g.category.toLowerCase() === cat.toLowerCase()).length;
    dropItem.innerHTML = `<span>${escapeHtml(cat)}</span><span>${count}</span>`;
    dropItem.addEventListener("click", () => {
      closeDropdowns();
      selectCategory(cat, true);
    });
    dropdown.appendChild(dropItem);

    const mobBtn = document.createElement("button");
    mobBtn.type = "button";
    mobBtn.className = `category-pill${state.activeCategory === cat ? " active" : ""}`;
    mobBtn.textContent = cat;
    mobBtn.addEventListener("click", () => {
      $("mobile-nav").classList.add("hidden");
      $("mobile-menu-btn").setAttribute("aria-expanded", "false");
      selectCategory(cat, true);
    });
    mobileCats.appendChild(mobBtn);
  });
}

function selectCategory(category, scrollToCatalog = false) {
  state.activeCategory = category;
  if ($("home-view").classList.contains("hidden")) exitPlayerView();
  renderCategoryFilters();
  renderAllGamesGrid();
  if (scrollToCatalog) $("all-games-section").scrollIntoView({ behavior: "smooth", block: "start" });
}

function getFilteredGames() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.games.filter((game) => {
    const matchesCategory =
      state.activeCategory === "All Games" ||
      game.category.toLowerCase() === state.activeCategory.toLowerCase();
    const matchesSearch =
      !q ||
      game.title.toLowerCase().includes(q) ||
      game.category.toLowerCase().includes(q) ||
      game.description.toLowerCase().includes(q);
    return matchesCategory && matchesSearch;
  });
}

function createGameCard(game) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "game-card";
  card.setAttribute("aria-label", `Play ${game.title}`);

  const thumbWrap = document.createElement("div");
  thumbWrap.className = "game-thumb-wrap";

  const img = document.createElement("img");
  img.className = "game-thumb";
  img.src = game.thumbnail;
  img.alt = `${game.title} thumbnail`;
  img.loading = "lazy";
  img.addEventListener("error", () => {
    thumbWrap.innerHTML = `<div class="game-thumb-fallback">${escapeHtml(game.title)}</div>`;
  });
  thumbWrap.appendChild(img);

  const body = document.createElement("div");
  body.className = "game-card-body";
  const popText = game.popularity > 0 ? `${game.popularity.toLocaleString()} plays` : "New";
  body.innerHTML = `
    <div class="game-card-top"><h3 class="game-title">${escapeHtml(game.title)}</h3></div>
    <div class="game-meta-row"><span class="badge">${escapeHtml(game.category)}</span><span>${escapeHtml(popText)}</span></div>
  `;

  card.appendChild(thumbWrap);
  card.appendChild(body);
  card.addEventListener("click", () => launchGame(game.id));
  return card;
}

function renderGrid(containerId, gamesList) {
  const container = $(containerId);
  container.innerHTML = "";
  const frag = document.createDocumentFragment();
  gamesList.forEach((g) => frag.appendChild(createGameCard(g)));
  container.appendChild(frag);
}

function renderCatalogSections() {
  const isFiltering = Boolean(state.searchQuery.trim() || state.activeCategory !== "All Games");
  $("featured-section").classList.toggle("hidden", isFiltering);
  $("popular-section").classList.toggle("hidden", isFiltering);
  $("recent-section").classList.toggle("hidden", isFiltering);

  if (!isFiltering) {
    renderGrid("featured-grid", state.games.filter((g) => g.featured).slice(0, 4));
    renderGrid("popular-grid", [...state.games].sort((a, b) => b.popularity - a.popularity).slice(0, 4));
    renderGrid("recent-grid", [...state.games].sort((a, b) => new Date(b.dateAdded) - new Date(a.dateAdded)).slice(0, 4));
  }
  renderAllGamesGrid();
}

function renderAllGamesGrid() {
  const isFiltering = Boolean(state.searchQuery.trim() || state.activeCategory !== "All Games");
  $("featured-section").classList.toggle("hidden", isFiltering);
  $("popular-section").classList.toggle("hidden", isFiltering);
  $("recent-section").classList.toggle("hidden", isFiltering);

  const filtered = getFilteredGames();
  $("all-games-count").textContent = `${filtered.length} ${filtered.length === 1 ? "game" : "games"}`;
  renderGrid("all-games-grid", filtered);
  $("catalog-empty").classList.toggle("hidden", filtered.length > 0 || state.games.length === 0);
}

async function launchGame(gameId, updateHash = true) {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) {
    showToast("Requested game was not found.", "error");
    return;
  }

  flushPendingSave();
  state.activeGame = game;
  if (updateHash) window.location.hash = `game/${encodeURIComponent(game.id)}`;

  $("home-view").classList.add("hidden");
  $("player-view").classList.remove("hidden");
  $("player-game-title").textContent = game.title;
  $("player-game-category").textContent = game.category;
  $("player-description").textContent = game.description;
  $("player-guest-bar").classList.toggle("hidden", Boolean(state.user));

  updatePlayerSaveBadge();
  updateFavoriteButtonUI();
  recordRecentlyPlayed(game.id);
  await loadGameIntoIframe(game);
}

async function loadGameIntoIframe(game) {
  const iframe = $("player-iframe");
  const loadingEl = $("player-loading");
  const errorEl = $("player-error");

  clearTimeout(state.iframeLoadTimer);
  errorEl.classList.add("hidden");
  loadingEl.classList.remove("hidden");
  iframe.src = "about:blank";

  try {
    const resolvedUrl = resolveRelativeUrl(game.url);
    state.activeGameOrigin = new URL(resolvedUrl).origin;

    if (state.activeGameOrigin === window.location.origin) {
      const probe = await fetch(resolvedUrl, { method: "GET" });
      if (!probe.ok) throw new Error(`Game file returned status ${probe.status}.`);
    }

    iframe.setAttribute("loading", game.iframe.loading || "eager");
    iframe.allowFullscreen = Boolean(game.iframe.allowFullscreen);

    state.iframeLoadTimer = setTimeout(() => {
      loadingEl.classList.add("hidden");
      $("player-error-msg").textContent = "The game took too long to respond.";
      errorEl.classList.remove("hidden");
    }, BIRD_MATH_CONFIG.IFRAME_TIMEOUT_MS);

    iframe.onload = () => {
      if (!state.activeGame || state.activeGame.id !== game.id || iframe.src === "about:blank") return;
      clearTimeout(state.iframeLoadTimer);
      loadingEl.classList.add("hidden");
      sendSaveDataToActiveGame();
      try { iframe.focus(); } catch {}
    };

    iframe.onerror = () => {
      clearTimeout(state.iframeLoadTimer);
      loadingEl.classList.add("hidden");
      $("player-error-msg").textContent = "Unable to render the game frame.";
      errorEl.classList.remove("hidden");
    };

    iframe.src = resolvedUrl;
  } catch (err) {
    clearTimeout(state.iframeLoadTimer);
    loadingEl.classList.add("hidden");
    $("player-error-msg").textContent = err.message || "Missing or unreachable game file.";
    errorEl.classList.remove("hidden");
  }
}

function exitPlayerView(updateHash = true) {
  flushPendingSave();
  clearTimeout(state.iframeLoadTimer);
  state.activeGame = null;
  state.activeGameOrigin = null;
  const iframe = $("player-iframe");
  iframe.onload = null;
  iframe.src = "about:blank";
  $("player-view").classList.add("hidden");
  $("home-view").classList.remove("hidden");
  if (updateHash && window.location.hash.startsWith("#game/")) window.location.hash = "home";
}

function updatePlayerSaveBadge(statusOverride = null) {
  const badge = $("player-save-badge");
  const game = state.activeGame;
  if (!game) return;
  badge.className = "save-badge";

  if (!game.supportsSave) {
    badge.textContent = "Cloud save unavailable for this game";
    return;
  }
  if (statusOverride === "saving") { badge.textContent = "Saving progress..."; return; }
  if (statusOverride === "error") { badge.classList.add("save-badge--error"); badge.textContent = "Save failed"; return; }

  if (canCloudSync()) {
    badge.classList.add("save-badge--cloud");
    badge.textContent = statusOverride === "saved" ? "Cloud synced" : "Cloud save active";
  } else if (state.user && !isEmailVerified()) {
    badge.classList.add("save-badge--local");
    badge.textContent = "Verify email for cloud save (local active)";
  } else {
    badge.classList.add("save-badge--local");
    badge.textContent = "Guest local save";
  }
}

function getSavedProgressForGame(gameId) {
  if (state.cloudSaves[gameId]) return state.cloudSaves[gameId];
  return readJsonStorage(STORAGE_KEYS.GUEST_SAVES, {})[gameId] || null;
}

function sendSaveDataToActiveGame() {
  const iframe = $("player-iframe");
  const game = state.activeGame;
  if (!iframe || !iframe.contentWindow || !game || !game.supportsSave) return;
  iframe.contentWindow.postMessage(
    { type: "BIRD_MATH_LOAD_SAVE", gameId: game.id, mode: canCloudSync() ? "cloud" : "local", saveData: getSavedProgressForGame(game.id) },
    state.activeGameOrigin || window.location.origin
  );
}

window.addEventListener("message", (event) => {
  const iframe = $("player-iframe");
  if (!state.activeGame || !iframe || event.source !== iframe.contentWindow) return;
  if (state.activeGameOrigin && event.origin !== state.activeGameOrigin) return;
  const msg = event.data;
  if (!msg || typeof msg !== "object" || msg.gameId !== state.activeGame.id) return;

  if (msg.type === "BIRD_MATH_READY" || msg.type === "BIRD_MATH_REQUEST_LOAD") sendSaveDataToActiveGame();
  else if (msg.type === "BIRD_MATH_SAVE") handleIncomingGameSave(state.activeGame, msg.payload);
});

function sanitizeSavePayload(payload, existing) {
  const prev = existing || { currentLevel: 1, highScore: 0, progressData: {}, achievements: [], settings: {} };
  const raw = payload && typeof payload === "object" ? payload : {};
  const level = Math.max(1, Math.min(9999, Number(raw.currentLevel ?? prev.currentLevel) || 1));
  const incomingScore = Math.max(0, Math.min(999999999, Number(raw.highScore ?? 0) || 0));
  const bestScore = Math.max(prev.highScore || 0, incomingScore);
  const mergedAchievements = Array.isArray(raw.achievements)
    ? [...new Set([...(prev.achievements || []), ...raw.achievements])].slice(0, 50)
    : prev.achievements || [];

  return {
    currentLevel: level,
    highScore: bestScore,
    progressData: raw.progressData && typeof raw.progressData === "object" ? { ...(prev.progressData || {}), ...raw.progressData } : prev.progressData || {},
    achievements: mergedAchievements,
    settings: raw.settings && typeof raw.settings === "object" ? { ...(prev.settings || {}), ...raw.settings } : prev.settings || {},
    lastPlayedAt: new Date().toISOString()
  };
}

function flushPendingSave() {
  if (state.pendingSaveTimeout && state.pendingSaveGameId) {
    clearTimeout(state.pendingSaveTimeout);
    const gid = state.pendingSaveGameId;
    state.pendingSaveTimeout = null;
    state.pendingSaveGameId = null;
    if (canCloudSync() && state.cloudSaves[gid]) persistCloudSave(gid, state.cloudSaves[gid]);
  }
}

function handleIncomingGameSave(game, payload) {
  if (!game.supportsSave) return;
  const existing = getSavedProgressForGame(game.id);
  const cleanSave = sanitizeSavePayload(payload, existing);
  state.cloudSaves[game.id] = cleanSave;

  if (!canCloudSync()) {
    const guestSaves = readJsonStorage(STORAGE_KEYS.GUEST_SAVES, {});
    guestSaves[game.id] = cleanSave;
    writeJsonStorage(STORAGE_KEYS.GUEST_SAVES, guestSaves);
    updatePlayerSaveBadge("saved");
    ackGameSave(game.id, true, "local");
    return;
  }

  const elapsed = Date.now() - state.lastSaveAttemptAt;
  clearTimeout(state.pendingSaveTimeout);
  if (elapsed >= BIRD_MATH_CONFIG.SAVE_THROTTLE_MS || cleanSave.highScore > (existing?.highScore || 0)) {
    state.pendingSaveTimeout = null;
    state.pendingSaveGameId = null;
    persistCloudSave(game.id, cleanSave);
  } else {
    state.pendingSaveGameId = game.id;
    state.pendingSaveTimeout = setTimeout(() => {
      state.pendingSaveTimeout = null;
      state.pendingSaveGameId = null;
      persistCloudSave(game.id, state.cloudSaves[game.id]);
    }, BIRD_MATH_CONFIG.SAVE_THROTTLE_MS - elapsed);
  }
}

async function persistCloudSave(gameId, saveRecord) {
  if (!canCloudSync() || !saveRecord) return;
  state.lastSaveAttemptAt = Date.now();
  updatePlayerSaveBadge("saving");

  try {
    const nowIso = new Date().toISOString();
    const { error } = await state.supabase.from("game_saves").upsert(
      {
        user_id: state.user.id,
        game_id: gameId,
        current_level: saveRecord.currentLevel,
        high_score: saveRecord.highScore,
        progress_data: saveRecord.progressData,
        achievements: saveRecord.achievements,
        settings: saveRecord.settings,
        last_played_at: saveRecord.lastPlayedAt,
        updated_at: nowIso
      },
      { onConflict: "user_id,game_id" }
    );
    if (error) throw error;

    const existingStat = state.gameStats[gameId] || { playCount: 1, bestScore: 0 };
    const nextBest = Math.max(existingStat.bestScore || 0, saveRecord.highScore || 0);
    state.gameStats[gameId] = {
      playCount: Math.max(1, existingStat.playCount || 1),
      bestScore: nextBest,
      lastPlayedAt: saveRecord.lastPlayedAt
    };

    await state.supabase.from("game_stats").upsert(
      { user_id: state.user.id, game_id: gameId, play_count: state.gameStats[gameId].playCount, best_score: nextBest, last_played_at: saveRecord.lastPlayedAt },
      { onConflict: "user_id,game_id" }
    );

    updatePlayerSaveBadge("saved");
    ackGameSave(gameId, true, "cloud");
  } catch (err) {
    console.error("Cloud save failed:", err);
    updatePlayerSaveBadge("error");
    ackGameSave(gameId, false, "cloud", err.message);
    showToast("Cloud save failed. Progress kept in memory for this session.", "error");
  }
}

function ackGameSave(gameId, success, mode, error = null) {
  const iframe = $("player-iframe");
  if (!iframe || !iframe.contentWindow) return;
  iframe.contentWindow.postMessage({ type: "BIRD_MATH_SAVE_ACK", gameId, success, mode, error }, state.activeGameOrigin || window.location.origin);
}

async function toggleFavorite(gameId) {
  const isFav = state.favorites.has(gameId);
  if (isFav) state.favorites.delete(gameId);
  else state.favorites.add(gameId);
  updateFavoriteButtonUI();

  if (state.supabaseConfigured && state.supabase && state.user && navigator.onLine) {
    try {
      if (isFav) {
        const { error } = await state.supabase.from("favorite_games").delete().eq("user_id", state.user.id).eq("game_id", gameId);
        if (error) throw error;
      } else {
        const { error } = await state.supabase.from("favorite_games").upsert({ user_id: state.user.id, game_id: gameId }, { onConflict: "user_id,game_id" });
        if (error) throw error;
      }
      showToast(isFav ? "Removed from favorites." : "Added to favorites.", "success");
    } catch {
      showToast("Failed to update favorites on server.", "error");
    }
  } else {
    writeJsonStorage(STORAGE_KEYS.GUEST_FAVORITES, [...state.favorites]);
    showToast(isFav ? "Removed from local favorites." : "Added to local favorites.", "success");
  }
}

function updateFavoriteButtonUI() {
  if (!state.activeGame) return;
  const isFav = state.favorites.has(state.activeGame.id);
  $("player-favorite-btn").setAttribute("aria-pressed", String(isFav));
  $("player-favorite-label").textContent = isFav ? "Favorited" : "Favorite";
}

async function recordRecentlyPlayed(gameId) {
  state.recentIds = [gameId, ...state.recentIds.filter((id) => id !== gameId)].slice(0, 12);
  const nowIso = new Date().toISOString();

  if (state.supabaseConfigured && state.supabase && state.user && navigator.onLine) {
    try {
      const prevStat = state.gameStats[gameId] || { playCount: 0, bestScore: 0 };
      const nextCount = prevStat.playCount + 1;
      state.gameStats[gameId] = { playCount: nextCount, bestScore: prevStat.bestScore, lastPlayedAt: nowIso };
      await Promise.all([
        state.supabase.from("recently_played").upsert({ user_id: state.user.id, game_id: gameId, played_at: nowIso }, { onConflict: "user_id,game_id" }),
        state.supabase.from("game_stats").upsert({ user_id: state.user.id, game_id: gameId, play_count: nextCount, best_score: prevStat.bestScore, last_played_at: nowIso }, { onConflict: "user_id,game_id" })
      ]);
    } catch (err) {
      console.warn("Could not update recently played:", err.message);
    }
  } else {
    state.guestTotalPlays += 1;
    writeJsonStorage(STORAGE_KEYS.GUEST_PLAYS, state.guestTotalPlays);
    writeJsonStorage(STORAGE_KEYS.GUEST_RECENT, state.recentIds);
  }
}

function openAuthModal(tab = "login") {
  if (!state.supabaseConfigured) {
    showToast("Configure Supabase in script.js to enable user accounts.", "error");
    return;
  }
  $("auth-modal").classList.remove("hidden");
  switchAuthScreen(tab);
}

const closeModal = (modalId) => $(modalId).classList.add("hidden");

function clearAuthMessages() {
  ["login-error", "reg-error", "verify-error", "reset-error"].forEach((id) => setFormError(id, ""));
  ["verify-msg", "reset-msg"].forEach((id) => {
    const el = $(id);
    el.textContent = "";
    el.classList.add("hidden");
  });
}

function switchAuthScreen(screen) {
  clearAuthMessages();
  ["auth-login-form", "auth-register-form", "auth-verify-form", "auth-reset-form"].forEach((id) => $(id).classList.add("hidden"));
  $("auth-tabs").classList.toggle("hidden", screen !== "login" && screen !== "register");
  document.querySelectorAll(".auth-tab").forEach((btn) => btn.classList.toggle("active", btn.dataset.authTab === screen));
  if (screen === "login") $("auth-login-form").classList.remove("hidden");
  if (screen === "register") $("auth-register-form").classList.remove("hidden");
  if (screen === "verify") $("auth-verify-form").classList.remove("hidden");
  if (screen === "reset") $("auth-reset-form").classList.remove("hidden");
}

function setFormError(id, msg) {
  const el = $(id);
  if (!msg) { el.classList.add("hidden"); el.textContent = ""; }
  else { el.textContent = msg; el.classList.remove("hidden"); }
}

async function handleLoginSubmit(e) {
  e.preventDefault();
  setFormError("login-error", "");
  const email = $("login-email").value.trim();
  const password = $("login-password").value;
  if (!email || !password) { setFormError("login-error", "Please enter both email and password."); return; }

  const btn = $("login-submit-btn");
  btn.disabled = true;
  btn.textContent = "Signing in...";

  try {
    const { data, error } = await state.supabase.auth.signInWithPassword({ email, password });
    if (error) {
      if (error.message.toLowerCase().includes("email not confirmed")) {
        state.pendingVerifyEmail = email;
        $("verify-email-display").textContent = email;
        switchAuthScreen("verify");
        setFormError("verify-error", "Your email is not verified yet. Enter your 6-digit code or resend a new one.");
        return;
      }
      throw error;
    }

    state.session = data.session;
    state.user = data.user;
    await syncAuthenticatedUserData();
    updateAuthUI();
    updatePlayerSaveBadge();
    updateFavoriteButtonUI();
    if (state.activeGame) sendSaveDataToActiveGame();
    closeModal("auth-modal");
    showToast("Signed in successfully.", "success");
  } catch (err) {
    setFormError("login-error", err.message || "Sign in failed.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Sign In";
  }
}

async function handleRegisterSubmit(e) {
  e.preventDefault();
  setFormError("reg-error", "");
  const username = $("reg-username").value.trim();
  const email = $("reg-email").value.trim();
  const password = $("reg-password").value;

  if (username.length < 3 || !/^[a-zA-Z0-9_.-]+$/.test(username)) {
    setFormError("reg-error", "Username must be 3–24 characters using letters, numbers, _, ., or -.");
    return;
  }
  if (!email || password.length < 8) {
    setFormError("reg-error", "Enter a valid email and a password of at least 8 characters.");
    return;
  }

  const btn = $("reg-submit-btn");
  btn.disabled = true;
  btn.textContent = "Creating account...";

  try {
    const { data, error } = await state.supabase.auth.signUp({ email, password, options: { data: { username } } });
    if (error) throw error;
    state.pendingVerifyEmail = email;
    $("verify-email-display").textContent = email;
    $("verify-code-input").value = "";
    switchAuthScreen("verify");
    if (data.user && data.user.email_confirmed_at) {
      closeModal("auth-modal");
      showToast("Account created and signed in.", "success");
    } else {
      showToast("Verification code sent to your email.", "success");
    }
  } catch (err) {
    setFormError("reg-error", err.message || "Registration failed.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Create Account";
  }
}

async function handleVerifyOtpSubmit(e) {
  e.preventDefault();
  setFormError("verify-error", "");
  $("verify-msg").classList.add("hidden");
  const token = $("verify-code-input").value.trim();
  const email = state.pendingVerifyEmail || (state.user && state.user.email) || "";

  if (!/^\d{6}$/.test(token)) { setFormError("verify-error", "Please enter the 6-digit numeric code from your email."); return; }

  const btn = $("verify-submit-btn");
  btn.disabled = true;
  btn.textContent = "Verifying...";

  try {
    const { data, error } = await state.supabase.auth.verifyOtp({ email, token, type: "signup" });
    if (error) throw error;
    state.session = data.session;
    state.user = data.user;
    await syncAuthenticatedUserData();
    updateAuthUI();
    updatePlayerSaveBadge();
    updateFavoriteButtonUI();
    if (state.activeGame) sendSaveDataToActiveGame();
    closeModal("auth-modal");
    showToast("Email verified! Cloud saves are now enabled.", "success");
  } catch (err) {
    const msg = (err.message || "").toLowerCase();
    setFormError(
      "verify-error",
      msg.includes("expired")
        ? "This verification code has expired. Click 'Resend code' to get a new one."
        : "Invalid verification code. Double-check the 6 digits and try again."
    );
  } finally {
    btn.disabled = false;
    btn.textContent = "Verify Email";
  }
}

async function handleResendOtp() {
  const email = state.pendingVerifyEmail || (state.user && state.user.email);
  if (!email) return;
  const btn = $("verify-resend-btn");
  btn.disabled = true;
  setFormError("verify-error", "");

  try {
    const { error } = await state.supabase.auth.resend({ type: "signup", email });
    if (error) throw error;
    $("verify-msg").textContent = "A new 6-digit verification code has been sent.";
    $("verify-msg").classList.remove("hidden");

    let remaining = 30;
    clearInterval(state.resendCooldownTimer);
    btn.textContent = `Resend in ${remaining}s`;
    state.resendCooldownTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(state.resendCooldownTimer);
        btn.disabled = false;
        btn.textContent = "Resend code";
      } else {
        btn.textContent = `Resend in ${remaining}s`;
      }
    }, 1000);
  } catch (err) {
    setFormError("verify-error", err.message || "Could not resend verification code.");
    btn.disabled = false;
  }
}

async function handlePasswordResetRequest(e) {
  e.preventDefault();
  setFormError("reset-error", "");
  $("reset-msg").classList.add("hidden");
  const email = $("reset-email").value.trim();
  if (!email) { setFormError("reset-error", "Enter your email address."); return; }

  const btn = $("reset-submit-btn");
  btn.disabled = true;
  btn.textContent = "Sending...";

  try {
    const { error } = await state.supabase.auth.resetPasswordForEmail(email, { redirectTo: window.location.href.split("#")[0] });
    if (error) throw error;
    $("reset-msg").textContent = "Password reset email sent. Check your inbox.";
    $("reset-msg").classList.remove("hidden");
  } catch (err) {
    setFormError("reset-error", err.message || "Could not send reset email.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Send Reset Link";
  }
}

async function openDashboardModal() {
  if (!state.user) { openAuthModal("login"); return; }
  await syncAuthenticatedUserData();
  renderDashboard();
  $("dashboard-modal").classList.remove("hidden");
}

function renderDashboard() {
  const username =
    (state.profile && state.profile.username) ||
    (state.user.user_metadata && state.user.user_metadata.username) ||
    state.user.email.split("@")[0];

  $("dash-avatar").textContent = username.slice(0, 1).toUpperCase();
  $("dash-username").textContent = username;
  $("dash-email").textContent = state.user.email;
  $("dash-created-at").textContent = `Member since ${formatDate(state.profile?.created_at || state.user.created_at)}`;
  $("dash-new-username").value = username;
  $("dash-settings-msg").textContent = "";
  $("dash-password-msg").textContent = "";

  const verified = isEmailVerified();
  const vBadge = $("dash-verified-badge");
  vBadge.textContent = verified ? "Verified" : "Unverified";
  vBadge.className = `badge ${verified ? "badge--success" : "badge--accent"}`;
  $("dash-verify-trigger").classList.toggle("hidden", verified);

  const saveEntries = Object.entries(state.cloudSaves);
  const totalPlays = Object.values(state.gameStats).reduce((sum, s) => sum + (s.playCount || 0), 0);
  const topHighScore = saveEntries.reduce((max, [, s]) => Math.max(max, s.highScore || 0), 0);

  $("dash-stat-played").textContent = String(Math.max(totalPlays, state.recentIds.length));
  $("dash-stat-favorites").textContent = String(state.favorites.size);
  $("dash-stat-saves").textContent = String(saveEntries.length);
  $("dash-stat-highscore").textContent = topHighScore.toLocaleString();

  const renderDashList = (elId, ids, emptyText) => {
    const el = $(elId);
    el.innerHTML = "";
    if (!ids.length) { el.innerHTML = `<li class="dash-list-empty">${emptyText}</li>`; return; }
    ids.forEach((gid) => {
      const g = state.games.find((item) => item.id === gid);
      if (!g) return;
      const li = document.createElement("li");
      li.className = "dash-list-item";
      li.innerHTML = `<span>${escapeHtml(g.title)}</span>`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "link-btn";
      btn.textContent = "Play";
      btn.addEventListener("click", () => { closeModal("dashboard-modal"); launchGame(g.id); });
      li.appendChild(btn);
      el.appendChild(li);
    });
  };

  renderDashList("dash-recent-list", state.recentIds.slice(0, 6), "No recently played games yet.");
  renderDashList("dash-favorites-list", [...state.favorites], "No favorite games yet.");

  const tbody = $("dash-saves-tbody");
  tbody.innerHTML = "";
  if (!saveEntries.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="dash-list-empty">No saved progress recorded yet.</td></tr>';
  } else {
    saveEntries.forEach(([gid, save]) => {
      const g = state.games.find((item) => item.id === gid);
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${escapeHtml(g ? g.title : gid)}</td><td>${Number(save.currentLevel || 1)}</td><td>${Number(save.highScore || 0).toLocaleString()}</td><td>${escapeHtml(formatDate(save.lastPlayedAt))}</td><td></td>`;
      if (g) {
        const playBtn = document.createElement("button");
        playBtn.type = "button";
        playBtn.className = "link-btn";
        playBtn.textContent = "Resume";
        playBtn.addEventListener("click", () => { closeModal("dashboard-modal"); launchGame(g.id); });
        tr.lastElementChild.appendChild(playBtn);
      }
      tbody.appendChild(tr);
    });
  }
}

async function handleUsernameUpdate(e) {
  e.preventDefault();
  const nextName = $("dash-new-username").value.trim();
  const msgEl = $("dash-settings-msg");
  const btn = $("dash-username-submit");
  if (nextName.length < 3 || !/^[a-zA-Z0-9_.-]+$/.test(nextName)) {
    msgEl.textContent = "Use 3–24 characters (letters, numbers, _, ., -).";
    return;
  }
  btn.disabled = true;
  try {
    const { error } = await state.supabase.from("profiles").upsert({ id: state.user.id, username: nextName, updated_at: new Date().toISOString() }, { onConflict: "id" });
    if (error) throw error;
    await state.supabase.auth.updateUser({ data: { username: nextName } });
    state.profile = { ...(state.profile || {}), username: nextName };
    updateAuthUI();
    renderDashboard();
    msgEl.textContent = "Username updated.";
  } catch (err) {
    msgEl.textContent = err.message || "Update failed.";
  } finally {
    btn.disabled = false;
  }
}

async function handlePasswordUpdate(e) {
  e.preventDefault();
  const newPassword = $("dash-new-password").value;
  const msgEl = $("dash-password-msg");
  const btn = $("dash-password-submit");
  if (newPassword.length < 8) { msgEl.textContent = "Password must be at least 8 characters."; return; }
  btn.disabled = true;
  try {
    const { error } = await state.supabase.auth.updateUser({ password: newPassword });
    if (error) throw error;
    $("dash-new-password").value = "";
    msgEl.textContent = "Password updated.";
  } catch (err) {
    msgEl.textContent = err.message || "Could not update password.";
  } finally {
    btn.disabled = false;
  }
}

async function handleSignOut() {
  if (!state.supabase) return;
  flushPendingSave();
  await state.supabase.auth.signOut();
  closeModal("dashboard-modal");
  showToast("Signed out.", "info");
}

function handleRouteChange() {
  const hash = window.location.hash.replace(/^#/, "");
  if (hash.startsWith("game/")) {
    const gameId = decodeURIComponent(hash.slice(5));
    if (state.games.some((g) => g.id === gameId)) { launchGame(gameId, false); return; }
  }
  if (!$("player-view").classList.contains("hidden")) exitPlayerView(false);
}

function closeDropdowns() {
  $("categories-dropdown").classList.add("hidden");
  $("nav-categories-btn").setAttribute("aria-expanded", "false");
}

function bindEvents() {
  $("nav-brand").addEventListener("click", (e) => {
    e.preventDefault();
    exitPlayerView();
    state.activeCategory = "All Games";
    state.searchQuery = "";
    $("search-input").value = "";
    $("search-clear-btn").classList.add("hidden");
    renderCategoryFilters();
    renderAllGamesGrid();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  $("nav-home").addEventListener("click", () => { exitPlayerView(); window.scrollTo({ top: 0, behavior: "smooth" }); });
  $("nav-all-games").addEventListener("click", () => selectCategory("All Games", true));
  $("nav-categories-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("categories-dropdown");
    const open = menu.classList.contains("hidden");
    menu.classList.toggle("hidden", !open);
    $("nav-categories-btn").setAttribute("aria-expanded", String(open));
  });
  document.addEventListener("click", (e) => { if (!e.target.closest(".nav-dropdown")) closeDropdowns(); });

  $("mobile-menu-btn").addEventListener("click", () => {
    const mob = $("mobile-nav");
    const open = mob.classList.contains("hidden");
    mob.classList.toggle("hidden", !open);
    $("mobile-menu-btn").setAttribute("aria-expanded", String(open));
  });
  document.querySelectorAll(".mobile-nav-link").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("mobile-nav").classList.add("hidden");
      $("mobile-menu-btn").setAttribute("aria-expanded", "false");
      if (btn.dataset.nav === "home") { exitPlayerView(); window.scrollTo({ top: 0, behavior: "smooth" }); }
      else selectCategory("All Games", true);
    });
  });

  $("search-input").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    $("search-clear-btn").classList.toggle("hidden", !state.searchQuery);
    if (!$("home-view").classList.contains("hidden")) renderAllGamesGrid();
    else { exitPlayerView(); renderAllGamesGrid(); }
  });
  $("search-clear-btn").addEventListener("click", () => {
    state.searchQuery = ""; $("search-input").value = ""; $("search-clear-btn").classList.add("hidden"); renderAllGamesGrid();
  });
  $("reset-filters-btn").addEventListener("click", () => {
    state.activeCategory = "All Games"; state.searchQuery = ""; $("search-input").value = "";
    $("search-clear-btn").classList.add("hidden"); renderCategoryFilters(); renderAllGamesGrid();
  });

  $("catalog-retry-btn").addEventListener("click", loadGameCatalog);
  $("player-back-btn").addEventListener("click", () => exitPlayerView(true));
  $("player-error-back").addEventListener("click", () => exitPlayerView(true));
  $("player-error-retry").addEventListener("click", () => { if (state.activeGame) loadGameIntoIframe(state.activeGame); });
  $("player-refresh-btn").addEventListener("click", () => { if (state.activeGame) loadGameIntoIframe(state.activeGame); });
  $("player-fullscreen-btn").addEventListener("click", async () => {
    const stage = $("player-stage");
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (stage.requestFullscreen) await stage.requestFullscreen();
    } catch { showToast("Fullscreen unavailable in this browser.", "error"); }
  });
  $("player-favorite-btn").addEventListener("click", () => { if (state.activeGame) toggleFavorite(state.activeGame.id); });
  $("player-guest-signup-btn").addEventListener("click", () => openAuthModal("register"));
  $("guest-notice-cta").addEventListener("click", () => openAuthModal("register"));

  $("auth-nav-btn").addEventListener("click", () => openAuthModal("login"));
  $("profile-nav-btn").addEventListener("click", openDashboardModal);
  $("auth-close-btn").addEventListener("click", () => closeModal("auth-modal"));
  $("dashboard-close-btn").addEventListener("click", () => closeModal("dashboard-modal"));
  document.querySelectorAll("[data-close-modal]").forEach((el) => el.addEventListener("click", () => closeModal(el.dataset.closeModal)));
  document.querySelectorAll(".auth-tab").forEach((tab) => tab.addEventListener("click", () => switchAuthScreen(tab.dataset.authTab)));

  $("auth-login-form").addEventListener("submit", handleLoginSubmit);
  $("auth-register-form").addEventListener("submit", handleRegisterSubmit);
  $("auth-verify-form").addEventListener("submit", handleVerifyOtpSubmit);
  $("verify-resend-btn").addEventListener("click", handleResendOtp);
  $("verify-back-btn").addEventListener("click", () => switchAuthScreen("login"));
  $("auth-forgot-link").addEventListener("click", () => switchAuthScreen("reset"));
  $("auth-back-to-login").addEventListener("click", () => switchAuthScreen("login"));
  $("auth-reset-form").addEventListener("submit", handlePasswordResetRequest);

  $("dash-settings-form").addEventListener("submit", handleUsernameUpdate);
  $("dash-password-form").addEventListener("submit", handlePasswordUpdate);
  $("dash-signout-btn").addEventListener("click", handleSignOut);
  $("dash-verify-trigger").addEventListener("click", () => {
    closeModal("dashboard-modal");
    state.pendingVerifyEmail = state.user.email;
    $("verify-email-display").textContent = state.user.email;
    openAuthModal("verify");
    handleResendOtp();
  });

  $("dismiss-config-banner").addEventListener("click", () => {
    $("supabase-config-banner").classList.add("hidden");
    localStorage.setItem(STORAGE_KEYS.CONFIG_BANNER_DISMISSED, "1");
  });

  const syncOnlineBanner = () => { $("network-banner").classList.toggle("hidden", navigator.onLine); updatePlayerSaveBadge(); };
  window.addEventListener("online", syncOnlineBanner);
  window.addEventListener("offline", syncOnlineBanner);
  syncOnlineBanner();
  window.addEventListener("hashchange", handleRouteChange);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeModal("auth-modal"); closeModal("dashboard-modal"); closeDropdowns(); }
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  initSupabase();
  await restoreSessionOnBoot();
  await loadGameCatalog();
});