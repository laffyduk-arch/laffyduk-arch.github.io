// The studio on a phone (issue #6 tracks 145 and 147): the app's helper.
//
// It keeps the app's own files on the phone, so it opens without a
// connection (only the app's files: the work is kept by the app itself, in
// the phone's storage, never here).
//
// And it passes on what the studio's links ask for (track 147, ruling KS-1):
// a download ("Keep a copy of the whole project", an e-book, a Word file), a
// page opened from a link ("Open it ready to print"), or a picture in a
// story. Those don't go through the app's own requests, so the helper hands
// each one to the studio running in the app's open page, and returns its
// answer. Nothing goes to the web host.
const CACHE = "studio-app-v3";
// Only the helper's own older stores are cleared when the app updates. The
// model on your phone is kept by the page in stores of its own ("webllm/…",
// track 160): those are never the helper's to clear (track 163, ruling MK-1).
const OWN = "studio-app-";

// An update is taken whole, or not at all (track T91, ruling KP-4; drafted by a
// build session, for the author's review). The page that names a version's
// files was kept before the files were, so a connection lost in between left
// the app at "Opening Bygmester Studio…" until there was one again. Now every
// file a version needs is kept first, and its page last; until then the
// version before it opens, with everything it had.
const LIST = "/app-files.json";
const PAGE = "/index.html";
const UPDATE_WAIT_MS = 20000;

// A host may answer a file it hasn't yet with a page of its own.
const aPage = (answer) => /text\/html/.test(answer.headers.get("content-type") ?? "");

async function listOf(answer) {
  try {
    const list = await answer.json();
    return Array.isArray(list.needed) ? { needed: list.needed, later: list.later ?? [] } : null;
  } catch {
    return null;
  }
}

// Answers "taken"; "no room", when the files came but the phone couldn't keep
// them; or throws, when one didn't come.
// `keep` holds the helper open for what is brought after the answer.
async function take(page, keep) {
  const cache = await caches.open(CACHE);
  const words = await page.clone().text();
  const listed = await fetch(LIST, { cache: "no-store" });
  const list = listed.ok ? await listOf(listed.clone()) : null;
  const named = [...words.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  // A page that isn't the app's (a host's own "paused" page, a public
  // network's sign-in) is never kept in its place (from the bug hunt).
  if (!list || list.needed.length === 0 || named.length === 0) throw new Error("not the app's page");
  // The page and the list are fetched one after the other: of one version.
  if (!named.every((f) => list.needed.includes(f))) throw new Error("the page and the list are of two versions");
  // A helper from before the list was made kept no list: what it kept stands
  // for one, so a file used before still comes along.
  const before = await cache.match(LIST).then(async (l) => (l && (await listOf(l))) || { needed: [], later: (await cache.keys()).map((k) => new URL(k.url).pathname).filter((f) => f.startsWith("/assets/") && !/webllm/.test(f)) });
  let room = true;
  const bring = async (file) => {
    if (await cache.match(file, { ignoreVary: true })) return;
    const got = await fetch(file);
    if (!got.ok || aPage(got)) throw new Error(`${file}: ${got.status}`);
    await got.clone().arrayBuffer();
    await cache.put(file, got).catch(() => (room = false));
  };
  await Promise.all(list.needed.map(bring));
  if (!room) return "no room";
  // What is fetched when first used comes along too (track T101, WT-6): a
  // manuscript brought in on a phone with no signal needs its reader there.
  // The page doesn't wait for it.
  keep((async () => {
    for (const file of list.later) await bring(file).catch(() => undefined);
  })());
  await cache.put(PAGE, page.clone());
  await cache.put(LIST, listed);
  // What neither this version nor the one before it uses is let go.
  {
    const used = new Set([...list.needed, ...list.later, ...before.needed, ...before.later]);
    for (const kept of await cache.keys()) {
      const file = new URL(kept.url).pathname;
      if (file.startsWith("/assets/") && !/webllm/.test(file) && !used.has(file)) await cache.delete(kept);
    }
  }
  return "taken";
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    (async () => {
      const page = await fetch(PAGE, { cache: "no-store" });
      if (!page.ok) throw new Error(`the app's page: ${page.status}`);
      const after = [];
      await take(page, (p) => after.push(p));
      await Promise.all(after);
      const cache = await caches.open(CACHE);
      await cache.addAll(["/manifest.webmanifest", "/icon.svg"]).catch(() => undefined);
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith(OWN) && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

// The studio answers in the app's open page: the page this request came
// from, or, for a link opened in a new page, the app's page already open.
async function studioPage(event) {
  if (event.clientId) {
    const own = await self.clients.get(event.clientId);
    if (own) return own;
  }
  const open = await self.clients.matchAll({ type: "window", includeUncontrolled: false });
  return open.find((c) => c.id !== event.resultingClientId) ?? null;
}

async function askStudio(event) {
  const req = event.request;
  const page = await studioPage(event);
  if (!page) {
    return new Response(JSON.stringify({ error: "Open the studio first, then try again." }), { status: 503, headers: { "content-type": "application/json" } });
  }
  const headers = {};
  req.headers.forEach((v, k) => (headers[k] = v));
  const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
  const answer = await new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (e) => resolve(e.data);
    page.postMessage({ kind: "studio-request", method: req.method, url: req.url, headers, body }, [channel.port2, ...(body ? [body] : [])]);
    setTimeout(() => resolve({ status: 504, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "The studio didn't answer in time." }) }), 60000);
  });
  return new Response(answer.body, { status: answer.status, headers: answer.headers });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(askStudio(event));
    return;
  }
  if (req.method !== "GET") return;
  // The tutorial's films (track T107, TV-4) are fetched as they are watched, in
  // parts, straight from where they are, and are never kept: they would take
  // the room the writer's work needs.
  if (url.pathname.startsWith("/learn/")) return;
  // A page address opens the app; everything else is the app's own files.
  if (req.mode === "navigate") {
    event.respondWith(openApp(event));
    return;
  }
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      // Named for what it holds, a file of the app never changes under its name.
      const own = url.pathname.startsWith("/assets/");
      const kept = own ? await cache.match(req, { ignoreSearch: true, ignoreVary: true }) : null;
      if (kept) return kept;
      try {
        const fresh = await fetch(req);
        if (fresh.ok && !(own && aPage(fresh))) void cache.put(req, fresh.clone()).catch(() => undefined);
        return fresh;
      } catch {
        return (await cache.match(req)) ?? Response.error();
      }
    })(),
  );
});

async function openApp(event) {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(PAGE);
  let fresh;
  try {
    fresh = await fetch(PAGE, { cache: "no-store" });
  } catch {
    return kept ?? Response.error();
  }
  if (!fresh.ok) return kept ?? fresh;
  if (kept && (await kept.clone().text()) === (await fresh.clone().text())) return kept;
  const after = [];
  const taking = take(fresh.clone(), (p) => after.push(p));
  // Given longer in the background than the writer is kept waiting.
  event.waitUntil(taking.then(() => Promise.all(after)).catch(() => undefined));
  if (!kept) return taking.then(() => fresh, () => fresh);
  const late = new Promise((r) => setTimeout(() => r("late"), UPDATE_WAIT_MS));
  const how = await Promise.race([taking, late]).catch(() => "cut off");
  return how === "taken" || how === "no room" ? fresh : kept;
}
