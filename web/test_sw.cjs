"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "static/sw.js"), "utf8");
const scope = "https://example.test/music/";
const coverUrl = `${scope}api/cover/song`;

function worker(fetch) {
  const handlers = new Map();
  const entries = new Map();
  const key = (req) => typeof req === "string" ? req : req.url;
  const caches = {
    async open(name) {
      if (!entries.has(name)) entries.set(name, new Map());
      const cache = entries.get(name);
      return {
        async match(req) { return cache.get(key(req))?.clone(); },
        async put(req, response) { cache.set(key(req), response.clone()); },
      };
    },
    async match(req, { cacheName }) { return entries.get(cacheName)?.get(key(req))?.clone(); },
    async keys() { return [...entries.keys()]; },
    async delete(name) { return entries.delete(name); },
  };
  vm.runInNewContext(source, {
    URL, Response, fetch, caches,
    self: {
      registration: { scope },
      clients: { async claim() {} },
      addEventListener: (name, handler) => handlers.set(name, handler),
    },
  });
  async function dispatch(name, request) {
    const lifetime = [];
    let response;
    handlers.get(name)({
      request,
      waitUntil: (promise) => lifetime.push(promise),
      respondWith: (promise) => { response = promise; },
    });
    const result = await response;
    await Promise.all(lifetime);
    return result;
  }
  return { caches, activate: () => dispatch("activate"), request: (req) => dispatch("fetch", req) };
}

test("revalidates a stable cover URL online and falls back to the newest cover offline", async () => {
  let artwork = "old artwork";
  const sw = worker(async (req, options) => {
    assert.equal(options.cache, "no-cache");
    assert.equal(req.url, coverUrl);
    if (artwork === null) throw new TypeError("offline");
    return new Response(artwork, { headers: { "Cache-Control": "no-cache" } });
  });
  const request = () => sw.request(new Request(coverUrl));
  assert.equal(await (await request()).text(), "old artwork");
  artwork = "new artwork";
  assert.equal(await (await request()).text(), "new artwork");
  artwork = null;
  assert.equal(await (await request()).text(), "new artwork");
});

test("returns the live 404 despite a cached cover, and fails cleanly on an offline miss", async () => {
  let response = new Response("artwork");
  const sw = worker(async () => {
    if (!response) throw new TypeError("offline");
    return response;
  });
  assert.equal((await sw.request(new Request(coverUrl))).status, 200);
  response = new Response(null, { status: 404 });
  assert.equal((await sw.request(new Request(coverUrl))).status, 404);
  assert.equal((await sw.request(new Request(`${coverUrl}-missing`))).status, 404);
  response = null;
  assert.equal((await sw.request(new Request(`${coverUrl}-missing`))).status, 504);
});

test("limits cover interception to GET requests inside the registration scope", async () => {
  const sw = worker(async () => new Response("intercepted"));
  assert.equal(await sw.request(new Request(coverUrl, { method: "HEAD" })), undefined);
  assert.equal(await sw.request(new Request("https://example.test/other/api/cover/song")), undefined);
  assert.equal(await sw.request(new Request("https://other.test/music/api/cover/song")), undefined);
});

test("activation drops the stale cover cache and keeps both offline audio caches readable", async () => {
  const sw = worker(async () => { throw new TypeError("offline"); });
  const oldCovers = "moosic-covers-v32-tile-polish";
  const audio = ["moosic-audio-v5-nav-history-audio", "moosic-audio-v11-admin"];
  await (await sw.caches.open(oldCovers)).put(coverUrl, new Response("stale artwork"));
  const streams = audio.map((name, i) => `${scope}api/stream/song-${i}`);
  for (const [i, name] of audio.entries()) {
    await (await sw.caches.open(name)).put(streams[i], new Response("audio"));
  }
  await sw.activate();
  assert.deepEqual(await sw.caches.keys(), audio);
  for (const url of streams) {
    const resp = await sw.request(new Request(url, { headers: { Range: "bytes=1-2" } }));
    assert.equal(resp.status, 206);
    assert.equal(await resp.text(), "ud");
  }
});
