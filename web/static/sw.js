/* Moosic service worker — app shell + offline audio cache (Range-aware).
 *
 * - App shell: network-first; static assets: stale-while-revalidate.
 * - Covers: revalidate online; use Cache Storage as an offline fallback.
 * - Audio: explicit "save offline" caches the full MP3; playback Range
 *   requests are served as 206 slices from that cache. Opportunistic caching
 *   only happens for full (non-Range) audio fetches. New writes are capped at
 *   MAX_AUDIO; previous live entries remain readable as a fallback.
 */
const VERSION = "v43-whole-listen-score";
const SHELL = `moosic-shell-${VERSION}`;
const STATIC_CACHE = `moosic-static-${VERSION}`;
// Audio is a durable cache, independent of the app shell. Reuse GitHub's
// existing cache in place and keep the previous live cache as a read fallback.
const AUDIO = "moosic-audio-v5-nav-history-audio";
const LIVE_AUDIO = "moosic-audio-v11-admin";
const AUDIO_CACHES = [AUDIO, LIVE_AUDIO];
const COVERS = `moosic-covers-${VERSION}`;
const MAX_AUDIO = 60;

const scopeURL = new URL(self.registration.scope);
const abs = (p) => new URL(p, scopeURL).href;
const SHELL_URLS = [
  "./", "manifest.webmanifest", "apple-touch-icon.png", "favicon.svg",
  "favicon-32.png", "static/icon-512.png",
];
// These cache keys must match the asset URLs in index.html.
const STATIC_URLS = [
  "static/style.css?v=20261223-inline-score-flush-mosaic", "static/mosaic.js?v=20261223-inline-score-flush-mosaic",
  "static/app.js?v=20261223-whole-listen-score",
  "favicon.gif?v=20261106b", "static/icon-192.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    await Promise.all([[SHELL, SHELL_URLS], [STATIC_CACHE, STATIC_URLS]].map(async ([name, urls]) => {
      const cache = await caches.open(name);
      await Promise.all(urls.map(async (p) => {
        try {
          const r = await fetch(abs(p), { cache: "reload" });
          if (r.ok) await cache.put(abs(p), r);
        } catch (_) { /* offline install: best effort */ }
      }));
    }));
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL, STATIC_CACHE, COVERS, ...AUDIO_CACHES]);
    // Cache Storage is origin-scoped (other Funnel apps share it); only clean
    // up this app's old caches.
    for (const key of await caches.keys()) {
      if (key.startsWith("moosic-") && !keep.has(key)) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

const isAudio = (u) => u.pathname.includes("/api/stream/");
const isCover = (u) => u.pathname.startsWith(`${scopeURL.pathname}api/cover/`);
const isStatic = (u) => u.pathname.includes("/static/")
  || /\/(favicon|manifest|apple-touch|icon-\d+)/.test(u.pathname);

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== scopeURL.origin) return;

  if (req.mode === "navigate") { event.respondWith(networkFirst(req)); return; }
  if (isAudio(url)) { event.respondWith(audioHandler(req)); return; }
  if (req.method === "GET" && isCover(url)) { event.respondWith(coverHandler(event)); return; }
  if (isStatic(url)) { event.respondWith(staleWhileRevalidate(req, STATIC_CACHE)); return; }
});

async function networkFirst(req) {
  try {
    const resp = await fetch(req);
    const cache = await caches.open(SHELL);
    if (resp.ok) cache.put(abs("./"), resp.clone());
    return resp;
  } catch (_) {
    const hit = await caches.match(abs("./"));
    return hit || new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } });
  }
}

async function coverHandler(event) {
  const req = event.request;
  let resp;
  try {
    // Match the cover API's Cache-Control: no-cache, including for older HTTP
    // cache entries. Browser validators still apply to these stable URLs.
    resp = await fetch(req, { cache: "no-cache" });
  } catch (_) {
    const hit = await caches.match(req, { cacheName: COVERS });
    return hit || new Response(null, { status: 504 });
  }
  if (resp.status === 200) {
    const copy = resp.clone();
    event.waitUntil(caches.open(COVERS).then((cache) => cache.put(req, copy))
      .catch(() => { /* the online response still works */ }));
  }
  return resp;
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const network = fetch(req)
    .then((resp) => { if (resp.ok) cache.put(req, resp.clone()); return resp; })
    .catch(() => null);
  return hit || (await network) || new Response("", { status: 504 });
}

function parseRange(header, size) {
  if (!header) return null;
  const m = /bytes=(\d*)-(\d*)/.exec(header);
  if (!m) return null;
  let start = m[1] === "" ? null : parseInt(m[1], 10);
  let end = m[2] === "" ? null : parseInt(m[2], 10);
  if (start === null && end === null) return null;
  if (start === null) { start = Math.max(0, size - end); end = size - 1; }
  else if (end === null || end >= size) end = size - 1;
  if (start > end || start >= size) return { invalid: true };
  return { start, end };
}

async function audioHandler(req) {
  const cache = await caches.open(AUDIO);
  // Include the query: original and each leveled revision have different bytes.
  const cachedResp = await cache.match(req.url) || await caches.match(req.url, { cacheName: LIVE_AUDIO });
  const rangeHeader = req.headers.get("range");

  if (cachedResp) {
    const buf = await cachedResp.arrayBuffer();
    const total = buf.byteLength;
    const headers = {
      "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "no-store",
    };
    const range = parseRange(rangeHeader, total);
    if (!range) {
      return new Response(buf, { status: 200, headers: { ...headers, "Content-Length": String(total) } });
    }
    if (range.invalid) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
    const slice = buf.slice(range.start, range.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${range.start}-${range.end}/${total}`,
        "Content-Length": String(slice.byteLength),
      },
    });
  }

  // Not cached. Range requests are streamed straight from the network (partial
  // responses can't be stored); a full fetch is cached opportunistically.
  if (rangeHeader) return fetch(req);
  const resp = await fetch(req);
  if (resp.status === 200) {
    try { await storeAudio(req.url, resp.clone()); } catch (_) { /* playback still works */ }
  }
  return resp;
}

async function trim(cacheName, max) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

async function storeAudio(url, resp) {
  const cache = await caches.open(AUDIO);
  await cache.put(url, resp);
  await deleteCachedUrls([LIVE_AUDIO], [url]);
  await trim(AUDIO, MAX_AUDIO);
}

async function deleteCachedUrls(names, urls, options) {
  for (const name of names) {
    if (!await caches.has(name)) continue;
    const cache = await caches.open(name);
    for (const url of urls) await cache.delete(url, options);
  }
}

self.addEventListener("message", (event) => {
  const data = event.data || {};
  const reply = (msg) => { try { event.source && event.source.postMessage(msg); } catch (_) {} };

  if (data.type === "CACHE_TRACK") {
    event.waitUntil((async () => {
      try {
        const resp = await fetch(data.url);
        const ok = resp.ok && resp.status === 200;
        if (ok) {
          await storeAudio(data.url, resp);
        }
        reply({ type: "CACHED", id: data.id, reqId: data.reqId, ok });
      } catch (_) {
        reply({ type: "CACHED", id: data.id, reqId: data.reqId, ok: false });
      }
    })());
  } else if (data.type === "UNCACHE_TRACK") {
    // Remove the original and every leveled revision from both audio caches.
    event.waitUntil(deleteCachedUrls(AUDIO_CACHES, [data.url], { ignoreSearch: true }));
  } else if (data.type === "UNCACHE_URLS") {
    // Evict both audio and cover bytes for URLs whose file changed under the
    // same song id (a wrong-match replacement keeps the id but swaps the MP3
    // and thumbnail). Reply so the page can await the eviction before it
    // reloads the <audio> element / re-renders covers.
    event.waitUntil((async () => {
      const urls = Array.isArray(data.urls) ? data.urls : [];
      await Promise.all([
        deleteCachedUrls(AUDIO_CACHES, urls, { ignoreSearch: true }),
        deleteCachedUrls([COVERS], urls),
      ]);
      reply({ type: "UNCACHED", reqId: data.reqId, ok: true });
    })());
  } else if (data.type === "IS_CACHED") {
    event.waitUntil((async () => {
      const hit = await caches.match(data.url, { cacheName: AUDIO })
        || await caches.match(data.url, { cacheName: LIVE_AUDIO });
      reply({ type: "IS_CACHED", id: data.id, cached: !!hit });
    })());
  } else if (data.type === "CLEAR_AUDIO") {
    event.waitUntil(Promise.all(AUDIO_CACHES.map((name) => caches.delete(name))));
  }
});
