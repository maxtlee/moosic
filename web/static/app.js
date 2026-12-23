"use strict";

/* ------------------------------------------------------------------ *
 * Moosic web client — library, playlists, master edits, commit button.
 * ------------------------------------------------------------------ */

const BASE = new URL(".", location.href).pathname; // directory of the current URL, always ends with "/"
const ADMIN_PATH = `${BASE}admin`;
const $ = (sel) => document.querySelector(sel);

const audio = $("#audio");
const player = $("#player");
// iPadOS Safari can identify itself as a Mac in desktop mode.
const IS_IOS = /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const HISTORY_LIMIT = 200; // how many recently played entries to keep
const SONG_BATCH = 96;
const LISTEN_SCORE_MAX = 100;
const UNTAGGED = "\u0000untagged";
const LAYOUT_KEY = "moosic.libraryLayout";

function loadLibraryLayout() {
  try { return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "mosaic"; }
  catch (_) { return "mosaic"; }
}

const state = {
  master: [],              // slim songs from /api/library
  index: new Map(),        // id -> song
  genres: {},
  listenScores: new Map(),  // id -> whole-library percentile
  playlists: [],
  playlist: null,          // {slug,name,description,songs:[obj]}
  viewType: location.pathname === ADMIN_PATH ? "admin" : "all",
  viewValue: "",
  libraryLayout: loadLibraryLayout(),
  songLimit: SONG_BATCH,
  tagEntries: [],
  suggestions: [],
  suggestionsLoaded: false,
  suggestionsLoading: false,
  adminVerified: false,
  adminConfigured: true,
  query: "",
  sort: "random",
  // Genre selection starts with every option selected (and new genres join it
  // automatically). "invert" applies boolean NOT to that selection. Listen Score
  // filters use an inclusive 0–100 percentile range.
  filters: {
    genres: new Set(),
    genresKnown: new Set(),
    tags: new Set(),
    invert: false,
    listenScoreMin: 0,
    listenScoreMax: LISTEN_SCORE_MAX,
  },
  filtered: [],
  searchQuery: "",
  searchYt: [],
  searchAlbums: [],
  searchLoading: false,
  offline: new Set(JSON.parse(localStorage.getItem("moosic.offline") || "[]")),
  // Playback is split into an explicit queue (user-added, played first) and an
  // autoplay order built from the view playback started from.
  queue: [],          // explicit queue (ids): front = "play next", back = "add to queue"
  auto: [],           // autoplay order (ids) for the current context
  autoPos: -1,        // index in auto of the current autoplay track
  currentSource: "auto", // "auto" | "explicit"
  context: [],        // ids of the view autoplay was built from
  history: loadPlayHistory(), // [{id, source, autoPos}], most recent first
  currentId: null,
  shuffle: "off",
  repeat: "off",
  stopAfter: false,
};

// Generated in this page only: refresh for a new random order. The mosaic
// uses these ranks as a preference, but can skip ahead to fill its grid.
const randomSongRanks = new Map();
let listenScoreWriteRevision = 0;
let listenScoreSaving = false;

function loadPlayHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem("moosic.history") || "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((e) => e && typeof e.id === "string")
      .map((e) => ({
        id: e.id,
        source: e.source === "explicit" ? "explicit" : "auto",
        autoPos: Number.isInteger(e.autoPos) ? e.autoPos : -1,
      }))
      .slice(0, HISTORY_LIMIT);
  } catch (_) {
    return [];
  }
}
function savePlayHistory() {
  try {
    localStorage.setItem("moosic.history", JSON.stringify(state.history.slice(0, HISTORY_LIMIT)));
  } catch (_) { /* storage full / disabled */ }
}

/* ----------------------------- helpers ----------------------------- */
const fmtTime = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  return `${Math.floor(s / 60)}:${Math.floor(s % 60).toString().padStart(2, "0")}`;
};

// Play from lists on double-click on mouse/trackpad devices to avoid accidental
// playback; touch devices keep single-tap (double-tap is unreliable on mobile).
const DOUBLE_CLICK_TO_PLAY = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
function bindPlayGesture(el, handler) {
  if (DOUBLE_CLICK_TO_PLAY) el.ondblclick = handler;
  else el.onclick = handler;
}

function hashHue(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h % 360;
}
function paintArt(el, seed) {
  const h = hashHue(seed || "moosic");
  el.style.background = `linear-gradient(135deg, hsl(${h} 55% 42%), hsl(${(h + 70) % 360} 60% 30%))`;
}

const coverUrl = (song) => BASE + "api/cover/" + encodeURIComponent(song.id);

function artEl(song, cls) {
  const wrap = document.createElement("span");
  wrap.className = cls + " art";
  paintArt(wrap, (song.artist || "") + (song.title || ""));
  if (song.has_cover) {
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.src = coverUrl(song);
    img.onerror = () => { img.remove(); wrap.textContent = (song.title || "♪").trim().charAt(0).toUpperCase() || "♪"; };
    wrap.appendChild(img);
  } else {
    wrap.textContent = (song.title || "♪").trim().charAt(0).toUpperCase() || "♪";
  }
  return wrap;
}

function paintArtInto(el, song) {
  el.replaceChildren();
  paintArt(el, (song.artist || "") + (song.title || ""));
  if (song.has_cover) {
    const img = document.createElement("img");
    img.alt = "";
    img.src = coverUrl(song);
    img.onerror = () => { img.remove(); el.textContent = (song.title || "♪").trim().charAt(0).toUpperCase() || "♪"; };
    el.appendChild(img);
  } else {
    el.textContent = (song.title || "♪").trim().charAt(0).toUpperCase() || "♪";
  }
}

const validListenScore = (value) => Number.isFinite(value) && value >= 0 && value <= LISTEN_SCORE_MAX;
const listenScoreOf = (id) => state.listenScores.get(id);
const listenScoreFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const fmtListenScore = (value) => `${listenScoreFormat.format(value)}%`;

function appendListenScoreEditor(box, song, { showLabel = false } = {}) {
  const score = song && !song.missing ? listenScoreOf(song.id) : undefined;
  if (score === undefined) return;
  const editor = document.createElement("label");
  editor.className = "listen-score-editor";
  const input = document.createElement("input");
  input.className = "listen-score-input";
  input.type = "text";
  input.inputMode = "numeric";
  input.enterKeyHint = "done";
  input.setAttribute("aria-label", `Listen Score for ${song.title} (0 to 100)`);
  input.setAttribute("aria-describedby", "listen-score-help");
  input.title = "Enter to save; Esc to cancel";
  const currentScore = () => listenScoreOf(song.id) ?? score;
  const reset = () => {
    input.value = fmtListenScore(currentScore());
    input.removeAttribute("aria-invalid");
  };
  reset();
  input.onfocus = () => {
    if (input.readOnly) return;
    input.value = String(Math.round(currentScore()));
    input.select();
  };
  input.onblur = () => { if (!input.readOnly) reset(); };
  input.oninput = () => input.removeAttribute("aria-invalid");
  input.onkeydown = async (e) => {
    if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
    e.preventDefault();
    if (input.readOnly || e.repeat) return;
    if (e.key === "Escape") { input.blur(); return; }
    const text = input.value.trim().replace(/%$/, "").trim();
    const value = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!validListenScore(value)) {
      input.setAttribute("aria-invalid", "true");
      toast("Enter a whole number from 0 to 100.", true);
      return;
    }
    // Confirming the displayed score must not move the song to a different rank.
    if (value === Math.round(currentScore())) { input.blur(); return; }
    if (listenScoreSaving) {
      toast("Another Listen Score is still saving. Try again in a moment.", true);
      return;
    }
    listenScoreSaving = true;
    input.readOnly = true;
    input.setAttribute("aria-busy", "true");
    try {
      await saveListenScore(song, value);
      reset();
      if (document.activeElement === input) input.blur();
      toast(`Listen Score saved: ${fmtListenScore(listenScoreOf(song.id))}`);
    } catch (err) {
      if (document.activeElement !== input) reset();
      toast(err.message, true);
    } finally {
      listenScoreSaving = false;
      input.readOnly = false;
      input.removeAttribute("aria-busy");
    }
  };
  if (showLabel) editor.append("Listen Score:");
  editor.append(input);
  editor.onclick = (e) => e.stopPropagation();
  box.appendChild(editor);
}

function syncPlayerListenScore() {
  const song = songById(state.currentId);
  document.querySelectorAll(".js-now-listen-score").forEach((box) => {
    box.replaceChildren();
    appendListenScoreEditor(box, song, { showLabel: box.classList.contains("ns-listen-score") });
  });
}

function replaceListenScores(entries) {
  const scores = new Map(entries.filter(([, value]) => validListenScore(value)));
  const previous = state.listenScores;
  if (scores.size === previous.size && [...scores].every(([id, value]) => previous.get(id) === value)) return;
  state.listenScores = scores;
  syncPlayerListenScore();
  if (state.shuffle === "smart") rebuildAuto();
  if (!$("#search-drop").hidden) renderSearchDropdown();
}

async function saveListenScore(song, value) {
  const result = await api("/api/listen-scores/" + encodeURIComponent(song.id), {
    method: "PUT", body: { listen_score: value },
  });
  if (result?.id !== song.id || !validListenScore(result.listen_score) ||
      result.listen_scores?.[song.id] !== result.listen_score) {
    throw new Error("The server did not return the updated Listen Scores.");
  }
  listenScoreWriteRevision++;
  replaceListenScores(Object.entries(result.listen_scores));
  apply();
  if (queuePanelOpen()) renderQueue();
}

function renderHeroArt(songs) {
  const el = $("#hero-art");
  const picks = songs.slice(0, 4);
  el.classList.remove("mosaic");
  if (picks.length === 0) {
    el.replaceChildren();
    paintArt(el, "moosic");
    el.textContent = "♪";
    return;
  }
  if (picks.length === 1) { paintArtInto(el, picks[0]); return; }
  el.classList.add("mosaic");
  el.replaceChildren();
  for (const s of picks) {
    const cell = document.createElement("span");
    cell.className = "mosaic-cell";
    paintArt(cell, (s.artist || "") + (s.title || ""));
    if (s.has_cover) {
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.src = coverUrl(s);
      img.onerror = () => img.remove();
      cell.appendChild(img);
    }
    el.appendChild(cell);
  }
}

async function api(path, { method = "GET", body } = {}) {
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers["Content-Type"] = "application/json";
    opt.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + String(path).replace(/^\/+/, ""), opt);
  let data = null;
  try { data = await res.json(); } catch (_) { /* no body */ }
  if (!res.ok) {
    const err = new Error((data && data.detail) || res.statusText || `HTTP ${res.status}`);
    err.status = res.status;
    err.retry = res.headers.get("Retry-After");
    throw err;
  }
  return data;
}

function toast(msg, isErr = false) {
  const el = document.createElement("div");
  el.className = "toast" + (isErr ? " err" : "");
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

/* ------------------------------ modal ------------------------------ */
function openModal({ title, fields = [], submit = "Save", danger = false, onSubmit }) {
  const root = $("#modal-root");
  root.hidden = false;
  root.innerHTML = "";
  const box = document.createElement("form");
  box.className = "modal";
  const h = document.createElement("h3");
  h.textContent = title;
  box.appendChild(h);

  const inputs = {};
  for (const f of fields) {
    const label = document.createElement("label");
    label.textContent = f.label;
    let input;
    if (f.type === "select") {
      input = document.createElement("select");
      for (const o of f.options || []) {
        const op = document.createElement("option");
        op.value = o.value;
        op.textContent = o.label;
        input.appendChild(op);
      }
    } else if (f.type === "textarea") {
      input = document.createElement("textarea");
    } else {
      input = document.createElement("input");
      input.type = f.type || "text";
    }
    if (f.value !== undefined) input.value = f.value;
    if (f.placeholder) input.placeholder = f.placeholder;
    if (f.required) input.required = true;
    label.appendChild(input);
    box.appendChild(label);
    inputs[f.name] = input;
  }
  if (danger) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = danger === true ? "This cannot be undone from the UI (git history can roll it back)." : danger;
    box.appendChild(p);
  }

  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = "Cancel";
  const ok = document.createElement("button");
  ok.type = "submit";
  ok.className = "btn " + (danger ? "btn-danger" : "btn-primary");
  ok.textContent = submit;
  actions.append(cancel, ok);
  box.appendChild(actions);
  root.appendChild(box);

  const close = () => { root.hidden = true; root.innerHTML = ""; };
  cancel.onclick = close;
  root.onclick = (e) => { if (e.target === root) close(); };
  document.addEventListener("keydown", function esc(e) {
    if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc); }
  });
  box.onsubmit = async (e) => {
    e.preventDefault();
    const values = {};
    for (const [k, el] of Object.entries(inputs)) values[k] = el.value;
    try { await onSubmit(values); close(); }
    catch (err) { toast(err.message, true); }
  };
  (Object.values(inputs)[0] || ok).focus();
}

function confirmModal(title, message, submit = "Delete") {
  return new Promise((resolve) => {
    const root = $("#modal-root");
    root.hidden = false;
    root.innerHTML = "";
    const box = document.createElement("form");
    box.className = "modal";
    const h = document.createElement("h3");
    h.textContent = title;
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = message;
    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn";
    cancel.textContent = "Cancel";
    const ok = document.createElement("button");
    ok.type = "submit";
    ok.className = "btn btn-danger";
    ok.textContent = submit;
    actions.append(cancel, ok);
    box.append(h, p, actions);
    root.appendChild(box);
    const done = (val) => { root.hidden = true; root.innerHTML = ""; resolve(val); };
    cancel.onclick = () => done(false);
    box.onsubmit = (e) => { e.preventDefault(); done(true); };
    root.onclick = (e) => { if (e.target === root) done(false); };
    ok.focus();
  });
}

/* ------------------------------ rendering ---------------------------- */
const MIN_GENRE_SIZE = 5;
let genreGroups = [];

function genreNames() {
  return Object.keys(state.genres);
}

function buildGenreGroups() {
  const groups = [];
  const misc = { label: "Misc", genres: [], count: 0 };
  for (const [genre, count] of Object.entries(state.genres)) {
    if (count < MIN_GENRE_SIZE || genre.toLowerCase() === "misc") {
      misc.genres.push(genre);
      misc.count += count;
    } else groups.push({ label: genre, genres: [genre], count });
  }
  groups.sort((a, b) => a.label.localeCompare(b.label));
  if (misc.count) groups.push(misc);
  return groups;
}

// Keep the selected set in sync with the library: a genre seen for the first
// time defaults to selected; genres that disappear are dropped.
function syncGenreSelection() {
  const f = state.filters;
  const names = genreNames();
  const present = new Set(names);
  for (const name of names) {
    if (!f.genresKnown.has(name)) {
      f.genresKnown.add(name);
      f.genres.add(name);
    }
  }
  for (const name of [...f.genresKnown]) {
    if (!present.has(name)) { f.genresKnown.delete(name); f.genres.delete(name); }
  }
}

function allGenresSelected(names) {
  return names.every((name) => state.filters.genres.has(name));
}

function tagsOf(song) {
  return state.index.get(song.id)?.tags ?? song.tags ?? [];
}

function tagLabel(tag) { return tag === UNTAGGED ? "Untagged" : tag; }

function indexTags() {
  const counts = new Map();
  for (const song of state.master) {
    const tags = tagsOf(song);
    for (const name of tags.length ? tags : [UNTAGGED]) {
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  const previous = new Set(state.tagEntries.map(([tag]) => tag));
  const selected = state.filters.tags;
  const wasNeutral = selected.size === previous.size;
  state.tagEntries = [...counts].sort(([a], [b]) => a.localeCompare(b));
  state.filters.tags = new Set([...counts.keys()].filter((tag) =>
    selected.has(tag) || (wasNeutral && !previous.has(tag))));
  const search = $("#filter-tag-search");
  search.hidden = counts.size <= 100;
  if (search.hidden) search.value = "";
}

function renderTagFilters() {
  const box = $("#filter-tag-list");
  const q = $("#filter-tag-search").value.trim().toLowerCase();
  const entries = state.tagEntries.filter(([tag]) => tagLabel(tag).toLowerCase().includes(q));
  box.replaceChildren();
  const frag = document.createDocumentFragment();
  for (const [tag, count] of entries.slice(0, 100)) {
    const chip = document.createElement("span");
    chip.className = "tag-filter-chip";
    const label = document.createElement("label");
    label.className = "genre-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.tag = tag;
    cb.onchange = () => {
      if (cb.checked) state.filters.tags.add(tag);
      else state.filters.tags.delete(tag);
      apply();
    };
    const n = document.createElement("span");
    n.className = "count";
    n.textContent = count;
    label.append(cb, tagLabel(tag), n);
    chip.appendChild(label);
    if (tag !== UNTAGGED) {
      const rm = miniBtn("×", `Remove tag “${tag}” from all songs`, () => removeTag(tag, count));
      rm.setAttribute("aria-label", rm.title);
      chip.appendChild(rm);
    }
    frag.appendChild(chip);
  }
  if (!entries.length || entries.length > 100) {
    const msg = document.createElement("span");
    msg.className = "tag-filter-hint muted";
    msg.textContent = entries.length ? "Showing the first 100 matches. Search to find more."
      : q ? "No matching tags." : "No tags yet.";
    frag.appendChild(msg);
  }
  box.appendChild(frag);
  syncTagFilterUI();
}

function syncTagFilterUI() {
  for (const cb of $("#filter-tag-list").querySelectorAll("input")) {
    cb.checked = state.filters.tags.has(cb.dataset.tag);
    cb.parentElement.classList.toggle("is-on", cb.checked);
  }
}

function listenScoreFilterActive() {
  const { listenScoreMin, listenScoreMax } = state.filters;
  return listenScoreMin > 0 || listenScoreMax < LISTEN_SCORE_MAX;
}

function filtersActive() {
  const f = state.filters;
  return f.invert
    || listenScoreFilterActive()
    || !allGenresSelected(genreNames())
    || f.tags.size !== state.tagEntries.length;
}

function renderFilters() {
  const box = $("#filter-genre-list");
  box.replaceChildren();
  if (!genreGroups.length) {
    const empty = document.createElement("span");
    empty.className = "muted";
    empty.textContent = "No genres yet.";
    box.appendChild(empty);
  }
  for (const [i, group] of genreGroups.entries()) {
    const label = document.createElement("label");
    label.className = "genre-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.genreGroup = i;
    cb.onchange = () => {
      for (const genre of group.genres) {
        if (cb.checked) state.filters.genres.add(genre);
        else state.filters.genres.delete(genre);
      }
      apply();
    };
    const text = document.createElement("span");
    text.textContent = group.label;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = group.count;
    label.append(cb, text, count);
    box.appendChild(label);
  }
  renderTagFilters();
  syncFilterUI();
}

function syncFilterUI() {
  const f = state.filters;
  const lo = f.listenScoreMin;
  const hi = f.listenScoreMax;
  const min = $("#filter-listen-score-min");
  const max = $("#filter-listen-score-max");
  min.value = String(lo);
  max.value = String(hi);
  min.setAttribute("aria-valuetext", fmtListenScore(lo));
  max.setAttribute("aria-valuetext", fmtListenScore(hi));
  const fill = $("#listen-score-fill");
  fill.style.left = `${lo}%`;
  fill.style.width = `${hi - lo}%`;
  $("#filter-listen-score-label").textContent = lo === hi
    ? fmtListenScore(lo) : `${fmtListenScore(lo)} – ${fmtListenScore(hi)}`;
  const invert = $("#filter-invert");
  if (invert) {
    invert.classList.toggle("is-on", f.invert);
    invert.setAttribute("aria-pressed", String(f.invert));
    invert.textContent = f.invert ? "Inverted" : "Invert";
  }
  const toggle = $("#filter-toggle");
  if (toggle) toggle.classList.toggle("is-active", filtersActive());
  if (!$("#filter-panel").hidden) {
    for (const cb of $("#filter-genre-list").querySelectorAll("input")) {
      const { genres } = genreGroups[Number(cb.dataset.genreGroup)];
      cb.checked = allGenresSelected(genres);
      cb.indeterminate = !cb.checked && genres.some((genre) => f.genres.has(genre));
      cb.parentElement.classList.toggle("is-on", cb.checked || cb.indeterminate);
    }
    syncTagFilterUI();
  }
}

function clearFilters() {
  const names = genreNames();
  state.filters.genres = new Set(names);
  state.filters.genresKnown = new Set(names);
  state.filters.invert = false;
  state.filters.listenScoreMin = 0;
  state.filters.listenScoreMax = LISTEN_SCORE_MAX;
  state.filters.tags = new Set(state.tagEntries.map(([tag]) => tag));
  apply();
}

function miniBtn(text, title, handler) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "mini-btn";
  b.textContent = text;
  b.title = title;
  b.onclick = (e) => { e.stopPropagation(); handler(); };
  return b;
}

/* ------------------------------ song tags -------------------------- */
const songCount = (n) => `${n.toLocaleString()} song${n === 1 ? "" : "s"}`;

function normalizeTagInput(value) {
  const clean = value.normalize("NFKC").trim().replace(/^(?:#\s*)+/, "")
    .replace(/\s+/g, " ").toLowerCase();
  return [...clean].slice(0, 24).join("").trim();
}

function tagDialog({ title, description, submit, danger = false, build, save, restoreFocus }) {
  const dialog = $("#tag-dialog");
  if (dialog.open) return;
  const opener = document.activeElement;
  const form = document.createElement("form");
  const heading = document.createElement("h3");
  heading.id = "tag-dialog-title";
  heading.textContent = title;
  const copy = document.createElement("p");
  copy.className = "hint";
  copy.textContent = description;
  form.append(heading, copy);
  const error = document.createElement("p");
  error.className = "tag-error";
  error.setAttribute("role", "alert");
  const showError = (msg) => { error.textContent = msg; };
  const initialFocus = build?.(form, showError);
  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = "Cancel";
  cancel.onclick = () => dialog.close();
  const ok = document.createElement("button");
  ok.type = "submit";
  ok.className = `btn ${danger ? "btn-danger" : "btn-primary"}`;
  ok.textContent = submit;
  actions.append(cancel, ok);
  form.append(error, actions);
  dialog.replaceChildren(form);
  dialog.oncancel = (e) => { if (ok.disabled) e.preventDefault(); };
  dialog.onclose = () => {
    dialog.replaceChildren();
    (opener?.getClientRects().length ? opener : restoreFocus?.())?.focus({ preventScroll: true });
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (ok.disabled) return;
    ok.disabled = cancel.disabled = true;
    ok.textContent = "Saving…";
    showError("");
    try {
      const message = await save();
      let reloadError = false;
      try { await reloadLibrary(); } catch (_) { reloadError = true; }
      dialog.close();
      toast(message);
      if (reloadError) toast("Tags saved, but the library couldn’t reload. Refresh the page to see changes.", true);
    } catch (err) {
      showError(err.message);
      ok.disabled = cancel.disabled = false;
      ok.textContent = submit;
    }
  };
  (initialFocus || cancel).autofocus = true;
  dialog.showModal();
}

function makeTagInput(form) {
  const label = document.createElement("label");
  label.textContent = "Tag";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "e.g. study";
  input.autocomplete = "off";
  input.maxLength = 100;
  label.appendChild(input);
  const suggestions = document.createElement("datalist");
  suggestions.id = "tag-suggestions";
  input.setAttribute("list", suggestions.id);
  const fill = () => {
    const q = normalizeTagInput(input.value);
    const opts = [];
    for (const [tag] of state.tagEntries) {
      if (tag === UNTAGGED || !tag.includes(q)) continue;
      const option = document.createElement("option");
      option.value = tag;
      opts.push(option);
      if (opts.length === 30) break;
    }
    suggestions.replaceChildren(...opts);
  };
  input.addEventListener("input", fill);
  fill();
  form.append(label, suggestions);
  return input;
}

function shownSongIds() {
  return [...new Set(state.filtered.filter((song) => !song.missing).map((song) => song.id))];
}

function tagShownSongs() {
  if (filterApplyRaf) {
    cancelAnimationFrame(filterApplyRaf);
    filterApplyRaf = 0;
    apply();
  }
  const song_ids = shownSongIds(); // Freeze membership when the confirmation opens.
  if (!song_ids.length) return;
  let input;
  tagDialog({
    title: `Tag ${songCount(song_ids.length)}`,
    description: "Adds one tag to all songs matching this view and its current filters, including songs further down the list. Other tags stay in place.",
    submit: "Apply tag",
    build(form) { input = makeTagInput(form); input.required = true; return input; },
    async save() {
      const tag = normalizeTagInput(input.value);
      if (!tag) throw new Error("Enter a tag name.");
      const r = await api("/api/tags/bulk", { method: "POST", body: { tag, song_ids } });
      return `“${r.tag ?? tag}”: ${r.updated} updated, ${r.already_tagged} already tagged, ${r.missing} missing, ${r.at_limit} at the tag limit.`;
    },
  });
}

function editSongTags(song, restoreFocus) {
  const expected_tags = [...tagsOf(song)];
  const tags = new Set(expected_tags);
  let addInput;
  tagDialog({
    title: `Tags for ${song.title}`,
    description: "Add or remove labels for this song. A song can have up to 16 tags.",
    submit: "Save tags",
    restoreFocus,
    build(form, showError) {
      const chips = document.createElement("div");
      chips.className = "song-tag-chips";
      form.appendChild(chips);
      const input = makeTagInput(form);
      const add = document.createElement("button");
      add.type = "button";
      add.className = "btn";
      add.textContent = "Add tag";
      form.appendChild(add);
      const draw = () => {
        chips.replaceChildren();
        for (const tag of tags) {
          const chip = miniBtn(`${tag} ×`, `Remove tag “${tag}” from this song`, () => {
            tags.delete(tag);
            draw();
            input.focus();
          });
          chip.classList.add("song-tag");
          chip.setAttribute("aria-label", chip.title);
          chips.appendChild(chip);
        }
      };
      addInput = () => {
        const tag = normalizeTagInput(input.value);
        if (!tag) throw new Error("Enter a tag name.");
        if (tags.size >= 16 && !tags.has(tag)) throw new Error("This song already has 16 tags. Remove one first.");
        tags.add(tag);
        input.value = "";
        input.dispatchEvent(new Event("input"));
        draw();
      };
      const addDraft = () => {
        try { addInput(); showError(""); } catch (err) { showError(err.message); }
        input.focus();
      };
      add.onclick = addDraft;
      input.onkeydown = (e) => {
        if (e.key === "Enter" && input.value.trim() && !e.isComposing) { e.preventDefault(); addDraft(); }
      };
      draw();
      return input;
    },
    async save() {
      if ($("#tag-dialog input").value.trim()) addInput();
      try {
        await api("/api/tags/" + encodeURIComponent(song.id), { method: "PUT", body: { tags: [...tags], expected_tags } });
      } catch (e) {
        if (e.status === 409) { await reloadLibrary(); apply(); }
        throw e;
      }
      return `Tags saved for “${song.title}”.`;
    },
  });
}

function removeTag(tag, count) {
  tagDialog({
    title: `Remove tag “${tag}”?`,
    description: `Removes this tag everywhere it’s used (${songCount(count)}), regardless of the current filters.`,
    submit: "Remove tag",
    danger: true,
    restoreFocus: () => $("#filter-toggle"),
    async save() {
      const r = await api("/api/tags?tag=" + encodeURIComponent(tag), { method: "DELETE" });
      return `Removed “${tag}” from ${songCount(r.songs)}.`;
    },
  });
}

function renderPlaylists() {
  const ul = $("#playlist-list");
  ul.innerHTML = "";
  for (const pl of state.playlists) {
    const li = document.createElement("li");
    const open = document.createElement("button");
    open.className = "pl-open";
    if (state.viewType === "playlist" && state.viewValue === pl.slug) {
      open.classList.add("is-active");
      open.setAttribute("aria-current", "page");
    }
    const nm = document.createElement("span");
    nm.className = "pl-name";
    nm.textContent = pl.name;
    const ct = document.createElement("span");
    ct.className = "count";
    ct.textContent = pl.count;
    open.append(nm, ct);
    open.onclick = () => openPlaylist(pl.slug);

    const acts = document.createElement("span");
    acts.className = "pl-actions";
    acts.append(
      miniBtn("✎", "Rename", () => editPlaylist(pl)),
      miniBtn("🗑", "Delete", () => deletePlaylist(pl)),
    );
    li.append(open, acts);
    ul.appendChild(li);
  }
}

/* --------------------------- suggestions --------------------------- */
const SUGGESTION_CLIENT_KEY = "moosic.client";
const SUGGESTION_AUTHOR_KEY = "moosic.author";

function suggestionClientId() {
  let id = "";
  try { id = localStorage.getItem(SUGGESTION_CLIENT_KEY) || ""; } catch (_) { /* ignore */ }
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    const raw = (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
    id = String(raw).replace(/-/g, "").slice(0, 32);
    try { localStorage.setItem(SUGGESTION_CLIENT_KEY, id); } catch (_) { /* ignore */ }
  }
  return id;
}

function suggestionAuthor() {
  try { return localStorage.getItem(SUGGESTION_AUTHOR_KEY) || ""; } catch (_) { return ""; }
}

function rememberSuggestionAuthor(value) {
  try { localStorage.setItem(SUGGESTION_AUTHOR_KEY, value || ""); } catch (_) { /* ignore */ }
}

function suggestionWhen(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return d.toLocaleDateString([], {
    month: "short", day: "numeric",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

function suggestionReplyCount(node) {
  return (node.replies || []).reduce((n, r) => n + 1 + suggestionReplyCount(r), 0);
}

function renderSuggestionNode(node, depth = 0) {
  const card = document.createElement("article");
  card.className = "suggestion-card s-node" + (node.done ? " done" : "")
    + (depth ? " reply" : "");

  /* vote rail (Reddit-style) */
  const vote = document.createElement("div");
  vote.className = "s-vote";
  const up = document.createElement("button");
  up.type = "button";
  up.className = "s-vote-btn" + (node.my_vote === 1 ? " on up" : "");
  up.textContent = "▲";
  up.title = `${node.likes} like${node.likes === 1 ? "" : "s"}`;
  up.setAttribute("aria-label", "Like");
  up.onclick = () => voteSuggestion(node, node.my_vote === 1 ? 0 : 1);
  const score = document.createElement("span");
  score.className = "s-score";
  score.textContent = String(node.likes - node.dislikes);
  score.title = `${node.likes} like${node.likes === 1 ? "" : "s"} · `
    + `${node.dislikes} dislike${node.dislikes === 1 ? "" : "s"}`;
  const down = document.createElement("button");
  down.type = "button";
  down.className = "s-vote-btn" + (node.my_vote === -1 ? " on down" : "");
  down.textContent = "▼";
  down.title = `${node.dislikes} dislike${node.dislikes === 1 ? "" : "s"}`;
  down.setAttribute("aria-label", "Dislike");
  down.onclick = () => voteSuggestion(node, node.my_vote === -1 ? 0 : -1);
  vote.append(up, score, down);

  const main = document.createElement("div");
  main.className = "s-main";

  const top = document.createElement("div");
  top.className = "s-top";
  const badge = document.createElement("span");
  if (depth === 0) {
    const isBug = node.kind === "bug";
    badge.className = "s-badge " + (isBug ? "s-badge-bug" : "s-badge-suggestion");
    badge.textContent = isBug ? "Bug" : "Suggestion";
  } else {
    badge.className = "s-badge s-badge-reply";
    badge.textContent = "Reply";
  }
  const author = document.createElement("span");
  author.className = "s-author-name";
  author.textContent = node.author || "anonymous";
  const when = document.createElement("span");
  when.className = "s-when";
  when.textContent = suggestionWhen(node.created);
  top.append(badge, author);
  if (node.source === "bot") {
    const bot = document.createElement("span");
    bot.className = "s-bot-tag";
    bot.textContent = "bot";
    bot.title = "Replied by Moosic Bot";
    top.append(bot);
  }
  if (node.trusted) {
    const trustTag = document.createElement("span");
    trustTag.className = "s-trust-tag";
    trustTag.textContent = "verified";
    trustTag.title = "Admin-verified — Moosic Bot trusts this";
    top.append(trustTag);
  }
  if (depth === 0 && node.bot_state === "needs-info" && !node.done) {
    const info = document.createElement("span");
    info.className = "s-bot-tag";
    info.textContent = "needs details";
    top.append(info);
  }
  top.append(when);
  if (node.done) {
    const done = document.createElement("span");
    done.className = "s-done-tag";
    done.textContent = "finished";
    top.append(done);
  }

  const text = document.createElement("p");
  text.className = "s-text";
  text.textContent = node.text;

  const actions = document.createElement("div");
  actions.className = "s-actions";
  const replyBtn = document.createElement("button");
  replyBtn.type = "button";
  replyBtn.className = "s-link-btn";
  replyBtn.textContent = "Reply";
  replyBtn.onclick = () => {
    const existing = card.querySelector(".s-reply-form");
    if (existing) { existing.remove(); return; }
    card.appendChild(suggestionReplyForm(node, depth));
  };
  actions.appendChild(replyBtn);
  const nReplies = suggestionReplyCount(node);
  if (nReplies) {
    const count = document.createElement("span");
    count.className = "s-reply-count";
    count.textContent = `${nReplies} repl${nReplies === 1 ? "y" : "ies"}`;
    actions.appendChild(count);
  }
  if (depth === 0) {
    const finish = document.createElement("button");
    finish.type = "button";
    finish.className = "s-link-btn" + (node.done ? " reopen" : "");
    finish.textContent = node.done ? "Reopen thread" : "Mark finished";
    finish.onclick = () => toggleSuggestionDone(node);
    actions.appendChild(finish);
    if (state.adminVerified) {
      const trust = document.createElement("button");
      trust.type = "button";
      trust.className = "s-link-btn";
      trust.textContent = node.trusted_thread ? "Remove trust" : "Trust for bot";
      trust.onclick = () => setSuggestionTrust(node, !node.trusted_thread);
      actions.appendChild(trust);
    }
  }

  main.append(top, text, actions);

  if (node.replies && node.replies.length) {
    const replies = document.createElement("div");
    replies.className = "s-replies";
    for (const child of node.replies) replies.appendChild(renderSuggestionNode(child, depth + 1));
    main.appendChild(replies);
  }

  card.append(vote, main);
  return card;
}

function suggestionReplyForm(parent, depth) {
  const form = document.createElement("form");
  form.className = "s-reply-form";
  const textarea = document.createElement("textarea");
  textarea.rows = 2;
  textarea.maxLength = 600;
  textarea.required = true;
  textarea.placeholder = "Reply to this " + (depth ? "reply" : "thread") + "…";
  const row = document.createElement("div");
  row.className = "s-reply-row";
  const author = document.createElement("input");
  author.type = "text";
  author.maxLength = 60;
  author.placeholder = "your name (optional)";
  author.value = suggestionAuthor();
  author.autocomplete = "nickname";
  const send = document.createElement("button");
  send.type = "submit";
  send.className = "btn btn-primary";
  send.textContent = "Reply";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = "Cancel";
  cancel.onclick = () => form.remove();
  row.append(author, cancel, send);
  form.append(textarea, row);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = textarea.value.trim();
    if (!text) { textarea.focus(); return; }
    send.disabled = true;
    send.textContent = "Posting…";
    try {
      await api("/api/suggestions", {
        method: "POST",
        body: { text, author: author.value, parent_id: parent.id },
      });
      rememberSuggestionAuthor(author.value.trim());
      await reloadSuggestions();
      toast(parent.done ? "Reply posted — thread reopened" : "Reply posted");
    } catch (err) {
      send.disabled = false;
      send.textContent = "Reply";
      toast(err.message, true);
    }
  };
  return form;
}

async function voteSuggestion(node, value) {
  try {
    const r = await api("/api/suggestions/" + encodeURIComponent(node.id) + "/vote", {
      method: "POST",
      body: { value, client_id: suggestionClientId() },
    });
    node.likes = r.likes;
    node.dislikes = r.dislikes;
    node.my_vote = r.my_vote;
    renderSuggestions();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderSuggestions() {
  const list = $("#suggestion-list");
  if (!state.suggestionsLoaded) {
    $("#suggestions-count").textContent = "Loading…";
    $("#suggestions-empty").hidden = true;
    list.replaceChildren();
    return;
  }
  const items = state.suggestions || [];
  const open = items.filter((s) => !s.done).length;
  const replies = items.reduce((n, s) => n + suggestionReplyCount(s), 0);
  $("#suggestions-count").textContent = items.length
    ? `${open} open · ${items.length - open} done · ${replies} repl${replies === 1 ? "y" : "ies"}`
    : "";
  $("#suggestions-empty").hidden = items.length !== 0;
  list.replaceChildren();
  for (const item of items) list.appendChild(renderSuggestionNode(item));
}

async function reloadSuggestions() {
  if (state.suggestionsLoading) return;
  state.suggestionsLoading = true;
  try {
    const data = await api("/api/suggestions?client_id="
      + encodeURIComponent(suggestionClientId()));
    state.suggestions = data.suggestions || [];
    state.suggestionsLoaded = true;
    renderSuggestions();
  } catch (e) {
    state.suggestionsLoaded = true;
    renderSuggestions();
    toast("Failed to load suggestions: " + e.message, true);
  } finally {
    state.suggestionsLoading = false;
  }
}

async function toggleSuggestionDone(node) {
  const done = !node.done;
  try {
    await api("/api/suggestions/" + encodeURIComponent(node.id),
              { method: "PATCH", body: { done } });
    await reloadSuggestions();
    toast(done ? "Thread marked finished" : "Thread reopened");
  } catch (e) {
    toast(e.message, true);
  }
}

async function setSuggestionTrust(node, trusted) {
  try {
    await api("/api/admin/suggestions/" + encodeURIComponent(node.id) + "/trust",
              { method: "POST", body: { trusted } });
    await reloadSuggestions();
    toast(trusted
      ? "Marked verified — Moosic Bot will trust this thread"
      : "Trust removed");
  } catch (e) {
    toast(e.message, true);
  }
}

function setView(type) {
  setPlaylistsOpen(false);
  closeLibraryPopup();
  state.viewType = type;
  state.viewValue = "";
  if (type !== "playlist") state.playlist = null;
  if (type === "suggestions") state.suggestionsLoaded = false;
  apply();
  $("#main").scrollTop = 0;
}

function goHome() {
  state.query = "";
  $("#search").value = "";
  closeSearchDropdown();
  setView("all");
}

// Every top-level page; the queue timeline lives alongside them.
const VIEW_IDS = [
  "library-view", "search-view", "shortcuts-view", "suggestions-view",
  "admin-panel",
];
function showView(id) {
  $("#back-home").hidden = state.viewType === "all";
  if (id !== "library-view") closeLibraryPopup();
  for (const viewId of VIEW_IDS) {
    const el = document.getElementById(viewId);
    if (el) el.hidden = viewId !== id;
  }
}

function applyInner() {
  if (state.viewType === "admin") {
    showView("admin-panel");
    renderPlaylists();
    loadQuota();
    loadAdminAuth();
    return;
  }
  if (state.viewType === "search") {
    showView("search-view");
    renderPlaylists();
    renderSearchPage();
    return;
  }
  if (state.viewType === "shortcuts") {
    showView("shortcuts-view");
    renderPlaylists();
    return;
  }
  if (state.viewType === "suggestions") {
    showView("suggestions-view");
    renderPlaylists();
    renderSuggestions();
    if (!state.suggestionsLoaded) reloadSuggestions();
    return;
  }
  showView("library-view");
  // All Songs defaults to random order; playlists keep their own order.
  const orderedView = state.viewType === "playlist";
  if (state.sort === "default" && !orderedView) state.sort = "random";
  const playlistSort = $("#playlist-sort-option");
  playlistSort.hidden = !orderedView;
  playlistSort.firstElementChild.disabled = !orderedView;
  const sortOption = $(`#sort input[value="${state.sort}"]`);
  sortOption.checked = true;
  $("#sort-toggle").title = `Sort by: ${sortOption.parentElement.textContent.trim()}`;
  syncFilterUI();
  const q = state.query.trim().toLowerCase();
  let rows = orderedView ? (state.playlist?.songs || []).slice() : state.master.slice();
  const total = rows.length;
  if (q) {
    rows = rows.filter((s) =>
      `${s.title || ""} ${s.artist || ""} ${s.genre || ""} ${tagsOf(s).join(" ")}`.toLowerCase().includes(q));
  }
  const f = state.filters;
  const filterByListenScore = listenScoreFilterActive();
  rows = rows.filter((s) => {
    // Selection is an allow-list; "invert" turns it into a deny-list.
    const genre = s.genre || "Unsorted";
    if (f.genres.has(genre) === f.invert) return false;
    if (filterByListenScore) {
      const score = listenScoreOf(s.id);
      if (score === undefined || score < f.listenScoreMin || score > f.listenScoreMax) return false;
    }
    if (f.tags.size !== state.tagEntries.length) {
      const tags = tagsOf(s);
      if (tags.length ? !tags.some((tag) => f.tags.has(tag)) : !f.tags.has(UNTAGGED)) return false;
    }
    return true;
  });
  const sorters = {
    "listen-score": (a, b) => (listenScoreOf(b.id) ?? -1) - (listenScoreOf(a.id) ?? -1),
    title: (a, b) => a.title.localeCompare(b.title),
    artist: (a, b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title),
    genre: (a, b) => a.genre.localeCompare(b.genre) || a.artist.localeCompare(b.artist),
    duration: (a, b) => (a.duration || 0) - (b.duration || 0),
  };
  if (state.sort === "random") {
    for (const { id } of rows) {
      if (!randomSongRanks.has(id)) randomSongRanks.set(id, Math.random());
    }
    rows.sort((a, b) => randomSongRanks.get(a.id) - randomSongRanks.get(b.id));
  } else if (state.sort !== "default") {
    rows.sort(sorters[state.sort]);
  }
  if (rows.length !== state.filtered.length || rows.some((song, i) => song.id !== state.filtered[i].id)) {
    state.songLimit = SONG_BATCH;
  }
  state.filtered = rows;
  renderLibrarySongs();
  renderHero();
  renderPlaylists();

  $("#view-count").textContent = `${rows.length.toLocaleString()}/${total.toLocaleString()} tracks`;
  $("#tag-shown").disabled = shownSongIds().length === 0;
  for (const selector of ["#library-play", "#library-shuffle", "#library-queue", "#library-shuffle-queue"]) {
    $(selector).disabled = rows.length === 0;
  }
  $("#empty").hidden = rows.length !== 0;
}

function apply() {
  if (state.viewType !== "admin" && location.pathname === ADMIN_PATH) {
    history.pushState(null, "", BASE);
  }
  applyInner();
  document.querySelectorAll("button[data-view]").forEach((b) => {
    const active = b.dataset.view === state.viewType;
    b.classList.toggle("is-active", active);
    if (active) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
}

function renderHero() {
  const playlist = state.viewType === "playlist" ? state.playlist : null;
  $("#hero").hidden = !playlist;
  $("#library-title").hidden = !!playlist;
  if (!playlist) return;
  $("#hero-title").textContent = playlist.name;
  $("#hero-meta").textContent = playlist.description || "";
  $("#hero-meta").hidden = !playlist.description;
  renderHeroArt(state.filtered);
  const box = $("#playlist-actions");
  box.replaceChildren();
  for (const [label, fn] of [
    ["＋ Add songs", () => openAddSongsPicker(playlist)],
    ["💾 Save offline", () => saveOfflineList(state.filtered)],
    ["⬇ Export for Apple Music", () => exportScope("playlist", playlist.slug)],
    ["✎ Rename", () => editPlaylist(playlist)],
    ["🗑 Delete", () => deletePlaylist(playlist)],
  ]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.textContent = label;
    b.onclick = fn;
    box.appendChild(b);
  }
}

function usesMosaic() {
  return state.viewType === "all" && state.libraryLayout === "mosaic";
}

const mosaicWrap = $("#song-mosaic-wrap");
const mosaicTiles = $("#song-mosaic");
let mosaicColumns = 0;
let mosaicLayout = [];
let mosaicCursor = 0;
let mosaicRows = 0;

function updateMosaicWidth() {
  const width = mosaicWrap.getBoundingClientRect().width;
  const { columns, step } = mosaicMetrics(width);
  mosaicTiles.style.setProperty("--tile-step", `${step}px`);
  return columns;
}

function resizeMosaic() {
  if (!usesMosaic() || mosaicWrap.hidden) return;
  if (updateMosaicWidth() === mosaicColumns) return;
  const active = document.activeElement;
  const songId = active.closest(".song-tile")?.dataset.songId;
  const action = active.dataset.tileAction;
  renderLibrarySongs();
  if (songId && action) songControl(songId, `[data-tile-action="${action}"]`)?.focus({ preventScroll: true });
}

if ("ResizeObserver" in window) new ResizeObserver(resizeMosaic).observe(mosaicWrap);
else window.addEventListener("resize", resizeMosaic);

let nextSongBatchTrigger;
const songBatchObserver = "IntersectionObserver" in window ? new IntersectionObserver((entries) => {
  if (state.viewType !== "all" || !entries.some((entry) =>
    entry.target === nextSongBatchTrigger && entry.isIntersecting)) return;
  const start = state.songLimit;
  state.songLimit += SONG_BATCH;
  renderLibrarySongs(start);
}, { root: $("#main") }) : null;

function renderLibrarySongs(start = 0) {
  const isAll = state.viewType === "all";
  const mosaic = usesMosaic();
  const list = $("#tracklist");
  list.hidden = mosaic;
  mosaicWrap.hidden = !mosaic;
  const toggle = $("#layout-toggle");
  toggle.hidden = !isAll;
  toggle.setAttribute("aria-pressed", String(state.libraryLayout === "list"));
  const paged = isAll && songBatchObserver !== null;
  const total = state.filtered.length;
  const end = paged ? Math.min(state.songLimit, total) : total;
  const rows = $("#track-rows");
  songBatchObserver?.disconnect();
  nextSongBatchTrigger?.remove();
  nextSongBatchTrigger = null;
  if (!start) {
    mosaicTiles.replaceChildren();
    rows.replaceChildren();
  }
  let previousMosaicRows = 0;
  if (mosaic) {
    // Pack the whole result set once, but mount tiles in batches, without
    // seams or moving previously rendered tiles as more songs load.
    if (!start) {
      mosaicColumns = updateMosaicWidth();
      mosaicLayout = packMosaic(state.filtered.map((song) => mosaicTileSize(listenScoreOf(song.id))), mosaicColumns);
      mosaicCursor = mosaicRows = 0;
    }
    previousMosaicRows = mosaicRows;
    renderMosaic(end - start);
  } else {
    const step = paged ? SONG_BATCH : end;
    for (let i = start; i < end; i += step) {
      const segment = document.createElement("div");
      segment.className = "song-segment";
      renderRows(segment, i, Math.min(i + step, end));
      rows.appendChild(segment);
    }
  }
  if (end < total) {
    // Observe the whole last quarter so a fast scroll past the 75% point still loads.
    nextSongBatchTrigger = document.createElement("div");
    nextSongBatchTrigger.className = "song-batch-trigger";
    nextSongBatchTrigger.setAttribute("aria-hidden", "true");
    if (mosaic) {
      const triggerRow = previousMosaicRows + (mosaicRows - previousMosaicRows) * 0.75;
      nextSongBatchTrigger.style.top = `calc(${triggerRow} * var(--tile-step))`;
      mosaicTiles.appendChild(nextSongBatchTrigger);
    } else {
      rows.lastElementChild.appendChild(nextSongBatchTrigger);
    }
    songBatchObserver.observe(nextSongBatchTrigger);
  }
}

function songControl(songId, selector) {
  return [...document.querySelectorAll(`[data-song-id="${CSS.escape(songId)}"]`)]
    .map((row) => row.querySelector(selector)).find((control) => control?.getClientRects().length);
}

function songActionButton(song, className) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = "⋮";
  b.title = "Song details and actions";
  b.setAttribute("aria-haspopup", "dialog");
  b.setAttribute("aria-label", `Details and actions for ${song.title}`);
  b.onclick = (e) => { e.stopPropagation(); openActionSheet(song, b); };
  return b;
}

function mosaicAction(action, icon, label, name, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.tileAction = action;
  button.append(icon);
  button.title = label;
  button.setAttribute("aria-label", `${label}: ${name}`);
  button.onclick = handler;
  return button;
}

function playNextIcon() {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const marker = document.createElementNS(ns, "path");
  marker.setAttribute("d", "M3 2v8l7-4z");
  marker.setAttribute("fill", "currentColor");
  const lines = document.createElementNS(ns, "path");
  lines.setAttribute("d", "M13 6h8M3 13h18M3 19h18");
  lines.setAttribute("fill", "none");
  lines.setAttribute("stroke", "currentColor");
  lines.setAttribute("stroke-width", "2");
  lines.setAttribute("stroke-linecap", "round");
  icon.append(marker, lines);
  return icon;
}

function renderMosaic(limit) {
  const fragment = document.createDocumentFragment();
  while (mosaicCursor < mosaicLayout.length) {
    const { index, row, column, width, height } = mosaicLayout[mosaicCursor];
    if (index >= 0 && limit === 0) break;
    mosaicCursor++;
    const tile = document.createElement("div");
    tile.style.setProperty("--x", column);
    tile.style.setProperty("--y", row);
    tile.style.setProperty("--w", width);
    tile.style.setProperty("--h", height);
    mosaicRows = Math.max(mosaicRows, row + height);
    fragment.appendChild(tile);
    if (index < 0) {
      tile.className = "song-mosaic-fill";
      tile.setAttribute("aria-hidden", "true");
      continue;
    }
    limit--;
    const song = state.filtered[index];
    tile.className = "song-tile";
    tile.setAttribute("role", "listitem");
    tile.dataset.songId = song.id;
    tile.dataset.scoreBand = width;
    if (song.id === state.currentId) tile.classList.add("is-playing");

    const name = song.artist ? `${song.title} — ${song.artist}` : song.title;
    const info = [name];
    if (song.genre) info.push(song.genre);
    if (state.offline.has(song.id)) info.push("Available offline");
    tile.title = info.join(" · ");
    const face = document.createElement("div");
    face.className = "song-tile-face";
    face.setAttribute("aria-hidden", "true");
    const art = artEl(song, "song-tile-art");
    const caption = document.createElement("span");
    caption.className = "song-tile-caption";
    const title = document.createElement("strong");
    title.textContent = song.title;
    const artist = document.createElement("span");
    artist.textContent = song.artist || "";
    caption.append(title, artist);
    face.append(art, caption);
    const cover = document.createElement("button");
    cover.type = "button";
    cover.className = "song-tile-cover";
    cover.dataset.tileAction = "cover";
    cover.setAttribute("aria-label", `Play: ${name}`);
    cover.onclick = () => play(song.id);
    const toolbar = document.createElement("div");
    toolbar.className = "song-tile-toolbar";
    toolbar.append(
      mosaicAction("next", playNextIcon(), "Play next", name, () => enqueue(song.id, true)),
      mosaicAction("queue", "＋", "Add to queue", name, () => enqueue(song.id, false)),
    );
    tile.append(face, cover, toolbar);
  }
  mosaicTiles.appendChild(fragment);
  mosaicTiles.style.setProperty("--mosaic-rows", mosaicRows);
}

function renderRows(segment, start, end) {
  for (let i = start; i < end; i++) {
    const s = state.filtered[i];
    const row = document.createElement("div");
    row.className = "track";
    row.dataset.id = s.id;
    row.dataset.songId = s.id;
    row.tabIndex = 0;
    if (s.id === state.currentId) row.classList.add("is-playing");
    if (s.missing) row.classList.add("missing");

    const idx = document.createElement("span");
    idx.className = "idx";
    idx.textContent = i + 1;

    const title = document.createElement("span");
    title.className = "track-title";
    title.appendChild(artEl(s, "row-art"));
    const text = document.createElement("span");
    text.className = "track-text";
    const strong = document.createElement("strong");
    strong.textContent = s.missing ? "⚠ missing from master" : s.title;
    if (!s.missing && state.offline.has(s.id)) {
      const off = document.createElement("span");
      off.className = "offline-badge";
      off.textContent = "⬇";
      off.title = "Available offline";
      strong.append(" ", off);
    }
    const artist = document.createElement("span");
    artist.textContent = (s.artist || "") + (s.has_asset === false ? " · ⏳ not downloaded" : "");
    text.append(strong, artist);
    title.appendChild(text);

    const genre = document.createElement("span");
    genre.className = "genre";
    genre.textContent = s.genre || "";

    const score = document.createElement("span");
    appendListenScoreEditor(score, s);

    const acts = document.createElement("span");
    acts.className = "acts";
    if (state.viewType === "playlist") {
      acts.append(
        miniBtn("↑", "Move up", () => moveInPlaylist(s.id, -1)),
        miniBtn("↓", "Move down", () => moveInPlaylist(s.id, 1)),
        miniBtn("✕", "Remove from playlist", () => removeFromPlaylist(s.id)),
      );
    } else if (!s.missing) {
      acts.append(
        miniBtn("＋", "Add to playlist", () => addToPlaylist(s)),
        miniBtn("✎", "Edit", () => editSong(s)),
        miniBtn("🗑", "Delete", () => deleteSong(s)),
      );
    }
    if (!s.missing) acts.appendChild(songActionButton(s, "mini-btn kebab"));

    const time = document.createElement("span");
    time.className = "time";
    time.textContent = s.duration ? fmtTime(s.duration) : "–";

    row.append(idx, title, genre, score, acts, time);
    const activate = (e) => {
      if (e.target.closest("button, a, input")) return;
      play(s.id);
    };
    bindPlayGesture(row, activate);
    row.onkeydown = (e) => { if (e.key === "Enter") activate(e); };
    segment.appendChild(row);
  }
}

/* ------------------------------ playback ---------------------------- */
function songById(id) { return state.index.get(id) || (state.playlist && state.playlist.songs.find((s) => s.id === id)); }

let trackSelection = 0;
let directSelection = 0;
function selectTrack(candidates, onSelection, direct = false) {
  // An unsuccessful direct pick must not cancel an in-flight advance.
  const request = direct ? ++directSelection : ++trackSelection;
  const generation = trackSelection;
  function scan(cachedUrls) {
    for (const candidate of candidates()) {
      const song = songById(candidate.id);
      if (!song || song.missing) continue;
      if (song.has_asset === false) {
        if (!navigator.serviceWorker?.controller) continue;
        if (cachedUrls === undefined && window.caches) {
          // Only inspect offline storage for a confirmed server miss. Rescan
          // the live queue after the lookup, unless playback has since changed.
          return cachedAudioUrls().then((urls) => {
            if (direct ? request === directSelection : request === trackSelection) scan(urls);
          });
        }
        const cached = cachedUrls?.has(streamUrl(song)) ?? state.offline.has(song.id);
        if (!cached) continue;
      }
      if (generation === trackSelection) onSelection(candidate);
      return;
    }
    onSelection(null);
  }
  return scan();
}

function selectSong(id, onSelection) {
  const song = songById(id);
  if (!song || song.missing) return;
  return selectTrack(() => [{ id }], (choice) => {
    if (choice) onSelection();
    else if (songById(id)?.has_asset === false) {
      toast(`“${song.title}” is unavailable: the server has no audio and there’s no playable offline copy on this device.`, true);
    }
  }, true);
}

function setPlayerVisible(visible) {
  if (!visible) {
    if (player.contains(document.activeElement) || nowSheet.contains(document.activeElement)) {
      $(".brand").focus({ preventScroll: true });
    }
    closeNowSheet();
  }
  player.inert = !visible;
  document.documentElement.classList.toggle("player-visible", visible);
}

function syncPlayIcon() {
  const icon = audio.paused ? "▶" : "❚❚";
  document.querySelectorAll(".js-play").forEach((el) => { el.textContent = icon; });
  if ("mediaSession" in navigator) {
    navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
  }
}

function syncTimes() {
  document.querySelectorAll(".js-cur").forEach((el) => { el.textContent = fmtTime(audio.currentTime); });
  document.querySelectorAll(".js-end").forEach((el) => { el.textContent = fmtTime(audio.duration); });
  const pct = audio.duration ? (audio.currentTime / audio.duration) * 1000 : 0;
  document.querySelectorAll(".js-seek").forEach((el) => { if (!el._dragging) el.value = pct; });
  if ("mediaSession" in navigator && isFinite(audio.duration) && audio.duration > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(Math.max(audio.currentTime, 0), audio.duration),
      });
    } catch (_) { /* not supported / out of range */ }
  }
}

function updateMediaSession(song) {
  if (!("mediaSession" in navigator) || !song) return;
  const artwork = [];
  if (song.has_cover) {
    try {
      artwork.push({
        src: new URL(BASE + "api/cover/" + encodeURIComponent(song.id), location.origin).href,
        sizes: "512x512", type: "image/jpeg",
      });
    } catch (_) { /* ignore */ }
  }
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title || "",
    artist: song.artist || "",
    album: song.album || song.genre || "",
    artwork,
  });
}

function setupMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const handlers = {
    play: () => togglePlay(),
    pause: () => pausePlayback(),
    previoustrack: () => prevTrack(),
    nexttrack: () => nextTrack(),
    seekbackward: (d) => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); },
    seekforward: (d) => {
      audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + (d.seekOffset || 10));
    },
    seekto: (d) => { if (typeof d.seekTime === "number") audio.currentTime = d.seekTime; },
    stop: stopPlayback,
  };
  for (const [name, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(name, fn); } catch (_) { /* unsupported */ }
  }
}

function syncVolume() {
  document.querySelectorAll(".js-vol").forEach((el) => {
    const v = volumeToSlider(audio.volume);
    if (Number(el.value) !== v) el.value = v;
  });
  const icon = (audio.muted || audio.volume === 0) ? "🔇" : "🔊";
  document.querySelectorAll(".js-vol-icon").forEach((el) => { el.textContent = icon; });
}

function syncNow(song) {
  document.querySelectorAll(".js-now-title").forEach((el) => {
    el.textContent = song ? song.title : "Nothing playing";
  });
  document.querySelectorAll(".js-now-artist").forEach((el) => {
    el.textContent = song ? (song.artist + (song.genre ? " · " + song.genre : "")) : "Pick a track to begin";
  });
  document.querySelectorAll(".js-now-art").forEach((el) => { if (song) paintArtInto(el, song); });
  document.querySelectorAll(".js-now-link").forEach((el) => {
    if (song && song.youtube_url) { el.href = song.youtube_url; el.hidden = false; } else el.hidden = true;
  });
  syncPlayerListenScore();
}

function recordPlayed(id) {
  // Record every play (repeats included) so History reflects what was played.
  const entry = { id, source: state.currentSource, autoPos: state.autoPos };
  state.history.unshift(entry);
  if (state.history.length > HISTORY_LIMIT) state.history.length = HISTORY_LIMIT;
  savePlayHistory();
}

/* A Web Audio gain node lets us boost quiet tracks (audio.volume is capped at
 * 1.0). On iOS never attach the element to the graph: it would then depend on
 * an AudioContext that WebKit can suspend when the app is backgrounded. */
let audioGraphCtx = null;
let audioGraphGain = null;
let currentGainDb = 0;
let originalPlaybackUrl = "";
let playbackRequested = false;
function ensureAudioGraph() {
  if (IS_IOS || audioGraphGain) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    audioGraphCtx = new Ctx();
    const source = audioGraphCtx.createMediaElementSource(audio);
    audioGraphGain = audioGraphCtx.createGain();
    source.connect(audioGraphGain);
    audioGraphGain.connect(audioGraphCtx.destination);
  } catch (_) {
    audioGraphCtx = null;
    audioGraphGain = null;
  }
}
function gainFactor(db) {
  const v = Number(db);
  return isFinite(v) ? Math.pow(10, v / 20) : 1;
}
function applySongGain(db) {
  const v = Number(db);
  currentGainDb = isFinite(v) ? v : 0;
  ensureAudioGraph();
  if (!audioGraphGain) return;
  audioGraphGain.gain.value = gainFactor(currentGainDb);
}
function resumeAudioGraph() {
  if (audioGraphCtx && audioGraphCtx.state !== "running") {
    audioGraphCtx.resume().catch(() => {});
  }
}
// Mute the graph on pause to suppress any leftover buffered audio.
function pausePlayback() {
  trackSelection += 1;
  playbackRequested = false;
  if (audioGraphGain) audioGraphGain.gain.value = 0;
  audio.pause();
}
// Keep controls available on pause; only a finished or stopped run hides them.
function finishPlayback() {
  cancelStopGestures();
  clearStopAfter();
  pausePlayback();
  setPlayerVisible(false);
}
function stopPlayback() {
  stopPreview(false);
  finishPlayback();
  audio.currentTime = 0;
  syncTimes();
}
function startPlayback() {
  trackSelection += 1;
  stopPreview(false);
  playbackRequested = true;
  if (IS_IOS) {
    try {
      const session = navigator.audioSession;
      if (session && session.type !== "playback") session.type = "playback";
    } catch (_) { /* direct playback still works without AudioSession */ }
  }
  ensureAudioGraph();
  resumeAudioGraph();
  if (audioGraphGain) audioGraphGain.gain.value = gainFactor(currentGainDb);
  audio.play().catch(() => {});
}

function startAudio(id, { source = null, record = true, autoplay = true } = {}) {
  const song = songById(id);
  if (!song || song.missing) return;
  trackSelection += 1;
  cancelStopGestures();
  clearStopAfter();
  const prev = state.currentId;
  stopPreview(false);
  state.currentId = id;
  if (source) state.currentSource = source;
  applySongGain(song.gain_db);
  resumeAudioGraph();
  const url = playbackUrl(song);
  const original = streamUrl(song);
  originalPlaybackUrl = url !== original ? original : "";
  playbackRequested = false;
  audio.src = url;
  if (autoplay) startPlayback();
  syncNow(song);
  if (prev !== id && prev) {
    document.querySelectorAll(`:is(.track, .song-tile)[data-song-id="${CSS.escape(prev)}"]`)
      .forEach((r) => r.classList.remove("is-playing"));
  }
  document.querySelectorAll(`:is(.track, .song-tile)[data-song-id="${CSS.escape(id)}"]`)
    .forEach((r) => r.classList.add("is-playing"));
  localStorage.setItem("moosic.last", id);
  updateMediaSession(song);
  if (record) recordPlayed(id);
  if (queuePanelOpen()) renderQueue();
}

/* --------------------------- quick preview --------------------------- */
// Audition a track without touching the queue, autoplay order or "last played":
// a short throwaway player jumps into the middle of the song and stops itself.
const PREVIEW_SECONDS = 10;
const previewAudio = new Audio();
previewAudio.preload = "none";
let previewId = null;
let previewTimer = 0;
let previewResume = false;

function stopPreview(resume = true) {
  if (!previewId) return;
  clearTimeout(previewTimer);
  previewTimer = 0;
  previewAudio.onended = null;
  previewAudio.onerror = null;
  previewAudio.onloadedmetadata = null;
  previewAudio.pause();
  previewAudio.removeAttribute("src");
  previewId = null;
  const wasPlaying = previewResume;
  previewResume = false;
  if (resume && wasPlaying) startPlayback();
}

function previewSong(song) {
  if (!song || song.missing) return;
  return selectSong(song.id, () => startPreview(songById(song.id)));
}

function startPreview(song) {
  trackSelection += 1;
  if (previewId === song.id) { stopPreview(); return; }
  const resume = previewResume || (!audio.paused && !!state.currentId);
  stopPreview(false);
  previewId = song.id;
  previewResume = resume;
  if (!audio.paused) pausePlayback();
  const gain = IS_IOS ? 1 : gainFactor(song.gain_db);
  previewAudio.volume = Math.min(1, audio.volume * gain);
  previewAudio.onended = () => stopPreview();
  const original = streamUrl(song);
  const loadPreview = (url) => {
    const onError = () => {
      if (previewAudio.onerror !== onError) return;
      if (url !== original) loadPreview(original);
      else stopPreview();
    };
    previewAudio.onerror = onError;
    previewAudio.onloadedmetadata = () => {
      const dur = previewAudio.duration;
      // ~1/3 in usually skips the intro without landing on a fade-out.
      if (isFinite(dur) && dur > PREVIEW_SECONDS) {
        previewAudio.currentTime = Math.max(0, Math.min(dur * 0.35, dur - PREVIEW_SECONDS));
      }
    };
    previewAudio.src = url;
    // Start in the click gesture; preload="none" doesn't guarantee metadata
    // arrives on its own, and mobile browsers may require the gesture to play.
    previewAudio.play().then(() => {
      if (previewAudio.onerror === onError) {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(() => stopPreview(), PREVIEW_SECONDS * 1000);
      }
    }).catch(onError);
  };
  loadPreview(playbackUrl(song));
  toast(`Previewing “${song.title}” for ${PREVIEW_SECONDS}s`);
}

function shuffleArray(ids) {
  const a = ids.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Listen Score–weighted random order (Efraimidis–Spirakis). Normalize the
// percentile so the existing weight curve still runs from 0.25 to 8.25.
function weightOf(id) {
  const score = listenScoreOf(id);
  return score === undefined ? 1 : 0.25 + 8 * (score / LISTEN_SCORE_MAX);
}
function smartOrder(ids) {
  return ids
    .map((id) => ({ id, key: Math.pow(Math.random(), 1 / weightOf(id)) }))
    .sort((a, b) => b.key - a.key)
    .map((o) => o.id);
}

function buildOrder(ctx, startId) {
  const rest = ctx.filter((x) => x !== startId);
  if (state.shuffle === "smart") return [startId, ...smartOrder(rest)];
  if (state.shuffle === "on") return [startId, ...shuffleArray(rest)];
  return ctx.slice();
}

// Re-order the autoplay tail for the current shuffle mode, keeping the current
// track (and everything already played) where it is. The explicit queue is a
// separate list, so it is never re-ordered here.
function rebuildAuto() {
  if (!state.context.length) return;
  const head = state.autoPos >= 0 ? state.auto.slice(0, state.autoPos + 1) : [];
  const headSet = new Set(head);
  const played = new Set(state.history.map((h) => h.id));
  const queued = new Set(state.queue);
  const rest = state.context.filter(
    (id) => !played.has(id) && !headSet.has(id) && !queued.has(id));
  const ordered = state.shuffle === "smart" ? smartOrder(rest)
    : state.shuffle === "on" ? shuffleArray(rest) : rest;
  state.auto = head.concat(ordered);
  if (state.autoPos >= state.auto.length) state.autoPos = state.auto.length - 1;
}

function sameContext(ids) {
  if (ids.length !== state.context.length) return false;
  for (let i = 0; i < ids.length; i++) if (ids[i] !== state.context[i]) return false;
  return true;
}

// Play `id` now. If the requested view is the same as the current autoplay
// context, jump to the existing entry; otherwise start a fresh autoplay order
// from `contextIds` (the current view by default). The explicit queue survives
// a context change so user-queued songs are not lost.
function play(id, contextIds) {
  return selectSong(id, () => playInContext(id, contextIds));
}

function playInContext(id, contextIds) {
  const ctx = (contextIds && contextIds.length)
    ? contextIds.slice()
    : (state.filtered.length ? state.filtered.map((s) => s.id) : [id]);

  const qi = state.queue.indexOf(id);
  if (qi >= 0 && sameContext(ctx)) {
    // Clicking a song that is waiting in the explicit queue consumes it.
    state.queue.splice(qi, 1);
    startAudio(id, { source: "explicit" });
    return;
  }
  if (qi >= 0) state.queue.splice(qi, 1); // don't play it twice
  if (sameContext(ctx)) {
    const ai = state.auto.indexOf(id);
    if (ai >= 0) {
      state.autoPos = ai;
      startAudio(id, { source: "auto" });
      return;
    }
  }

  state.context = ctx;
  state.auto = buildOrder(ctx, id);
  state.autoPos = Math.max(0, state.auto.indexOf(id));
  startAudio(id, { source: "auto" });
}

function playFirst(ids, start = (id) => playInContext(id, ids)) {
  if (!ids.length) return;
  const candidates = ids.map((id) => ({ id }));
  return selectTrack(() => candidates, (choice) => {
    if (choice) start(choice.id);
    else toast("No available tracks in this list", true);
  });
}

// Play an explicit ordered list (used by "Shuffle filtered" so the order is
// exactly what the user sees, regardless of the global shuffle mode).
function playOrder(ids) {
  const clean = ids.filter((id) => songById(id));
  return playFirst(clean, (first) => {
    const qi = state.queue.indexOf(first);
    if (qi >= 0) state.queue.splice(qi, 1);
    state.context = clean.slice();
    state.auto = clean.slice();
    state.autoPos = clean.indexOf(first);
    startAudio(first, { source: "auto" });
  });
}

function* nextCandidates() {
  for (const [queueIndex, id] of state.queue.entries()) yield { id, queueIndex };
  const length = state.auto.length;
  const first = state.autoPos + 1;
  // Repeat All may wrap, but never inspect more than one lap.
  const end = state.repeat === "all" ? first + length : length;
  for (let i = first; i < end; i++) {
    const autoPos = i % length;
    yield { id: state.auto[autoPos], autoPos };
  }
}

function nextTrack() {
  clearStopAfter();
  return selectTrack(nextCandidates, (choice) => {
    if (choice?.queueIndex !== undefined) {
      state.queue.splice(0, choice.queueIndex + 1);
      startAudio(choice.id, { source: "explicit" });
      return;
    }
    state.queue.length = 0;
    if (choice) {
      state.autoPos = choice.autoPos;
      startAudio(choice.id, { source: "auto" });
    } else {
      finishPlayback();
      if (queuePanelOpen()) renderQueue();
    }
  });
}

function prevTrack() {
  clearStopAfter();
  if (audio.currentTime > 3) { trackSelection += 1; audio.currentTime = 0; return; }
  if (state.history.length > 1) {
    return selectTrack(() => state.history.slice(1), (prev) => {
      const current = state.history[0];
      if (current?.source === "explicit") state.queue.unshift(current.id);
      state.history.splice(0, prev ? state.history.indexOf(prev) : state.history.length);
      savePlayHistory();
      if (!prev) { audio.currentTime = 0; return; }
      // Restore the autoplay position so Next retraces the playback sequence.
      if (prev.autoPos >= 0) state.autoPos = prev.autoPos;
      startAudio(prev.id, { source: prev.source, record: false });
    });
  }
  if (state.repeat === "all" && state.auto.length) {
    return selectTrack(function* () {
      for (let autoPos = state.auto.length - 1; autoPos >= 0; autoPos--) {
        yield { id: state.auto[autoPos], autoPos };
      }
    }, (choice) => {
      if (!choice) { audio.currentTime = 0; return; }
      state.autoPos = choice.autoPos;
      startAudio(choice.id, { source: "auto" });
    });
  }
  trackSelection += 1;
  audio.currentTime = 0;
}

function enqueue(id, asNext) {
  if (!songById(id)) return;
  if (!state.currentId) { play(id); return; }
  const qi = state.queue.indexOf(id);
  if (qi >= 0) state.queue.splice(qi, 1);
  // Don't let an explicitly queued song also play again via autoplay.
  const ai = state.auto.indexOf(id);
  if (ai > state.autoPos) state.auto.splice(ai, 1);
  if (asNext) state.queue.unshift(id);
  else state.queue.push(id);
  toast(asNext ? "Playing next" : "Added to queue");
  if (queuePanelOpen()) renderQueue();
}

// Queue every song in a list (playlist, album, search result set). With nothing
// playing, start the list and queue the rest behind it.
function enqueueList(ids, asNext = false) {
  const clean = [];
  for (const id of ids) {
    if (songById(id) && !clean.includes(id)) clean.push(id);
  }
  if (!clean.length) return;
  if (!state.currentId) {
    return playFirst(clean, (first) => {
      const remaining = clean.slice(clean.indexOf(first));
      playInContext(first, remaining);
      state.queue = remaining.slice(1);
      // Those songs are now explicit; keep them out of autoplay so they don't
      // play a second time when the queued run finishes.
      const queuedSet = new Set(state.queue);
      state.auto = state.auto.filter((id, i) => i <= state.autoPos || !queuedSet.has(id));
      if (queuePanelOpen()) renderQueue();
      toast(`Started ${remaining.length} songs`);
    });
  }
  const add = clean.filter((id) => !state.queue.includes(id));
  const addSet = new Set(add);
  state.auto = state.auto.filter((id, i) => i <= state.autoPos || !addSet.has(id));
  if (asNext) state.queue.unshift(...add);
  else state.queue.push(...add);
  toast(add.length
    ? `${asNext ? "Playing next" : "Queued"} ${add.length} song${add.length === 1 ? "" : "s"}`
    : "Already queued");
  if (queuePanelOpen()) renderQueue();
}

// Remove an item from the explicit queue (autoplay is unaffected).
function removeFromQueue(index) {
  if (index < 0 || index >= state.queue.length) return;
  state.queue.splice(index, 1);
  renderQueue();
}

function clearQueue() {
  const hadQueue = state.queue.length;
  state.queue = [];
  // "Clear queue" also stops the current autoplay run, but keeps the current
  // song playing. Use shuffle/play from a view to start a new autoplay run.
  state.auto = state.currentId && state.currentSource === "auto" ? [state.currentId] : [];
  state.autoPos = state.auto.length ? 0 : -1;
  state.context = state.auto.slice();
  renderQueue();
  $("#queue-list").focus({ preventScroll: true });
  toast(hadQueue ? "Queue cleared" : "Autoplay cleared");
}

function clearHistory() {
  state.history = [];
  savePlayHistory();
  renderQueue();
  $("#queue-list").focus({ preventScroll: true });
  toast("History cleared");
}

function queueRow(song, { current = false, removeIndex, autoIndex, onPlay } = {}) {
  const row = document.createElement("div");
  row.className = "queue-item" + (current ? " current" : "");
  row.dataset.songId = song.id;
  if (current) {
    row.id = "queue-current";
    row.setAttribute("aria-current", "true");
  }
  const art = artEl(song, "q-art");
  art.setAttribute("aria-hidden", "true");
  const playable = !current && (onPlay || removeIndex !== undefined || autoIndex !== undefined);
  const main = document.createElement(playable ? "button" : "div");
  main.className = "q-main";
  if (playable) {
    main.type = "button";
    main.setAttribute("aria-label", `Play ${song.title}${song.artist ? ` — ${song.artist}` : ""}`);
  }
  const t = document.createElement("strong"); t.textContent = song.title;
  const a = document.createElement("span"); a.className = "muted"; a.textContent = song.artist || "";
  const text = document.createElement("span");
  text.className = "q-copy";
  if (current) {
    const label = document.createElement("span");
    label.className = "q-current-label";
    label.textContent = "Now playing";
    text.appendChild(label);
  }
  text.append(t, a);
  main.append(art, text);
  row.appendChild(main);
  if (removeIndex !== undefined) {
    const rm = document.createElement("button");
    rm.className = "mini-btn";
    rm.textContent = "✕";
    rm.title = `Remove ${song.title} from queue`;
    rm.setAttribute("aria-label", rm.title);
    rm.onclick = () => removeFromQueue(removeIndex);
    row.appendChild(rm);
  }
  let play = onPlay;
  if (!play && removeIndex !== undefined) {
    play = () => selectSong(song.id, () => {
      if (state.queue[removeIndex] !== song.id) return;
      state.queue.splice(removeIndex, 1);
      startAudio(song.id, { source: "explicit" });
    });
  } else if (!play && autoIndex !== undefined) {
    play = () => selectSong(song.id, () => {
      if (state.auto[autoIndex] !== song.id) return;
      state.autoPos = autoIndex;
      startAudio(song.id, { source: "auto" });
    });
  }
  if (play) {
    bindPlayGesture(main, play);
    if (DOUBLE_CLICK_TO_PLAY) main.onclick = (event) => { if (event.detail === 0) play(); };
  }
  return row;
}

function queueGroup(text) {
  const heading = document.createElement("h4");
  heading.className = "queue-group";
  heading.textContent = text;
  return heading;
}

let queueNowScrollTop = 0;

function queueScrollOffset() {
  return $("#queue-current") ? $("#queue-list").scrollTop - queueNowScrollTop : 0;
}

function positionQueueTimeline(offset = 0) {
  const list = $("#queue-list");
  const current = $("#queue-current");
  if (!current || !list.clientHeight) return;
  const top = list.getBoundingClientRect().top;
  const halfRow = current.offsetHeight / 2;
  // Center the row 30% down the screen, clamped to the visible timeline.
  const target = Math.max(halfRow, Math.min(list.clientHeight - halfRow, window.innerHeight * 0.3 - top));
  // Short histories/queues need some space above/below the row to reach the
  // anchor. Long lists already provide that space, so they get no extra gap.
  $("#queue-past").style.minHeight = `${target - halfRow}px`;
  $("#queue-future").style.minHeight = `${Math.max(0, list.clientHeight - target - halfRow)}px`;
  queueNowScrollTop = current.getBoundingClientRect().top - top + list.scrollTop + halfRow - target;
  list.scrollTop = queueNowScrollTop + offset;
}

function renderQueue({ recenter = false } = {}) {
  const list = $("#queue-list");
  const offset = recenter ? 0 : queueScrollOffset();
  const hadRowFocus = list.contains(document.activeElement);
  const current = state.currentId ? songById(state.currentId) : null;
  const past = document.createElement("div");
  past.id = "queue-past";
  past.className = "queue-rows";
  const future = document.createElement("div");
  future.id = "queue-future";
  future.className = "queue-rows";

  // Only the latest play moves into Now Playing. Older repeats stay in the
  // timeline. Keep the existing newest-first autoplay context when replaying.
  const history = state.history.slice(state.history[0]?.id === current?.id ? 1 : 0)
    .filter((entry) => songById(entry.id));
  const historyContext = [...new Set(state.history.map((entry) => entry.id).filter(songById))];
  if (history.length) past.appendChild(queueGroup("History"));
  for (const { id } of history.reverse()) {
    const song = songById(id);
    const row = queueRow(song, { onPlay: () => play(id, historyContext) });
    const q = miniBtn("＋", "Add to queue", () => enqueue(id, false));
    q.setAttribute("aria-label", `Add ${song.title} to queue`);
    row.appendChild(q);
    past.appendChild(row);
  }

  state.queue.forEach((id, i) => {
    const song = songById(id);
    if (!song) return;
    if (!future.firstChild) future.appendChild(queueGroup("Queued"));
    future.appendChild(queueRow(song, { removeIndex: i }));
  });
  const label = state.shuffle === "smart" ? "Autoplay · smart shuffle"
    : state.shuffle === "on" ? "Autoplay · shuffle" : "Autoplay";
  let hasAutoplay = false;
  for (let i = state.autoPos + 1; i < state.auto.length; i++) {
    const song = songById(state.auto[i]);
    if (!song) continue;
    if (!hasAutoplay) future.appendChild(queueGroup(label));
    hasAutoplay = true;
    future.appendChild(queueRow(song, { autoIndex: i }));
  }

  list.replaceChildren(past);
  if (current) list.appendChild(queueRow(current, { current: true }));
  list.appendChild(future);
  if (!past.firstChild && !current && !future.firstChild) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "Play something, or use “Play next” / “Add to queue” on a song.";
    list.appendChild(empty);
  }

  $("#queue-jump").disabled = !current;
  $("#history-clear").disabled = !state.history.length;
  $("#queue-clear").disabled = !state.queue.length && state.autoPos + 1 >= state.auto.length;
  if (hadRowFocus) list.focus({ preventScroll: true });
  positionQueueTimeline(offset);
}

const queuePanel = $("#queue-panel");
const queueToggle = $("#queue-toggle");
let queueMode = "closed"; // closed | preview | pinned

function queuePanelOpen() {
  return queueMode !== "closed";
}
function setQueuePanel(mode, { focus = false } = {}) {
  const wasOpen = queuePanelOpen();
  const hadFocus = queuePanel.contains(document.activeElement);
  queueMode = mode;
  const open = queuePanelOpen();
  if (open) setPlaylistsOpen(false);
  queuePanel.hidden = !open;
  queuePanel.parentElement.classList.toggle("queue-open", open);
  queuePanel.parentElement.classList.toggle("queue-preview", mode === "preview");
  queueToggle.setAttribute("aria-expanded", String(open));
  if (open && !wasOpen) renderQueue({ recenter: true });
  if (open && focus) $("#queue-list").focus({ preventScroll: true });
  if (!open && hadFocus) queueToggle.focus({ preventScroll: true });
}

function pinQueuePreview() {
  if (queueMode === "preview") setQueuePanel("pinned");
}

let pointerAtQueueEdge = false;
const QUEUE_EDGE_PX = 12;
document.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  // Leave the persistent player controls alone; the edge above them opens the queue.
  const atEdge = event.clientX >= document.documentElement.clientWidth - QUEUE_EDGE_PX
    && !event.target.closest("#player");
  const enteredEdge = atEdge && !pointerAtQueueEdge;
  pointerAtQueueEdge = atEdge;
  if (queueMode === "preview" && !queuePanel.contains(event.target)) {
    setQueuePanel("closed");
  } else if (queueMode === "closed" && enteredEdge && !event.buttons &&
    !$("#playlists-panel:not([hidden]), dialog[open], #modal-root:not([hidden]), #sheet-root:not([hidden]), #context-menu:not([hidden])")) {
    setQueuePanel("preview");
  }
});
function dismissQueuePreview() {
  pointerAtQueueEdge = false;
  if (queueMode === "preview") setQueuePanel("closed");
}
document.documentElement.addEventListener("pointerleave", (event) => {
  if (event.pointerType === "mouse") dismissQueuePreview();
});
window.addEventListener("blur", dismissQueuePreview);
// Scrolling is part of previewing; pin on a click or keyboard focus instead.
for (const event of ["click", "contextmenu", "focusin"]) {
  queuePanel.addEventListener(event, pinQueuePreview, { capture: true });
}

/* --------------------------- playlist ops --------------------------- */
async function openPlaylist(slug) {
  closeLibraryPopup();
  setPlaylistsOpen(false);
  try {
    const scoreRevision = listenScoreWriteRevision;
    state.playlist = await api("/api/playlists/" + encodeURIComponent(slug));
    // Playlist responses are only a subset. Use them for songs we haven't seen
    // yet, without overwriting the whole-library snapshot with a partial one.
    if (scoreRevision === listenScoreWriteRevision) {
      const newScores = state.playlist.songs.filter((s) => !s.missing && !state.listenScores.has(s.id));
      if (newScores.length) {
        replaceListenScores([...state.listenScores, ...newScores.map((s) => [s.id, s.listen_score])]);
      }
    }
    state.viewType = "playlist";
    state.viewValue = slug;
    state.query = "";
    $("#search").value = "";
    state.sort = "default";
    $("#main").scrollTop = 0;
    apply();
  } catch (e) { toast(e.message, true); }
}

function newPlaylist() {
  openModal({
    title: "New playlist",
    fields: [
      { name: "name", label: "Name", required: true, placeholder: "Late night K-pop" },
      { name: "description", label: "Description", type: "textarea" },
    ],
    submit: "Create",
    onSubmit: async (v) => {
      const r = await api("/api/playlists", { method: "POST", body: v });
      await reloadPlaylists();
      toast(`Created “${v.name}”`);
      await openPlaylist(r.slug);
    },
  });
}

function editPlaylist(pl) {
  openModal({
    title: "Edit playlist",
    fields: [
      { name: "name", label: "Name", value: pl.name, required: true },
      { name: "description", label: "Description", type: "textarea", value: pl.description || "" },
    ],
    submit: "Save",
    onSubmit: async (v) => {
      const r = await api("/api/playlists/" + encodeURIComponent(pl.slug), { method: "PATCH", body: v });
      await reloadPlaylists();
      if (state.viewType === "playlist") await openPlaylist(r.slug);
      toast("Playlist updated");
    },
  });
}

async function deletePlaylist(pl) {
  if (!(await confirmModal("Delete playlist", `Delete “${pl.name}”?`, "Delete"))) return;
  try {
    await api("/api/playlists/" + encodeURIComponent(pl.slug), { method: "DELETE" });
    if (state.viewType === "playlist") setView("all");
    await reloadPlaylists();
    toast(`Deleted “${pl.name}”`);
  } catch (e) { toast(e.message, true); }
}

async function addToPlaylist(song) {
  if (!state.playlists.length) {
    toast("No playlists yet — create one first", true);
    newPlaylist();
    return;
  }
  openModal({
    title: `Add “${song.title}” to…`,
    fields: [{
      name: "slug", label: "Playlist", type: "select",
      options: state.playlists.map((p) => ({ value: p.slug, label: `${p.name} (${p.count})` })),
    }],
    submit: "Add",
    onSubmit: async (v) => {
      const pl = await api("/api/playlists/" + encodeURIComponent(v.slug));
      const ids = pl.songs.map((s) => s.id);
      if (ids.includes(song.id)) { toast("Already in that playlist"); return; }
      ids.push(song.id);
      await api("/api/playlists/" + encodeURIComponent(v.slug), { method: "PATCH", body: { songs: ids } });
      await reloadPlaylists();
      if (state.viewType === "playlist" && state.viewValue === v.slug) await openPlaylist(v.slug);
      toast(`Added to “${pl.name}”`);
    },
  });
}

// Searchable picker so adding songs to a playlist doesn't require scrolling the
// whole library. Click rows to select, then add them in one PATCH.
function openAddSongsPicker(pl) {
  if (!pl) return;
  const root = $("#modal-root");
  root.hidden = false;
  root.innerHTML = "";
  const box = document.createElement("div");
  box.className = "modal picker-modal";
  const h = document.createElement("h3");
  h.textContent = `Add songs to “${pl.name}”`;
  const search = document.createElement("input");
  search.type = "search";
  search.className = "picker-search";
  search.placeholder = "Search your library by title, artist or album…";
  search.autocomplete = "off";
  search.spellcheck = false;
  const list = document.createElement("div");
  list.className = "picker-list";
  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = "Cancel";
  const ok = document.createElement("button");
  ok.type = "button";
  ok.className = "btn btn-primary";
  ok.textContent = "Add selected";
  ok.disabled = true;
  actions.append(cancel, ok);
  box.append(h, search, list, actions);
  root.appendChild(box);

  const existing = new Set(pl.songs.map((s) => s.id));
  const selected = new Map(); // id -> true, keeps selection order

  const render = () => {
    const q = normText(search.value.trim());
    const matches = state.master
      .filter((s) => !existing.has(s.id))
      .filter((s) => !q || normText(`${s.title} ${s.artist} ${s.album || ""}`).includes(q))
      .slice(0, 100);
    list.replaceChildren();
    if (!matches.length) {
      const p = document.createElement("p");
      p.className = "hint picker-empty";
      p.textContent = q ? "No matching songs." : "Every library song is already in this playlist.";
      list.appendChild(p);
    }
    for (const s of matches) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "picker-row" + (selected.has(s.id) ? " on" : "");
      row.dataset.songId = s.id;
      row.appendChild(artEl(s, "picker-art"));
      const info = document.createElement("span");
      info.className = "picker-info";
      const t = document.createElement("strong"); t.textContent = s.title;
      const a = document.createElement("span"); a.className = "muted";
      a.textContent = s.artist + (s.album ? " · " + s.album : "");
      info.append(t, a);
      const mark = document.createElement("span");
      mark.className = "picker-check";
      mark.textContent = selected.has(s.id) ? "✓" : "＋";
      row.append(info, mark);
      row.onclick = () => {
        if (selected.has(s.id)) selected.delete(s.id);
        else selected.set(s.id, true);
        row.classList.toggle("on", selected.has(s.id));
        mark.textContent = selected.has(s.id) ? "✓" : "＋";
        ok.disabled = selected.size === 0;
        ok.textContent = selected.size ? `Add ${selected.size}` : "Add selected";
      };
      list.appendChild(row);
    }
  };

  const onKey = (e) => { if (e.key === "Escape") close(); };
  function close() {
    document.removeEventListener("keydown", onKey);
    root.hidden = true;
    root.innerHTML = "";
  }
  cancel.onclick = close;
  root.onclick = (e) => { if (e.target === root) close(); };
  document.addEventListener("keydown", onKey);
  search.addEventListener("input", render);
  ok.onclick = async () => {
    if (!selected.size) return;
    ok.disabled = true;
    ok.textContent = "Adding…";
    try {
      const ids = pl.songs.map((s) => s.id).concat([...selected.keys()]);
      await api("/api/playlists/" + encodeURIComponent(pl.slug), { method: "PATCH", body: { songs: ids } });
      const n = selected.size;
      close();
      await openPlaylist(pl.slug);
      await reloadPlaylists();
      toast(`Added ${n} song${n === 1 ? "" : "s"} to “${pl.name}”`);
    } catch (e) {
      ok.disabled = false;
      ok.textContent = "Add selected";
      toast(e.message, true);
    }
  };
  render();
  search.focus();
}

async function patchCurrentPlaylist(ids) {
  const pl = state.playlist;
  await api("/api/playlists/" + encodeURIComponent(pl.slug), { method: "PATCH", body: { songs: ids } });
  await openPlaylist(pl.slug);
  await reloadPlaylists();
}

async function moveInPlaylist(id, delta) {
  const ids = state.playlist.songs.map((s) => s.id);
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  try { await patchCurrentPlaylist(ids); } catch (e) { toast(e.message, true); }
}

async function removeFromPlaylist(id) {
  const ids = state.playlist.songs.map((s) => s.id).filter((x) => x !== id);
  try { await patchCurrentPlaylist(ids); toast("Removed"); } catch (e) { toast(e.message, true); }
}

/* ----------------------------- master ops --------------------------- */
function editSong(song) {
  openModal({
    title: "Edit song",
    fields: [
      { name: "title", label: "Title", value: song.title, required: true },
      { name: "artist", label: "Artist", value: song.artist },
      { name: "genre", label: "Genre", value: song.genre },
      { name: "youtube_url", label: "YouTube URL", value: song.youtube_url || "" },
    ],
    submit: "Save",
    onSubmit: async (v) => {
      await api("/api/songs/" + encodeURIComponent(song.id), { method: "PATCH", body: v });
      await reloadLibrary();
      await reloadPlaylists();
      if (state.viewType === "playlist") await openPlaylist(state.viewValue);
      toast("Song updated");
    },
  });
}

async function deleteSong(song) {
  if (!(await confirmModal("Delete song", `Remove “${song.title}” from the master list and all playlists?`, "Delete"))) return;
  try {
    await api("/api/songs/" + encodeURIComponent(song.id), { method: "DELETE" });
    await reloadLibrary();
    await reloadPlaylists();
    if (state.viewType === "playlist") await openPlaylist(state.viewValue);
    toast("Song removed");
  } catch (e) { toast(e.message, true); }
}

/* ------------------------------- admin ------------------------------ */
function fmtClock(s) {
  s = Math.max(0, Math.ceil(s));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`;
}

async function loadQuota() {
  try { state.quota = await api("/api/admin/quota"); renderQuota(); } catch (_) { /* ignore */ }
}

function renderQuota() {
  const q = state.quota;
  if (!q) return;
  const pct = q.limit ? (q.used / q.limit) * 100 : 0;
  const fill = $("#quota-fill");
  fill.style.width = pct + "%";
  fill.classList.toggle("low", q.remaining > 0 && q.remaining <= 5);
  fill.classList.toggle("out", q.remaining <= 0);
  const reset = q.remaining <= 0 ? ` · resets in ${fmtClock(q.reset_in)}` : "";
  $("#quota-text").textContent =
    `Downloads: ${q.used} / ${q.limit} used in the last ${Math.round(q.window / 60)} min${reset}`;
  document.querySelectorAll(".result .btn.add").forEach((b) => { b.disabled = q.remaining <= 0; });
}

/* --------------------------- admin verification ---------------------- */
function renderAdminAuth() {
  const status = $("#admin-auth-status");
  const key = $("#admin-key");
  const verify = $("#admin-verify");
  const logout = $("#admin-logout");
  if (!status) return;
  if (state.adminVerified) {
    status.textContent = "Verified — new posts from this browser are trusted by Moosic Bot.";
    status.classList.add("ok");
    key.hidden = true;
    verify.hidden = true;
    logout.hidden = false;
  } else {
    status.textContent = state.adminConfigured
      ? "Not verified. Paste the admin key to trust your posts."
      : "Admin verification is not configured on this server.";
    status.classList.remove("ok");
    key.hidden = false;
    verify.hidden = false;
    logout.hidden = true;
  }
}

async function loadAdminAuth() {
  try {
    const r = await api("/api/admin/session");
    state.adminVerified = !!r.verified;
    state.adminConfigured = r.configured !== false;
  } catch (_) {
    state.adminVerified = false;
  }
  renderAdminAuth();
}

async function verifyAdmin() {
  const input = $("#admin-key");
  const value = input.value.trim();
  if (!value) { input.focus(); return; }
  const btn = $("#admin-verify");
  btn.disabled = true;
  btn.textContent = "Verifying…";
  try {
    await api("/api/admin/verify", { method: "POST", body: { key: value } });
    input.value = "";
    state.adminVerified = true;
    renderAdminAuth();
    await reloadSuggestions();
    toast("Verified as admin");
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Verify";
  }
}

async function logoutAdmin() {
  try {
    await api("/api/admin/logout", { method: "POST" });
  } catch (_) { /* clearing the cookie locally is still useful */ }
  state.adminVerified = false;
  renderAdminAuth();
  await reloadSuggestions();
  toast("Signed out of admin");
}

/* --------------------- search (library + YouTube) -------------------- */
function normText(s) {
  return (s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}
function songKey(s) {
  return normText(s.artist).split(" feat")[0].trim() + "|" + normText(s.title);
}

// Search's in_library flag is boolean. Resolve to a real library ID before
// showing a score, by video ID first, then by normalized artist and title.
function searchSongKey(song) {
  const normalize = (s) => (s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const artist = normalize(song.artist);
  return `${artist.split(" feat ")[0] || artist}|${normalize(song.title)}`;
}
// True when `a` and `b` are at most one insertion/deletion/substitution apart.
function withinOneEdit(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (la > lb) i++;
    else if (lb > la) j++;
    else { i++; j++; }
  }
  return edits + (i < la || j < lb ? 1 : 0) <= 1;
}
function fuzzyScore(q, song) {
  const nq = normText(q).trim();
  if (!nq) return 0;
  const title = normText(song.title);
  const artist = normText(song.artist);
  const album = normText(song.album);
  const hay = `${title} ${artist} ${album}`;
  const words = hay.split(/[^a-z0-9]+/).filter(Boolean);
  let score = 0;
  if (title === nq) score += 100;
  if (title.startsWith(nq)) score += 60;
  if (title.includes(nq)) score += 40;
  if (artist.includes(nq)) score += 25;
  if (album && album.includes(nq)) score += 15;
  for (const tok of nq.split(/\s+/).filter(Boolean)) {
    if (hay.includes(tok)) { score += 6; continue; }
    // Typo tolerance: "tayor" still finds Taylor, but one- and two-letter
    // fragments are too loose to fuzzy-match.
    if (tok.length >= 3 && words.some((w) => withinOneEdit(tok, w))) {
      score += 3;
      continue;
    }
    return 0; // every word has to match something, otherwise results get noisy
  }
  return score;
}
function localMatches(q, limit = 8) {
  if (!q.trim()) return [];
  const seen = new Set();
  return state.master
    .map((s) => ({ s, score: fuzzyScore(q, s) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .filter((r) => { const k = songKey(r.s); if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, limit)
    .map((r) => r.s);
}

function resultRow({ song, yt, onPlay, action }) {
  const row = document.createElement("div");
  row.className = "result";
  if (song && song.id) row.dataset.songId = song.id;
  const thumb = document.createElement("span");
  thumb.className = "thumb";
  if (yt && yt.thumbnail) {
    const img = document.createElement("img");
    img.src = yt.thumbnail; img.alt = ""; img.loading = "lazy";
    img.referrerPolicy = "no-referrer"; img.onerror = () => img.remove();
    thumb.appendChild(img);
  } else if (song) {
    thumb.classList.add("thumb-art-wrap");
    thumb.appendChild(artEl(song, "thumb-art"));
  }
  const main = document.createElement("div");
  main.className = "r-main";
  const t = document.createElement("span");
  t.className = "r-title";
  t.textContent = (yt || song).title;
  const sub = document.createElement("span");
  sub.className = "r-sub";
  const bits = [];
  const art = (yt || song).artist;
  if (art) bits.push(art);
  const alb = yt ? yt.album : (song && song.album);
  if (alb) bits.push(alb);
  const dur = yt ? yt.duration : (song && song.duration);
  if (dur) bits.push(fmtTime(dur));
  if (yt && yt.kind) bits.push(yt.kind);
  if (!yt && song && song.video_id) bits.push("yt:" + song.video_id);
  sub.textContent = bits.join(" · ");
  main.append(t, sub);
  row.append(thumb, main);
  if (song) appendListenScoreEditor(row, song, { showLabel: true });
  if (action) row.appendChild(action);
  if (onPlay) {
    row.style.cursor = "pointer";
    bindPlayGesture(row, (e) => { if (!e.target.closest("button, a, input")) onPlay(); });
  }
  return row;
}

function renderSearchDropdown() {
  const q = $("#search").value.trim();
  const drop = $("#search-drop");
  if (!q) { drop.hidden = true; drop.replaceChildren(); return; }
  const local = localMatches(q, 6);
  drop.replaceChildren();
  const head = document.createElement("div");
  head.className = "drop-head";
  head.textContent = local.length ? "In your library" : "No library matches";
  drop.appendChild(head);
  for (const s of local) {
    const item = document.createElement("button");
    item.className = "drop-item";
    item.appendChild(artEl(s, "drop-art"));
    const info = document.createElement("span");
    info.className = "drop-info";
    const t = document.createElement("strong"); t.textContent = s.title;
    const a = document.createElement("span"); a.className = "muted";
    a.textContent = s.artist + (s.album ? " · " + s.album : "");
    info.append(t, a);
    item.appendChild(info);
    const score = listenScoreOf(s.id);
    if (score !== undefined) {
      const scoreText = document.createElement("span");
      scoreText.className = "drop-listen-score";
      scoreText.textContent = fmtListenScore(score);
      scoreText.setAttribute("aria-label", `Listen Score: ${scoreText.textContent}`);
      item.appendChild(scoreText);
    }
    item.onclick = () => { closeSearchDropdown(); play(s.id); };
    drop.appendChild(item);
  }
  const ytBtn = document.createElement("button");
  ytBtn.className = "drop-item drop-yt";
  ytBtn.textContent = `Search YouTube Music for “${q}” →`;
  ytBtn.onclick = () => { closeSearchDropdown(); openSearch(q); };
  drop.appendChild(ytBtn);
  drop.hidden = false;
}
function closeSearchDropdown() {
  const d = $("#search-drop");
  d.hidden = true;
  d.replaceChildren();
}

async function openSearch(q) {
  q = (q || "").trim();
  if (!q) return;
  setPlaylistsOpen(false);
  closeSearchDropdown();
  state.searchQuery = q;
  state.searchYt = [];
  state.searchLoading = true;
  $("#search").value = q;
  setView("search");
  try {
    const [sd, ad] = await Promise.allSettled([
      api("/api/search?q=" + encodeURIComponent(q) + "&limit=12"),
      api("/api/album-search?q=" + encodeURIComponent(q) + "&limit=6"),
    ]);
    state.searchYt = sd.status === "fulfilled" ? (sd.value.results || []) : [];
    state.searchAlbums = ad.status === "fulfilled" ? (ad.value.albums || []) : [];
  } catch (e) {
    toast(e.message, true);
    state.searchYt = [];
    state.searchAlbums = [];
  }
  state.searchLoading = false;
  apply();
}

function renderSearchPage() {
  const q = state.searchQuery || "";
  $("#search-title").textContent = `Results for “${q}”`;
  const local = localMatches(q, 40);
  $("#search-sub").textContent = state.searchLoading
    ? "Searching YouTube Music…"
    : `${local.length} in your library · ${(state.searchYt || []).length} on YouTube Music`;

  const lbox = $("#search-local");
  lbox.replaceChildren();
  $("#local-count").textContent = local.length ? `(${local.length})` : "";
  if (!local.length) {
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = "No library matches."; lbox.appendChild(p);
  }
  for (const s of local) {
    const actions = document.createElement("span");
    actions.className = "row-actions";
    if (s.youtube_url) {
      const ytLink = document.createElement("a");
      ytLink.className = "icon-btn";
      ytLink.href = s.youtube_url;
      ytLink.target = "_blank";
      ytLink.rel = "noopener";
      ytLink.title = `Current match: ${s.video_id || ""}`;
      ytLink.textContent = "↗";
      ytLink.onclick = (e) => e.stopPropagation();
      actions.appendChild(ytLink);
    }
    const fix = document.createElement("button");
    fix.className = "btn";
    fix.textContent = "Fix match";
    fix.onclick = (e) => { e.stopPropagation(); replaceMatch(s); };
    actions.appendChild(fix);
    const addBtn = document.createElement("button");
    addBtn.className = "btn";
    addBtn.textContent = "＋ Playlist";
    addBtn.onclick = (e) => { e.stopPropagation(); addToPlaylist(s); };
    actions.appendChild(addBtn);
    lbox.appendChild(resultRow({ song: s, onPlay: () => play(s.id), action: actions }));
  }

  const ybox = $("#search-yt");
  ybox.replaceChildren();
  const yt = state.searchYt || [];
  $("#yt-count").textContent = yt.length ? `(${yt.length})` : "";
  if (state.searchLoading) {
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = "Searching…"; ybox.appendChild(p);
  } else if (!yt.length) {
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = "No results."; ybox.appendChild(p);
  }
  const libraryByVideo = new Map();
  const libraryByKey = new Map();
  for (const song of state.index.values()) {
    if (song.video_id) libraryByVideo.set(song.video_id, song);
    libraryByKey.set(searchSongKey(song), song);
  }
  for (const e of yt) {
    const song = libraryByVideo.get(e.video_id) || libraryByKey.get(e.key) || libraryByKey.get(searchSongKey(e));
    let action;
    if (song || e.in_library) {
      action = document.createElement("span");
      action.className = "badge best";
      action.textContent = "In library";
    } else {
      action = document.createElement("button");
      action.className = "btn btn-primary add";
      action.textContent = "Add & download";
      if (state.quota && state.quota.remaining <= 0) action.disabled = true;
      action.onclick = () => addFromYt(e, action);
    }
    ybox.appendChild(resultRow({ song, yt: e, action }));
  }

  const abox = $("#search-albums");
  abox.replaceChildren();
  const albs = state.searchAlbums || [];
  $("#albums-block").hidden = !albs.length;
  $("#album-count").textContent = albs.length ? `(${albs.length})` : "";
  for (const a of albs) {
    let action;
    if (a.in_library) {
      action = document.createElement("span");
      action.className = "badge best";
      action.textContent = "In library";
    } else {
      action = document.createElement("button");
      action.className = "btn";
      action.textContent = "Add album";
      if (state.quota && state.quota.remaining <= 0) action.disabled = true;
      action.onclick = () => addAlbum(a, action);
    }
    abox.appendChild(resultRow({
      yt: { title: a.title, artist: a.artist, album: a.year, thumbnail: a.thumbnail, kind: "album" },
      action,
    }));
  }
}

async function replaceMatch(song) {
  if (!song || !song.id) return;
  if (!window.confirm(`Mark the current YouTube match for “${song.title}” as wrong and download the next-best match?`)) return;
  const wasCurrent = state.currentId === song.id;
  const wasOffline = state.offline.has(song.id);
  const resumeAt = wasCurrent ? audio.currentTime : 0;
  const wasPlaying = wasCurrent && !audio.paused;
  toast("Looking for a better match…");
  try {
    const r = await api("/api/songs/" + encodeURIComponent(song.id) + "/replace-match", { method: "POST" });
    state.quota = r.quota;
    renderQuota();
    await reloadLibrary();
    const s2 = songById(song.id);
    // A replacement swaps the file under the same song id, so cached audio and
    // cover bytes for that id are stale. Drop them before re-rendering/playing.
    await dropCachedUrls([
      streamUrl(song),
      new URL(coverUrl(song), location.origin).href,
    ]);
    apply();
    if (s2) {
      if (wasOffline) {
        setOffline(song.id, false);
        cacheTrack(s2).then((ok) => { if (ok) { setOffline(s2.id, true); apply(); } });
      }
      if (wasCurrent) {
        // The <audio> element keeps the old stream (and its duration) unless
        // we reload it after the server swapped the file.
        if (resumeAt > 0) {
          audio.addEventListener("loadedmetadata", () => {
            try { audio.currentTime = Math.min(resumeAt, audio.duration || resumeAt); } catch (_) {}
          }, { once: true });
        }
        startAudio(s2.id, { source: state.currentSource, record: false, autoplay: wasPlaying });
        syncNow(s2);
        updateMediaSession(s2);
      }
    }
    toast(`Replaced → ${r.match.title} (${r.download.downloaded ? "downloaded" : "download failed"})`);
  } catch (e) {
    toast(e.message, true);
    loadQuota();
  }
}

async function addFromYt(e, btn) {
  if (btn) { btn.classList.add("busy"); btn.textContent = "Downloading…"; }
  try {
    const r = await api("/api/admin/add", {
      method: "POST",
      body: {
        title: e.title, artist: e.artist, genre: "Unsorted",
        youtube_url: e.url, youtube_kind: e.kind, youtube_title: e.title,
        album: e.album || "",
      },
    });
    toast(`Added “${r.song.title}” — ${r.download.downloaded ? "downloaded" : "download failed"}`);
    state.quota = r.quota;
    renderQuota();
    e.in_library = true;
    await reloadLibrary();
    apply();
  } catch (err) {
    toast(err.message, true);
    if (btn) { btn.classList.remove("busy"); btn.textContent = "Add & download"; }
    loadQuota();
  }
}

async function doRefresh() {
  const btn = $("#refresh-assets");
  const log = $("#admin-log");
  btn.classList.add("busy");
  btn.textContent = "Refreshing…";
  log.hidden = false;
  log.textContent = "Working…";
  try {
    const r = await api("/api/admin/refresh", { method: "POST" });
    const s = r.summary;
    toast(`Refresh: ${s.downloaded} downloaded · ${s.moved} renamed · ${s.trashed} trashed`);
    log.textContent = (r.log || "").trim() || "done";
    state.quota = r.quota;
    renderQuota();
    await reloadLibrary();
  } catch (err) {
    toast(err.message, true);
    log.textContent = err.message;
  } finally {
    btn.classList.remove("busy");
    btn.textContent = "Refresh assets now";
  }
}

/* ----------------------- library and playlists ---------------------- */
async function addAlbum(a, btn) {
  if (btn) { btn.classList.add("busy"); btn.textContent = "Adding…"; }
  try {
    const r = await api("/api/admin/add-album", { method: "POST", body: { browse_id: a.browse_id } });
    state.quota = r.quota; renderQuota();
    toast(`Added album “${r.album.title}” — ${r.added} tracks (${r.download.downloaded} downloaded)`);
    a.in_library = true;
    await reloadLibrary();
    apply();
  } catch (err) {
    toast(err.message, true);
    if (btn) { btn.classList.remove("busy"); btn.textContent = "Add album"; }
    loadQuota();
  }
}
async function reloadLibrary() {
  let scoreRevision, data;
  // A read started before a successful override may still contain old ranks.
  do {
    scoreRevision = listenScoreWriteRevision;
    data = await api("/api/library");
  } while (scoreRevision !== listenScoreWriteRevision);
  state.master = data.songs;
  state.index = new Map(data.songs.map((s) => [s.id, s]));
  state.genres = data.genres || {};
  genreGroups = buildGenreGroups();
  replaceListenScores(data.songs.map((s) => [s.id, s.listen_score]));
  syncGenreSelection();
  indexTags();
  if (!$("#filter-panel").hidden) { renderFilters(); positionLibraryPopup(); }
  apply();
  if (queuePanelOpen()) renderQueue();
}

async function reloadPlaylists() {
  const data = await api("/api/playlists");
  state.playlists = data.playlists || [];
  renderPlaylists();
}

/* ------------------------------ controls ---------------------------- */
function togglePlay() {
  if (!state.currentId) return playFirst(shownTrackIds());
  if (audio.paused) startPlayback(); else pausePlayback();
}
function syncShuffleUI() {
  document.querySelectorAll(".js-shuffle").forEach((el) => {
    el.classList.toggle("is-on", state.shuffle !== "off");
    el.classList.toggle("smart", state.shuffle === "smart");
    el.textContent = state.shuffle === "smart" ? "✨" : "⤨";
    el.title = state.shuffle === "smart" ? "Smart shuffle (Listen Score weighted)"
      : state.shuffle === "on" ? "Shuffle" : "Shuffle off";
  });
}
function toggleShuffle() {
  state.shuffle = state.shuffle === "off" ? "on"
    : state.shuffle === "on" ? "smart" : "off";
  syncShuffleUI();
  if (state.auto.length) rebuildAuto();
  if (queuePanelOpen()) renderQueue();
  toast(state.shuffle === "smart" ? "Smart shuffle on — favouring higher Listen Scores"
    : state.shuffle === "on" ? "Shuffle on" : "Shuffle off");
}

function syncRepeatUI() {
  document.querySelectorAll(".js-repeat").forEach((el) => {
    el.classList.toggle("is-on", state.repeat !== "off");
    // Off, repeat-all and repeat-one each look different so a single click
    // always produces visible feedback.
    el.textContent = state.repeat === "one" ? "🔂" : state.repeat === "all" ? "🔁" : "↻";
    el.title = "Repeat: " + state.repeat;
    el.setAttribute("aria-label", "Repeat: " + state.repeat);
  });
  audio.loop = state.repeat === "one" && !state.stopAfter;
}
function toggleRepeat() {
  state.repeat = state.repeat === "off" ? "all" : state.repeat === "all" ? "one" : "off";
  syncRepeatUI();
  toast("Repeat: " + state.repeat);
}

function syncStopAfterUI() {
  const help = state.stopAfter ? "Stop after this song is on. Double-click or hold to cancel."
    : "Double-click or hold to stop after this song.";
  $("#stop-help").textContent = help;
  document.querySelectorAll(".js-stop").forEach((el) => {
    el.classList.toggle("is-on", state.stopAfter);
    el.title = `Stop. ${help}`;
  });
}
function setStopAfter(on) {
  state.stopAfter = !!on;
  syncStopAfterUI();
  audio.loop = state.repeat === "one" && !state.stopAfter;
}
function clearStopAfter() { if (state.stopAfter) setStopAfter(false); }
function toggleStopAfter() {
  if (!state.stopAfter && !state.currentId) {
    toast("Play something first", true);
    return;
  }
  setStopAfter(!state.stopAfter);
  toast(state.stopAfter ? "Stopping after this song" : "Stop after this song cancelled");
}

function bindStopGestures(button) {
  const doubleClickMs = 400;
  const holdMs = 500;
  let singleTimer = 0, holdTimer = 0, press = null;
  let secondClick = false, ignoreClick = false;
  function clearSingle() {
    clearTimeout(singleTimer);
    singleTimer = 0;
  }
  function release() {
    clearTimeout(holdTimer);
    press = null;
  }
  function cancel() {
    clearSingle();
    secondClick = false;
    if (press) ignoreClick = true;
    release();
  }
  button.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    ignoreClick = false;
    // Reserve the second click on press so the first cannot fire as it releases.
    secondClick = !!singleTimer;
    clearSingle();
    press = { id: e.pointerId, x: e.clientX, y: e.clientY };
    holdTimer = setTimeout(() => {
      ignoreClick = true; // browsers can still emit a click on release
      secondClick = false;
      toggleStopAfter();
    }, holdMs);
  });
  button.addEventListener("pointerup", (e) => { if (e.pointerId === press?.id) release(); });
  for (const event of ["pointerleave", "pointercancel"]) {
    button.addEventListener(event, (e) => { if (e.pointerId === press?.id) cancel(); });
  }
  button.addEventListener("pointermove", (e) => {
    if (e.pointerId === press?.id && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancel();
  });
  button.addEventListener("click", (e) => {
    if (e.detail === 0 && !e.pointerType) { stopPlayback(); return; } // keyboard/AT
    if (ignoreClick) return;
    if (secondClick || singleTimer) {
      clearSingle();
      secondClick = false;
      toggleStopAfter();
    } else {
      // A pointer click stops without waiting for the song, once it isn't a double click.
      singleTimer = setTimeout(stopPlayback, doubleClickMs);
    }
  });
  return cancel;
}

document.querySelectorAll(".js-play").forEach((el) => { el.onclick = togglePlay; });
document.querySelectorAll(".js-next").forEach((el) => { el.onclick = nextTrack; });
document.querySelectorAll(".js-prev").forEach((el) => { el.onclick = prevTrack; });
document.querySelectorAll(".js-shuffle").forEach((el) => { el.onclick = toggleShuffle; });
document.querySelectorAll(".js-repeat").forEach((el) => { el.onclick = toggleRepeat; });
const stopGestureCleanups = Array.from(document.querySelectorAll(".js-stop"), bindStopGestures);
function cancelStopGestures() { stopGestureCleanups.forEach((cancel) => cancel()); }
window.addEventListener("blur", cancelStopGestures);
syncShuffleUI();
syncRepeatUI();
syncStopAfterUI();

$("#new-playlist").onclick = () => {
  setPlaylistsOpen(false);
  newPlaylist();
};
$("#history-clear").onclick = clearHistory;
$("#queue-clear").onclick = clearQueue;
$("#queue-close").onclick = () => setQueuePanel("closed");
queueToggle.onclick = () => {
  if (queueMode === "pinned") setQueuePanel("closed");
  else setQueuePanel("pinned", { focus: true });
};
$("#queue-jump").onclick = () => {
  positionQueueTimeline();
  $("#queue-list").focus({ preventScroll: true });
};
new ResizeObserver(() => {
  if (queuePanelOpen()) positionQueueTimeline(queueScrollOffset());
}).observe($("#queue-list"));
$("#refresh-assets").onclick = doRefresh;
$("#export-library").onclick = () => exportScope("library");
$("#admin-verify").onclick = verifyAdmin;
$("#admin-logout").onclick = logoutAdmin;
$("#admin-key").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); verifyAdmin(); }
});

audio.addEventListener("play", () => {
  setPlayerVisible(true);
  playbackRequested = true;
  ensureAudioGraph();
  resumeAudioGraph();
  // Undo the mute applied by pausePlayback().
  if (audioGraphGain) audioGraphGain.gain.value = gainFactor(currentGainDb);
  syncPlayIcon();
});
audio.addEventListener("pause", syncPlayIcon);
audio.addEventListener("loadedmetadata", syncTimes);
audio.addEventListener("timeupdate", syncTimes);
audio.addEventListener("ended", () => {
  if (state.stopAfter) {
    finishPlayback();
    toast("Stopped after this song");
    return;
  }
  if (state.repeat !== "one") nextTrack();
});
audio.addEventListener("error", () => {
  if (originalPlaybackUrl) {
    // An old offline save, unavailable encoder, or changed gain shouldn't
    // strand the queue. Retry the original once, never through Web Audio.
    const original = originalPlaybackUrl;
    const resumeAt = audio.currentTime;
    originalPlaybackUrl = "";
    audio.src = original;
    if (resumeAt > 0) {
      try { audio.currentTime = resumeAt; } catch (_) { /* source is still loading */ }
    }
    if (playbackRequested) startPlayback();
    return;
  }
  if (state.currentId) {
    finishPlayback();
    toast("Could not play that track", true);
  }
});

// Recover the gain graph on platforms that use it. iOS plays directly.
if (!IS_IOS) {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resumeAudioGraph();
  });
  window.addEventListener("pageshow", resumeAudioGraph);
  window.addEventListener("focus", resumeAudioGraph);
  ["pointerdown", "touchend", "keydown"].forEach((ev) =>
    document.addEventListener(ev, resumeAudioGraph, { passive: true }));
}

document.querySelectorAll(".js-seek").forEach((el) => {
  el.addEventListener("input", () => {
    el._dragging = true;
    if (audio.duration) audio.currentTime = (el.value / 1000) * audio.duration;
  });
  el.addEventListener("change", () => { el._dragging = false; });
});

// Human hearing is roughly logarithmic, so a linear slider feels top-heavy:
// most of the useful change is crammed into the first third. Square the slider
// position so equal movements are closer to equal perceived loudness changes.
const volumeGain = (slider) =>
  Math.pow(Math.max(0, Math.min(100, Number(slider) || 0)) / 100, 2);
const volumeToSlider = (gain) =>
  Math.round(Math.pow(Math.max(0, Math.min(1, Number(gain) || 0)), 1 / 2) * 100);
const savedVolRaw = Number(localStorage.getItem("moosic.volume") ?? "90");
const savedVol = isFinite(savedVolRaw) ? Math.max(0, Math.min(100, savedVolRaw)) : 90;
audio.volume = volumeGain(savedVol);
document.querySelectorAll(".js-vol").forEach((el) => {
  el.value = savedVol;
  el.addEventListener("input", () => {
    audio.volume = volumeGain(el.value);
    localStorage.setItem("moosic.volume", el.value);
    syncVolume();
  });
});
document.querySelectorAll(".js-vol-icon").forEach((el) => {
  el.onclick = () => { audio.muted = !audio.muted; syncVolume(); };
});
syncVolume();

/* ---------------------- top bar and mobile sheets ------------------- */
const playlistsDropdown = $("#playlists-dropdown");
const playlistsToggle = $("#playlists-toggle");
const playlistsPanel = $("#playlists-panel");
function setPlaylistsOpen(open) {
  if (!open && playlistsPanel.contains(document.activeElement)) {
    playlistsToggle.focus({ preventScroll: true });
  }
  playlistsPanel.hidden = !open;
  playlistsToggle.setAttribute("aria-expanded", String(open));
  if (open) closeSearchDropdown();
}
playlistsToggle.onclick = () => setPlaylistsOpen(playlistsPanel.hidden);
document.addEventListener("click", (e) => {
  if (!playlistsPanel.hidden && !playlistsDropdown.contains(e.target)) setPlaylistsOpen(false);
});
playlistsDropdown.addEventListener("focusout", (e) => {
  if (e.relatedTarget && !playlistsDropdown.contains(e.relatedTarget)) setPlaylistsOpen(false);
});
window.addEventListener("popstate", () => setView(location.pathname === ADMIN_PATH ? "admin" : "all"));

const nowSheet = $("#now-sheet");
function openNowSheet() { if (!player.inert) nowSheet.hidden = false; }
function closeNowSheet() { nowSheet.hidden = true; }
$("#expand").onclick = openNowSheet;
$("#ns-close").onclick = closeNowSheet;
$("#ns-fix").onclick = () => {
  const s = state.currentId ? songById(state.currentId) : null;
  if (s) replaceMatch(s);
};
$("#now-open").onclick = (e) => {
  if (e.target.closest("button, a, input")) return;
  if (window.matchMedia("(max-width: 820px)").matches) openNowSheet();
};

function songMenuItems(song, restoreFocus) {
  const items = [
    { type: "listen-score" },
    { type: "volume", song },
    { label: "Play", fn: () => play(song.id) },
    { label: `Preview ${PREVIEW_SECONDS}s`, fn: () => previewSong(song) },
    { label: "Play next", fn: () => enqueue(song.id, true) },
    { label: "Add to queue", fn: () => enqueue(song.id, false) },
    { label: "Add to playlist", fn: () => addToPlaylist(song) },
    { label: "Download MP3", fn: () => downloadTrack(song) },
    {
      label: state.offline.has(song.id) ? "Remove offline copy" : "Save offline",
      fn: () => toggleOffline(song),
    },
    { label: "Edit details", fn: () => editSong(song) },
    { label: "Edit tags", fn: () => editSongTags(song, restoreFocus) },
    { label: "Wrong match — replace", fn: () => replaceMatch(song) },
  ];
  if (song.id === state.currentId) {
    items.splice(4, 0, {
      label: state.stopAfter ? "Cancel stop after this song" : "Stop after this song",
      fn: () => toggleStopAfter(),
    });
  }
  if (state.viewType === "playlist") {
    items.push(
      { label: "Move up", fn: () => moveInPlaylist(song.id, -1) },
      { label: "Move down", fn: () => moveInPlaylist(song.id, 1) },
      { label: "Remove from playlist", danger: true, fn: () => removeFromPlaylist(song.id) },
    );
  }
  items.push({ label: "Delete from library", danger: true, fn: () => deleteSong(song) });
  return items;
}

function appendMenuListenScore(menu, song) {
  const box = document.createElement("div");
  box.className = "menu-listen-score";
  appendListenScoreEditor(box, song, { showLabel: true });
  if (box.childElementCount) menu.appendChild(box);
}

const fmtDb = (db) => {
  const v = Number(db);
  if (db === null || db === undefined || !isFinite(v)) return "Auto";
  return (v > 0 ? "+" : "") + v.toFixed(1) + " dB";
};

async function saveSongGain(song, body, valueEl, sliderEl) {
  try {
    const r = await api(`/api/volume/${encodeURIComponent(song.id)}`,
                        { method: "PUT", body });
    song.gain_db = r.gain_db;
    const indexed = state.index.get(song.id);
    if (indexed) indexed.gain_db = r.gain_db;
    if (sliderEl) sliderEl.value = String(r.gain_db ?? 0);
    if (valueEl) valueEl.textContent = fmtDb(r.gain_db);
    if (!IS_IOS && state.currentId === song.id) applySongGain(song.gain_db);
    if (IS_IOS && state.offline.has(song.id)) cacheTrack(song).catch(() => {});
  } catch (err) {
    toast(err.message, true);
  }
}

function menuVolume(song) {
  const row = document.createElement("div");
  row.className = "menu-volume";
  const label = document.createElement("span");
  label.textContent = "Volume";
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "-20";
  slider.max = "12";
  slider.step = "0.5";
  slider.value = String(isFinite(Number(song.gain_db)) ? Number(song.gain_db) : 0);
  slider.setAttribute("aria-label", "Per-song volume in decibels");
  const value = document.createElement("b");
  value.textContent = fmtDb(song.gain_db);
  const auto = document.createElement("button");
  auto.type = "button";
  auto.textContent = "Auto";
  auto.title = "Re-measure this track's loudness";
  slider.oninput = () => { value.textContent = fmtDb(Number(slider.value)); };
  slider.onchange = () => saveSongGain(song, { gain_db: Number(slider.value) }, value, slider);
  auto.onclick = async (e) => {
    e.stopPropagation();
    if (auto.disabled) return;
    auto.disabled = true;
    const prev = auto.textContent;
    auto.textContent = "…";
    try { await saveSongGain(song, { auto: true }, value, slider); }
    finally { auto.disabled = false; auto.textContent = prev; }
  };
  row.append(label, slider, value, auto);
  return row;
}

let sheetReturnFocus = null;
function closeActionSheet() {
  if ($("#sheet-root").hidden) return;
  $("#sheet-root").hidden = true;
  $("#sheet-panel").replaceChildren();
  sheetReturnFocus?.()?.focus({ preventScroll: true });
  sheetReturnFocus = null;
}
function openActionSheet(song, trigger) {
  const restoreFocus = () => trigger.getClientRects().length ? trigger
    : songControl(song.id, ".kebab, .song-tile-cover") || $("#filter-toggle");
  sheetReturnFocus = restoreFocus;
  const panel = $("#sheet-panel");
  panel.replaceChildren();
  const head = document.createElement("div");
  head.className = "sheet-head";
  head.append(artEl(song, "sheet-thumb"));
  const info = document.createElement("div");
  info.className = "sheet-head-info";
  const t = document.createElement("strong"); t.textContent = song.title; t.id = "sheet-title";
  const a = document.createElement("span"); a.className = "muted"; a.textContent = song.artist || "";
  info.append(t, a);
  head.append(info);
  panel.appendChild(head);
  const tags = tagsOf(song);
  if (tags.length) {
    const chips = document.createElement("p");
    chips.className = "sheet-tags muted";
    chips.textContent = `Tags: ${tags.join(" · ")}`;
    panel.appendChild(chips);
  }
  for (const it of songMenuItems(song, restoreFocus)) {
    if (it.type === "listen-score") { appendMenuListenScore(panel, song); continue; }
    if (it.type === "volume") { panel.appendChild(menuVolume(it.song)); continue; }
    const b = document.createElement("button");
    b.className = "sheet-item" + (it.danger ? " danger" : "");
    b.textContent = it.label;
    b.onclick = async () => { closeActionSheet(); await it.fn(); };
    panel.appendChild(b);
  }
  const cancel = document.createElement("button");
  cancel.className = "sheet-item cancel";
  cancel.textContent = "Cancel";
  cancel.onclick = closeActionSheet;
  panel.appendChild(cancel);
  $("#sheet-root").hidden = false;
  panel.focus();
}
$("#sheet-backdrop").onclick = closeActionSheet;

/* right-click song menu */
let contextMenuReturnFocus = null;
function closeContextMenu(restoreFocus = false) {
  const m = $("#context-menu");
  m.hidden = true;
  m.replaceChildren();
  if (restoreFocus === true) contextMenuReturnFocus?.()?.focus({ preventScroll: true });
  contextMenuReturnFocus = null;
}
function openContextMenu(song, x, y, trigger) {
  const menu = $("#context-menu");
  menu.replaceChildren();
  const restoreFocus = () => trigger?.getClientRects().length ? trigger
    : songControl(song.id, ".kebab, .song-tile-cover");
  contextMenuReturnFocus = trigger ? restoreFocus : null;
  for (const it of songMenuItems(song, restoreFocus)) {
    if (it.type === "listen-score") { appendMenuListenScore(menu, song); continue; }
    if (it.type === "volume") { menu.appendChild(menuVolume(it.song)); continue; }
    const b = document.createElement("button");
    b.className = "sheet-item" + (it.danger ? " danger" : "");
    b.textContent = it.label;
    b.onclick = async () => { closeContextMenu(true); await it.fn(); };
    menu.appendChild(b);
  }
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + "px";
  if (trigger) menu.querySelector("button, input")?.focus({ preventScroll: true });
}

mosaicTiles.addEventListener("keydown", (e) => {
  if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
  const song = songById(e.target.closest(".song-tile")?.dataset.songId);
  if (!song) return;
  e.preventDefault();
  const r = e.target.getBoundingClientRect();
  openContextMenu(song, r.left, r.bottom, e.target);
});

// Preserve access to the same context menu on touch browsers that don't
// dispatch contextmenu for long presses on a cover.
let mosaicPress = null;
let heldMosaicTile = null;
function clearMosaicPress() {
  clearTimeout(mosaicPress?.timer);
  mosaicPress = null;
}
mosaicTiles.addEventListener("pointerdown", (e) => {
  if (!e.isPrimary) return;
  heldMosaicTile = null;
  const tile = e.target.closest(".song-tile");
  if (e.pointerType !== "touch" || !tile || e.target.closest(".song-tile-toolbar")) return;
  const { clientX: x, clientY: y, pointerId: id } = e;
  mosaicPress = { id, x, y, timer: setTimeout(() => {
    clearMosaicPress();
    const song = tile.isConnected && songById(tile.dataset.songId);
    if (!song) return;
    heldMosaicTile = tile;
    openContextMenu(song, x, y);
  }, 500) };
});
mosaicTiles.addEventListener("pointermove", (e) => {
  if (mosaicPress?.id === e.pointerId && Math.hypot(e.clientX - mosaicPress.x, e.clientY - mosaicPress.y) > 10) {
    clearMosaicPress();
  }
});
for (const event of ["pointerup", "pointercancel"]) {
  mosaicTiles.addEventListener(event, (e) => { if (mosaicPress?.id === e.pointerId) clearMosaicPress(); });
}
mosaicTiles.addEventListener("contextmenu", (e) => {
  if (mosaicPress) {
    heldMosaicTile = e.target.closest(".song-tile");
    clearMosaicPress();
  } else if (heldMosaicTile?.contains(e.target)) {
    e.preventDefault();
    e.stopPropagation();
  }
});
mosaicTiles.addEventListener("click", (e) => {
  if (e.detail && heldMosaicTile?.contains(e.target)) {
    e.stopPropagation(); // don't play or immediately dismiss the menu on release
    heldMosaicTile = null;
  }
}, true);

document.addEventListener("contextmenu", (e) => {
  if (e.target.closest("input, textarea")) return; // keep native copy/paste in fields
  const row = e.target.closest("[data-song-id]");
  if (row && row.dataset.songId) {
    const song = songById(row.dataset.songId);
    if (song) {
      e.preventDefault();
      closeActionSheet();
      openContextMenu(song, e.clientX, e.clientY);
      return;
    }
  }
  e.preventDefault();
  closeContextMenu();
});

$("#back-home").onclick = () => {
  goHome();
  $(".brand").focus({ preventScroll: true });
};
document.querySelectorAll("button[data-view]").forEach((b) =>
  b.onclick = () => {
    if (b.dataset.view === "all") return goHome();
    setView(b.dataset.view);
    if (b.dataset.view === "shortcuts") $("#shortcuts-title").focus({ preventScroll: true });
  });

if (suggestionAuthor()) $("#suggestion-author").value = suggestionAuthor();

$("#suggestion-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const textEl = $("#suggestion-text");
  const text = textEl.value.trim();
  if (!text) { toast("Write a bug or suggestion first", true); textEl.focus(); return; }
  const btn = $("#suggestion-submit");
  if (btn.disabled) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "Posting…";
  try {
    await api("/api/suggestions", {
      method: "POST",
      body: {
        kind: $("#suggestion-kind").value,
        text,
        author: $("#suggestion-author").value,
      },
    });
    rememberSuggestionAuthor($("#suggestion-author").value.trim());
    state.suggestionsLoaded = false;
    textEl.value = "";
    await reloadSuggestions();
    toast("Posted — thanks!");
    textEl.focus();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

const search = $("#search");
search.addEventListener("input", () => {
  state.query = search.value;
  if (state.viewType !== "search") apply();
  renderSearchDropdown();
});
search.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); openSearch(search.value); }
  else if (e.key === "Escape") closeSearchDropdown();
});
search.addEventListener("blur", () => setTimeout(closeSearchDropdown, 180));
document.addEventListener("click", (e) => {
  if (!e.target.closest(".search-wrap")) closeSearchDropdown();
  if (!e.target.closest("#context-menu")) closeContextMenu();
  if (!e.target.closest(".library-popup, .library-popup-toggle")) closeLibraryPopup();
});
window.addEventListener("scroll", (e) => {
  if (e.target !== $("#context-menu")) closeContextMenu();
}, true);
window.addEventListener("resize", closeContextMenu);

let libraryPopup = null;
function closeLibraryPopup(restoreFocus = false) {
  if (!libraryPopup) return;
  const { trigger, panel } = libraryPopup;
  libraryPopup = null;
  panel.hidden = true;
  trigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) trigger.focus({ preventScroll: true });
}
function positionLibraryPopup() {
  if (!libraryPopup) return;
  const { trigger, panel } = libraryPopup;
  const main = $("#main").getBoundingClientRect();
  const header = $(".topbar").getBoundingClientRect();
  const anchor = trigger.getBoundingClientRect();
  const gap = 8;
  const top = header.bottom + gap;
  const bottom = Math.min(main.bottom, window.innerHeight) - gap;
  if (anchor.bottom <= header.bottom || anchor.top >= bottom) {
    closeLibraryPopup();
    return;
  }
  panel.style.setProperty("--popup-room", `${main.width - 2 * gap}px`);
  const below = bottom - anchor.bottom - gap;
  const above = anchor.top - gap - top;
  const placeBelow = panel.scrollHeight + 2 <= below || below >= above;
  panel.style.maxHeight = `${Math.max(0, placeBelow ? below : above)}px`;
  panel.style.top = `${placeBelow ? anchor.bottom + gap : anchor.top - gap - panel.offsetHeight}px`;
  panel.style.left = `${Math.max(main.left + gap, Math.min(anchor.right - panel.offsetWidth, main.right - panel.offsetWidth - gap))}px`;
}
function toggleLibraryPopup(trigger, panel, prepare) {
  if (libraryPopup?.trigger === trigger) { closeLibraryPopup(true); return; }
  closeLibraryPopup();
  libraryPopup = { trigger, panel };
  panel.hidden = false;
  trigger.setAttribute("aria-expanded", "true");
  prepare?.();
  panel.scrollTop = 0;
  positionLibraryPopup();
  (panel.querySelector('input[type="radio"]:checked') || panel).focus({ preventScroll: true });
}
$("#main").addEventListener("scroll", positionLibraryPopup, { passive: true });
window.addEventListener("resize", positionLibraryPopup);
new ResizeObserver(positionLibraryPopup).observe($("#main"));
$("#sort-toggle").onclick = (e) => toggleLibraryPopup(e.currentTarget, $("#sort-panel"));
$("#sort").addEventListener("change", (e) => { state.sort = e.target.value; apply(); });
$("#sort").addEventListener("click", (e) => {
  if (e.target.matches('input[type="radio"]') && e.detail) closeLibraryPopup(true);
});
$("#sort").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); closeLibraryPopup(true); }
});

function shownTrackIds() { return state.filtered.map((song) => song.id); }
$("#library-play").onclick = () => playFirst(shownTrackIds());
$("#library-shuffle").onclick = () => playOrder(shuffleArray(shownTrackIds()));
$("#library-queue").onclick = () => enqueueList(shownTrackIds());
$("#library-shuffle-queue").onclick = () => enqueueList(shuffleArray(shownTrackIds()));
$("#tag-shown").onclick = tagShownSongs;
$("#layout-toggle").onclick = () => {
  state.libraryLayout = usesMosaic() ? "list" : "mosaic";
  try { localStorage.setItem(LAYOUT_KEY, state.libraryLayout); } catch (_) { /* private mode */ }
  renderLibrarySongs();
};

// Keep the Listen Score minimum <= maximum by nudging the other handle,
// then update the rows at most once per animation frame while dragging.
let filterApplyRaf = 0;
function scheduleFilterApply() {
  if (filterApplyRaf) return;
  filterApplyRaf = requestAnimationFrame(() => { filterApplyRaf = 0; apply(); });
}
function onListenScoreRangeInput(which) {
  let lo = $("#filter-listen-score-min").valueAsNumber;
  let hi = $("#filter-listen-score-max").valueAsNumber;
  if (lo > hi) {
    if (which === "min") hi = lo;
    else lo = hi;
  }
  state.filters.listenScoreMin = lo;
  state.filters.listenScoreMax = hi;
  syncFilterUI();
  scheduleFilterApply();
}
$("#filter-listen-score-min").addEventListener("input", () => onListenScoreRangeInput("min"));
$("#filter-listen-score-max").addEventListener("input", () => onListenScoreRangeInput("max"));
$("#filter-invert").addEventListener("click", () => {
  state.filters.invert = !state.filters.invert;
  apply();
});
$("#filter-genres-all").addEventListener("click", () => {
  state.filters.genres = new Set(genreNames());
  apply();
});
$("#filter-genres-none").addEventListener("click", () => {
  state.filters.genres = new Set();
  apply();
});
$("#filter-tags-all").onclick = () => {
  state.filters.tags = new Set(state.tagEntries.map(([tag]) => tag));
  apply();
};
$("#filter-tags-none").onclick = () => { state.filters.tags.clear(); apply(); };
$("#filter-tag-search").oninput = renderTagFilters;
$("#filter-toggle").onclick = (e) => toggleLibraryPopup(e.currentTarget, $("#filter-panel"), renderFilters);
$("#filter-clear").addEventListener("click", clearFilters);
syncFilterUI();

// A click can leave a button focused. Keep its focus, but reserve Space for
// playback until the user navigates controls with Tab again.
let pointerNavigation = false;
document.addEventListener("pointerdown", () => { pointerNavigation = true; }, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab") pointerNavigation = false;
  if (e.defaultPrevented || $("#tag-dialog").open) return;
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) || document.activeElement.isContentEditable;
  if (!$("#sheet-root").hidden) {
    if (e.key === "Escape") closeActionSheet();
    if (e.key === "Tab") {
      const panel = $("#sheet-panel");
      const items = panel.querySelectorAll("button:not(:disabled), input:not(:disabled)");
      if (e.shiftKey && [items[0], panel].includes(document.activeElement)) {
        e.preventDefault();
        items[items.length - 1]?.focus();
      } else if (!e.shiftKey && document.activeElement === items[items.length - 1]) {
        e.preventDefault();
        items[0]?.focus();
      }
    }
    return;
  }
  if (e.key === "Escape") {
    if (!$("#context-menu").hidden) { closeContextMenu(true); return; }
    if (!playlistsPanel.hidden) { setPlaylistsOpen(false); return; }
    if (libraryPopup) { e.preventDefault(); closeLibraryPopup(true); return; }
    if (queuePanelOpen()) { setQueuePanel("closed"); return; }
  }
  if (libraryPopup?.panel.contains(e.target)) return;
  if (typing || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "/") { e.preventDefault(); search.focus(); return; }
  if (e.code === "Space") {
    if ($("#context-menu").contains(e.target) || (!pointerNavigation && e.target.closest("button, a, summary"))) return;
    e.preventDefault();
    if (!e.repeat) togglePlay();
  } else if (e.key === "ArrowRight") audio.currentTime += 5;
  else if (e.key === "ArrowLeft") audio.currentTime -= 5;
  else if (e.key === "n") nextTrack();
  else if (e.key === "p") prevTrack();
});

/* --------------------------- PWA / offline --------------------------- */
const swPending = new Map();
function onSwMessage(event) {
  const d = event.data || {};
  if ((d.type === "CACHED" || d.type === "UNCACHED") && d.reqId && swPending.has(d.reqId)) {
    swPending.get(d.reqId)(!!d.ok);
    swPending.delete(d.reqId);
  }
}
async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register(BASE + "sw.js", { scope: BASE });
    navigator.serviceWorker.addEventListener("message", onSwMessage);
  } catch (e) {
    console.warn("service worker:", e);
  }
}
function streamUrl(song) {
  return new URL(BASE + "api/stream/" + encodeURIComponent(song.id), location.origin).href;
}
async function cachedAudioUrls() {
  try {
    // The service worker serves originals from either audio cache. Use exact
    // URL keys: a saved leveled revision alone does not make the original playable.
    const names = (await window.caches.keys()).filter((name) =>
      name === "moosic-audio-v5-nav-history-audio" || name === "moosic-audio-v11-admin");
    const keys = await Promise.all(names.map(async (name) => (await window.caches.open(name)).keys()));
    return new Set(keys.flat().map((req) => req.url));
  } catch (_) { return null; } // Storage inaccessible; fall back to saved-offline markers.
}
function playbackUrl(song) {
  const original = streamUrl(song);
  const gain = Number(song.gain_db);
  if (!IS_IOS || song.has_asset === false || !song.audio_revision || !Number.isFinite(gain) || !gain) return original;
  const url = new URL(original);
  url.search = new URLSearchParams({ leveled: "1", rev: song.audio_revision,
    gain: Math.max(-24, Math.min(24, gain)).toFixed(2) });
  return url.href;
}
// Ask the service worker to evict cached bytes for URLs whose backing file
// changed (match replacement, retag). Resolves even if no SW is controlling
// the page, so callers can await it unconditionally.
function dropCachedUrls(urls) {
  if (!("serviceWorker" in navigator) || !navigator.serviceWorker.controller) {
    return Promise.resolve();
  }
  const target = navigator.serviceWorker.controller;
  const reqId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
  return new Promise((resolve) => {
    const timer = setTimeout(() => { swPending.delete(reqId); resolve(); }, 3000);
    swPending.set(reqId, () => { clearTimeout(timer); resolve(); });
    target.postMessage({ type: "UNCACHE_URLS", urls, reqId });
  });
}
async function cacheTrack(song) {
  if (!("serviceWorker" in navigator)) return false;
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  const target = navigator.serviceWorker.controller || (reg && reg.active);
  if (!target) return false;
  const reqId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
  return new Promise((resolve) => {
    const timer = setTimeout(() => { swPending.delete(reqId); resolve(false); }, 90000);
    swPending.set(reqId, (ok) => { clearTimeout(timer); resolve(ok); });
    target.postMessage({ type: "CACHE_TRACK", url: playbackUrl(song), id: song.id, reqId });
  });
}
function setOffline(id, on) {
  if (on) state.offline.add(id); else state.offline.delete(id);
  localStorage.setItem("moosic.offline", JSON.stringify([...state.offline]));
}
async function toggleOffline(song) {
  if (state.offline.has(song.id)) {
    const reg = await navigator.serviceWorker.ready.catch(() => null);
    const target = navigator.serviceWorker.controller || (reg && reg.active);
    if (target) target.postMessage({ type: "UNCACHE_TRACK", url: streamUrl(song) });
    setOffline(song.id, false);
    toast(`Removed “${song.title}” from offline`);
    apply();
    return;
  }
  const ok = await cacheTrack(song);
  if (ok) {
    setOffline(song.id, true);
    toast(`Saved “${song.title}” for offline`);
    apply();
  } else {
    toast("Couldn't cache offline — reload once online, then try again", true);
  }
}
function downloadTrack(song) {
  const a = document.createElement("a");
  a.href = BASE + "api/download/" + encodeURIComponent(song.id);
  a.download = "";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast(`Downloading “${song.title}”…`);
}
async function saveOfflineList(songs) {
  if (!songs.length) return;
  if (songs.length > 40
      && !window.confirm(`Save ${songs.length} tracks for offline? This can use a lot of storage.`)) return;
  let done = 0;
  for (const s of songs) {
    const ok = await cacheTrack(s);
    if (ok) { setOffline(s.id, true); done += 1; }
  }
  apply();
  toast(`Saved ${done}/${songs.length} tracks offline`);
}
function exportScope(scope, id) {
  const params = new URLSearchParams({ scope });
  if (id) params.set("id", id);
  const a = document.createElement("a");
  a.href = BASE + "api/export?" + params.toString();
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast("Preparing export… unzip it on a Mac, then Music → File → Add to Library");
}
function setupInstallBanner() {
  const standalone = window.navigator.standalone === true
    || window.matchMedia("(display-mode: standalone)").matches;
  if (IS_IOS && !standalone && localStorage.getItem("moosic.installDismissed") !== "1") {
    $("#install-banner").hidden = false;
  }
  $("#install-dismiss").onclick = () => {
    localStorage.setItem("moosic.installDismissed", "1");
    $("#install-banner").hidden = true;
  };
}

/* ------------------------------- boot ------------------------------- */
(async function boot() {
  if (state.viewType === "admin") showView("admin-panel");
  try {
    await reloadLibrary();
    await reloadPlaylists();
  } catch (e) { toast("Failed to load library: " + e.message, true); }
  await loadAdminAuth();
  registerServiceWorker();
  setupMediaSession();
  setupInstallBanner();
  const last = state.viewType === "all" && localStorage.getItem("moosic.last");
  if (last && state.index.has(last)) playFirst([last, ...shownTrackIds()], (id) => playInContext(id));
})();
