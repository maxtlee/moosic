"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "static/app.js"), "utf8");
const location = new URL("https://example.test/music/");
const stream = (id) => new URL(`api/stream/${encodeURIComponent(id)}`, location).href;
const currentCache = "moosic-audio-v5-nav-history-audio";
const legacyCache = "moosic-audio-v11-admin";
const missing = { id: "yt:08NXKsXK7XU", title: "Breaking Free", has_asset: false };
const missing2 = { id: "missing2", title: "Another missing song", has_asset: false };
const first = { id: "first", title: "First", has_asset: true };
const second = { id: "second", title: "Second", has_asset: true };
const third = { id: "third", title: "Third" }; // no server availability signal

function element() {
  return {
    children: [], dataset: {}, style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} },
    contains: () => false, querySelectorAll: () => [], addEventListener() {},
    setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; },
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
  };
}

function client({ ios = false, offline = [], entries = {}, beforeCache = async () => {} } = {}) {
  const handlers = new Map();
  const documentHandlers = new Map();
  class Audio {
    paused = true;
    currentTime = 0;
    urls = [];
    set src(url) { this.urls.push(url); }
    get src() { return this.urls.at(-1); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    addEventListener(event, fn) { handlers.set(event, fn); }
  }
  const audio = new Audio();
  const elements = new Map([["#audio", audio]]);
  const node = (selector) => {
    if (!elements.has(selector)) elements.set(selector, element());
    return elements.get(selector);
  };
  node("#sheet-root").hidden = true;
  const storage = new Map([["moosic.offline", JSON.stringify(offline)]]);
  let cacheReads = 0;
  const context = vm.createContext({
    location, URL, URLSearchParams, Audio,
    navigator: { userAgent: ios ? "iPhone" : "", serviceWorker: { controller: {} } },
    window: {
      matchMedia: () => ({ matches: false }), addEventListener() {},
      caches: {
        async keys() { cacheReads += 1; await beforeCache(); return Object.keys(entries); },
        async open(name) { return { keys: async () => entries[name].map((url) => ({ url })) }; },
      },
    },
    document: {
      documentElement: element(), querySelector: node, querySelectorAll: () => [],
      createElement: element, addEventListener(name, handler) {
        if (!documentHandlers.has(name)) documentHandlers.set(name, []);
        documentHandlers.get(name).push(handler);
      },
    },
    CSS: { escape: (id) => id },
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    ResizeObserver: class { observe() {} },
    setTimeout() {}, clearTimeout() {},
    // Keep boot's fetch pending; each test seeds the library and drives the real handlers.
    fetch: () => new Promise(() => {}),
  });
  const run = (js) => vm.runInContext(js, context);
  run(source);
  const state = run("state");
  const songs = [missing, missing2, first, second, third];
  state.index = new Map(songs.map((song) => [song.id, song]));
  state.filtered = songs;
  const call = (fn, ...args) => run(fn)(...args);
  const documentEvent = (name, event) => documentHandlers.get(name)?.forEach((handler) => handler(event));
  function key(key, target, options = {}) {
    context.document.activeElement = target;
    const event = {
      key, code: key === " " ? "Space" : key, target, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...options,
    };
    documentEvent("keydown", event);
    return event.defaultPrevented;
  }
  return {
    state, audio, call, node, key, run,
    pointerDown: (target) => documentEvent("pointerdown", { target }),
    event: (name) => handlers.get(name)(),
    toasts: () => node("#toasts").children.map((el) => el.textContent),
    cacheReads: () => cacheReads,
  };
}

const played = (state) => Array.from(state.history, ({ id }) => id);
const tick = () => new Promise(setImmediate);

test("inline Listen Score shows whole numbers and keeps the underlying percentile", async () => {
  const { state, call, node, run, toasts } = client();
  state.listenScores.set(first.id, 50.75);
  run(`
    const scoreRequests = [];
    api = async (url, options) => {
      scoreRequests.push({ url, ...options });
      return { id: "first", listen_score: 88.25, listen_scores: { first: 88.25 } };
    };
    apply = () => {};
    queuePanelOpen = () => false;
    renderSearchDropdown = () => {};
  `);
  const box = node("#test-score");
  call("appendListenScoreEditor", box, first);
  const [input] = box.children[0].children;
  input.select = () => {};
  input.blur = () => input.onblur();
  run("document.activeElement = document.querySelector('#test-score').children[0].children[0]");
  const press = (key) => input.onkeydown({ key, preventDefault() {} });
  const displayed = (value) => `${value.toLocaleString()}%`;
  assert.equal(input.value, displayed(51));
  input.onfocus();
  assert.equal(input.value, "51");
  await press("Enter");
  assert.equal(input.value, displayed(51));
  assert.equal(run("scoreRequests.length"), 0);
  assert.equal(state.listenScores.get(first.id), 50.75);
  input.onfocus();
  input.value = "60";
  await press("Escape");
  assert.equal(input.value, displayed(51));
  input.onfocus();
  for (const invalid of ["101", "87.8", "87,8"]) {
    input.value = invalid;
    await press("Enter");
    assert.equal(input["aria-invalid"], "true");
  }
  assert.equal(run("scoreRequests.length"), 0);
  input.value = "88";
  await press("Enter");
  assert.equal(run("scoreRequests.length"), 1);
  assert.equal(run("scoreRequests[0].url"), "/api/listen-scores/first");
  assert.equal(run("scoreRequests[0].method"), "PUT");
  assert.equal(run("scoreRequests[0].body.listen_score"), 88);
  assert.equal(input["aria-invalid"], undefined);
  assert.equal(state.listenScores.get(first.id), 88.25);
  assert.equal(input.value, displayed(88));
  assert.equal(toasts().at(-1), `Listen Score saved: ${displayed(88)}`);
});

test("Space toggles playback instead of activating a pointer-focused button, without dropping focus", () => {
  const { audio, call, pointerDown, key } = client();
  const button = { tagName: "BUTTON", closest: () => button };
  call("play", first.id);

  assert.equal(key("Tab", button), false);
  assert.equal(key(" ", button), false); // Tab-focused controls keep native Space activation.
  assert.equal(audio.paused, false);

  pointerDown(button);
  assert.equal(key(" ", button), true);
  assert.equal(audio.paused, true);
  assert.equal(key(" ", button, { repeat: true }), true);
  assert.equal(audio.paused, true);
  assert.equal(key(" ", button), true);
  assert.equal(audio.paused, false);

  key("Tab", button, { shiftKey: true });
  assert.equal(key(" ", button), false);
  assert.equal(audio.paused, false);
});

test("Space respects text entry, modified keys, and open menu controls", () => {
  const { audio, call, node, pointerDown, key } = client();
  const button = { tagName: "BUTTON", closest: () => button };
  call("play", first.id);
  pointerDown(button);

  assert.equal(key(" ", { tagName: "INPUT" }), false);
  assert.equal(key(" ", { tagName: "DIV", isContentEditable: true }), false);
  assert.equal(key(" ", button, { ctrlKey: true }), false);
  node("#context-menu").contains = (target) => target === button;
  assert.equal(key(" ", button), false);
  assert.equal(audio.paused, false);
});

test("ended consumes missing explicit picks, plays the next queued song, then resumes autoplay", async () => {
  const { state, audio, call, event, toasts, cacheReads } = client();
  call("play", first.id, [first.id, missing2.id, third.id]);
  state.queue = [missing.id, second.id];
  assert.equal(cacheReads(), 0);
  event("ended");
  await tick();
  assert.deepEqual(state.queue, []);
  assert.equal(state.autoPos, 0);
  assert.equal(state.currentSource, "explicit");
  event("ended");
  await tick();
  assert.equal(state.autoPos, 2);
  assert.equal(state.currentSource, "auto");
  assert.deepEqual(audio.urls, [stream(first.id), stream(second.id), stream(third.id)]);
  assert.deepEqual(played(state), [third.id, second.id, first.id]);
  assert.deepEqual(toasts(), []);
});

test("Repeat All wraps past misses and stops after one lap when nothing is available", async () => {
  const { state, audio, call, cacheReads } = client();
  state.repeat = "all";
  call("play", first.id, [missing.id, first.id, missing2.id]);
  await call("nextTrack");
  assert.equal(state.autoPos, 1);
  assert.deepEqual(played(state), [first.id, first.id]);
  state.auto = [missing.id, missing2.id];
  state.queue = [missing.id];
  await call("nextTrack");
  assert.equal(audio.paused, true);
  assert.equal(state.queue.length, 0);
  assert.equal(cacheReads(), 2);
  assert.deepEqual(audio.urls, [stream(first.id), stream(first.id)]);
});

test("Previous skips a now-unavailable history entry and restores the explicit queue", async () => {
  const { state, audio, call } = client();
  state.index.set(missing.id, { ...missing, has_asset: true });
  call("play", first.id, [first.id, missing.id, third.id]);
  call("nextTrack");
  state.queue = [second.id];
  call("nextTrack");
  state.index.set(missing.id, missing);
  await call("prevTrack");
  assert.equal(state.autoPos, 0);
  assert.deepEqual(state.queue, [second.id]);
  assert.deepEqual(played(state), [first.id]);
  call("nextTrack");
  assert.deepEqual(audio.urls, [stream(first.id), stream(missing.id), stream(second.id), stream(first.id), stream(second.id)]);
  assert.equal(state.currentSource, "explicit");
});

test("Stop After This Song still leaves the queue untouched", () => {
  const { state, audio, call, event, cacheReads } = client();
  call("play", first.id);
  state.queue = [missing.id, second.id];
  state.repeat = "all";
  state.stopAfter = true;
  event("ended");
  assert.equal(audio.paused, true);
  assert.deepEqual(state.queue, [missing.id, second.id]);
  assert.deepEqual(audio.urls, [stream(first.id)]);
  assert.equal(cacheReads(), 0);
});

test("direct library, queue, and preview picks report an unavailable track without changing playback", async () => {
  // An evicted original can leave a saved marker and old leveled URL behind.
  const { state, audio, call, toasts } = client({
    offline: [missing.id], entries: { [currentCache]: [`${stream(missing.id)}?leveled=1&rev=old`] },
  });
  call("play", first.id, [first.id, missing.id, second.id]);
  state.queue = [missing.id, second.id];
  state.stopAfter = true;
  await call("play", missing.id, [first.id, missing.id, second.id]);
  await call("queueRow", missing, { removeIndex: 0 }).children[0].onclick();
  await call("queueRow", missing, { autoIndex: 1 }).children[0].onclick();
  await call("previewSong", missing);
  assert.equal(state.autoPos, 0);
  assert.deepEqual(state.queue, [missing.id, second.id]);
  assert.deepEqual(played(state), [first.id]);
  assert.deepEqual(audio.urls, [stream(first.id)]);
  assert.equal(audio.paused, false);
  assert.equal(state.stopAfter, true);
  assert.equal(toasts().length, 4);
  for (const toast of toasts()) assert.match(toast, /“Breaking Free” is unavailable:.*offline copy/);
});

test("current and legacy offline originals play at their exact URLs, even without a saved marker", async () => {
  const { state, audio, call, toasts } = client({
    ios: true, entries: { [currentCache]: [stream(missing.id)], [legacyCache]: [stream(missing2.id)] },
  });
  state.index.set(missing.id, { ...missing, gain_db: -3, audio_revision: "previous" });
  await call("play", missing.id, [missing.id, missing2.id, first.id]);
  await call("nextTrack");
  assert.deepEqual(audio.urls, [stream(missing.id), stream(missing2.id)]);
  assert.deepEqual(played(state), [missing2.id, missing.id]);
  assert.deepEqual(toasts(), []);
});

test("a known-playable song still tries leveled then original on iOS and keeps normal error handling", () => {
  const { state, audio, call, event, toasts, cacheReads } = client({ ios: true });
  state.index.set(first.id, { ...first, gain_db: -3, audio_revision: "current" });
  call("play", first.id, [first.id, second.id]);
  event("error");
  event("error");
  assert.deepEqual(audio.urls, [`${stream(first.id)}?leveled=1&rev=current&gain=-3.00`, stream(first.id)]);
  assert.deepEqual(played(state), [first.id]);
  assert.deepEqual(toasts(), ["Could not play that track"]);
  assert.equal(audio.paused, true);
  assert.equal(cacheReads(), 0);
});

test("list Play, Shuffle, and Queue start at the first playable song", async () => {
  for (const mode of ["#library-play", "shuffle-order", "#library-queue"]) {
    const { state, audio, node, call } = client();
    state.filtered = [missing, first, missing2, second];
    if (mode === "shuffle-order") await call("playOrder", [missing.id, first.id, missing2.id, second.id]);
    else await node(mode).onclick();
    assert.deepEqual(audio.urls, [stream(first.id)]);
    await call("nextTrack");
    assert.deepEqual(audio.urls, [stream(first.id), stream(second.id)]);
    assert.equal(state.currentSource, mode === "#library-queue" ? "explicit" : "auto");
  }
});

test("a pending offline lookup cannot override a newer selection", async () => {
  let release;
  const beforeCache = () => new Promise((resolve) => { release = resolve; });
  const { state, audio, call } = client({
    beforeCache, entries: { [currentCache]: [stream(missing.id)] },
  });
  call("play", first.id, [first.id, missing.id, second.id]);
  const pending = call("nextTrack");
  call("play", second.id, [first.id, missing.id, second.id]);
  release();
  await pending;
  assert.deepEqual(audio.urls, [stream(first.id), stream(second.id)]);
  assert.equal(state.autoPos, 2);
});

test("an unavailable direct pick cannot interrupt an in-flight automatic advance", async () => {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const { audio, call, toasts } = client({ beforeCache: () => wait });
  call("play", first.id, [first.id, missing.id, second.id]);
  const advance = call("nextTrack");
  const direct = call("play", missing.id);
  release();
  await Promise.all([advance, direct]);
  assert.deepEqual(audio.urls, [stream(first.id), stream(second.id)]);
  assert.match(toasts()[0], /“Breaking Free” is unavailable/);
});
