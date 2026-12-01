// Checks the service worker (sw.js) on good, weak and missing connections.
// sw.js runs in Node with small fakes for `self`, `caches` and `fetch`.
// The time limits are shrunk so the tests run fast.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = readFileSync(join(root, 'sw.js'), 'utf8');
const ORIGIN = 'https://example.test';
const BASE = `${ORIGIN}/swerve/`;

const TIMEOUT = 40;   // stands in for NETWORK_TIMEOUT_MS (3000)
const SLOW = 400;     // stands in for SLOW_MODE_MS (30000)
const RETRY = 20;     // stands in for PRECACHE_RETRY_MS (2000)

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function shrink(src) {
  const out = src
    .replace(/const NETWORK_TIMEOUT_MS = \d+;/, `const NETWORK_TIMEOUT_MS = ${TIMEOUT};`)
    .replace(/const SLOW_MODE_MS = \d+;/, `const SLOW_MODE_MS = ${SLOW};`)
    .replace(/const PRECACHE_RETRY_MS = \d+;/, `const PRECACHE_RETRY_MS = ${RETRY};`);
  assert.ok(out.includes(`NETWORK_TIMEOUT_MS = ${TIMEOUT}`), 'sw.js has NETWORK_TIMEOUT_MS');
  assert.ok(out.includes(`SLOW_MODE_MS = ${SLOW}`), 'sw.js has SLOW_MODE_MS');
  assert.ok(out.includes(`PRECACHE_RETRY_MS = ${RETRY}`), 'sw.js has PRECACHE_RETRY_MS');
  return out;
}

const keyOf = (r) => new URL(typeof r === 'string' ? r : r.url, BASE).href;

// Load a fresh copy of sw.js. `net(url)` decides what each network request does.
function loadSw(net) {
  const store = new Map();
  const cache = {
    async match(r) { return store.has(keyOf(r)) ? store.get(keyOf(r)).clone() : undefined; },
    async put(r, res) { store.set(keyOf(r), res); },
    async addAll(reqs) {
      const got = [];
      for (const r of reqs) {
        const res = await fetchFn(r);
        if (!res.ok) throw new TypeError('bad status');
        got.push([keyOf(r), res]);
      }
      for (const [k, v] of got) store.set(k, v); // all or nothing
    },
  };
  const caches = {
    async open() { return cache; },
    async keys() { return []; },
    async delete() { return true; },
  };
  const fetchCalls = [];
  const fetchFn = (r) => { fetchCalls.push(keyOf(r)); return net(keyOf(r)); };
  const listeners = {};
  const self = {
    location: { href: `${BASE}sw.js?v=test`, origin: ORIGIN },
    addEventListener(type, fn) { listeners[type] = fn; },
    skipWaiting() { self.skipped = true; return Promise.resolve(); },
    clients: { claim: () => Promise.resolve() },
  };
  // In a real service worker, relative URLs resolve against the worker's address.
  class SwRequest extends Request {
    constructor(input, init) { super(typeof input === 'string' ? new URL(input, BASE).href : input, init); }
  }
  const ctx = vm.createContext({
    self, caches, fetch: fetchFn, Request: SwRequest, Response, URL, Promise, setTimeout, clearTimeout, Date, console,
  });
  vm.runInContext(shrink(SOURCE), ctx);

  function get(path, mode = 'no-cors') {
    let responded;
    listeners.fetch({
      request: { method: 'GET', url: new URL(path, BASE).href, mode },
      respondWith(p) { responded = p; },
    });
    return responded;
  }
  function install() {
    let done;
    listeners.install({ waitUntil(p) { done = p; } });
    return done;
  }
  const save = (path, body) => store.set(new URL(path, BASE).href, new Response(body));
  const savedText = async (path) => {
    const r = store.get(new URL(path, BASE).href);
    return r ? r.clone().text() : undefined;
  };
  return { get, install, save, savedText, store, self, fetchCalls };
}

const ok = (body) => Promise.resolve(new Response(body, { status: 200 }));
const hang = () => new Promise(() => {});

test('normal connection: a quick network answer is used and saved', async () => {
  const sw = loadSw(() => ok('fresh'));
  sw.save('js/game.js', 'old');
  const res = await sw.get('js/game.js');
  assert.equal(await res.text(), 'fresh');
  await wait(5);
  assert.equal(await sw.savedText('js/game.js'), 'fresh');
});

test('hanging connection: the saved copy is used after the time limit', async () => {
  const sw = loadSw(hang);
  sw.save('js/game.js', 'saved');
  const t0 = Date.now();
  const res = await sw.get('js/game.js');
  const took = Date.now() - t0;
  assert.equal(await res.text(), 'saved');
  assert.ok(took >= TIMEOUT - 5 && took < TIMEOUT + 200, `took ${took} ms`);
});

test('hanging connection on the page itself: the saved start page is used', async () => {
  const sw = loadSw(hang);
  sw.save('./', '<html>saved</html>');
  const res = await sw.get('?debug=1', 'navigate');
  assert.equal(await res.text(), '<html>saved</html>');
});

test('slow mode: after a timeout, saved copies come at once and still refresh in the background', async () => {
  let release;
  const slowNet = new Promise((r) => { release = r; });
  let first = true;
  const sw = loadSw(() => {
    if (first) { first = false; return hang(); }
    return slowNet;
  });
  sw.save('index.html', 'page');
  sw.save('js/main.js', 'old main');
  await sw.get('index.html'); // times out, turns on slow mode

  const t0 = Date.now();
  const res = await sw.get('js/main.js');
  assert.ok(Date.now() - t0 < TIMEOUT / 2, 'answered straight away');
  assert.equal(await res.text(), 'old main');
  assert.ok(sw.fetchCalls.includes(new URL('js/main.js', BASE).href), 'still asked the network');

  release(new Response('new main', { status: 200 }));
  await wait(5);
  assert.equal(await sw.savedText('js/main.js'), 'new main', 'background answer updated the saved copy');
});

test('slow mode ends: the network is tried normally again', async () => {
  let hanging = true;
  const sw = loadSw(() => (hanging ? hang() : ok('fresh')));
  sw.save('index.html', 'page');
  await sw.get('index.html');
  hanging = false;
  await wait(SLOW + 20);
  const res = await sw.get('index.html');
  assert.equal(await res.text(), 'fresh');
});

test('network error: the saved copy is used', async () => {
  const sw = loadSw(() => Promise.reject(new TypeError('offline')));
  sw.save('js/game.js', 'saved');
  const t0 = Date.now();
  const res = await sw.get('js/game.js');
  assert.equal(await res.text(), 'saved');
  assert.ok(Date.now() - t0 < TIMEOUT, 'fully offline loads without waiting');
});

test('site error (404) with a saved copy: the saved copy is used', async () => {
  const sw = loadSw(() => Promise.resolve(new Response('nope', { status: 404 })));
  sw.save('js/game.js', 'saved');
  const res = await sw.get('js/game.js');
  assert.equal(await res.text(), 'saved');
  assert.equal(await sw.savedText('js/game.js'), 'saved', 'the error page is not saved');
});

test('nothing saved: the network result or error passes through', async () => {
  const sw404 = loadSw(() => Promise.resolve(new Response('nope', { status: 404 })));
  const res = await sw404.get('js/new.js');
  assert.equal(res.status, 404);

  const swOff = loadSw(() => Promise.reject(new TypeError('offline')));
  await assert.rejects(swOff.get('js/new.js'), TypeError);

  const swSlow = loadSw(async () => { await wait(TIMEOUT * 2); return new Response('late'); });
  const late = await swSlow.get('js/new.js');
  assert.equal(await late.text(), 'late', 'waits past the limit when there is no saved copy');
});

test('sw.js itself is never saved', async () => {
  const sw = loadSw(() => ok('worker code'));
  await sw.get('sw.js?v=1.6.1');
  await wait(5);
  assert.equal(await sw.savedText('sw.js'), undefined);
  assert.equal(await sw.savedText('sw.js?v=1.6.1'), undefined);
});

test('install: saves every file, retrying once after a brief failure', async () => {
  let failures = 1;
  const sw = loadSw(() => {
    if (failures > 0) { failures--; return Promise.reject(new TypeError('signal drop')); }
    return ok('file');
  });
  await sw.install();
  assert.ok(sw.self.skipped, 'install finished');
  assert.equal(await sw.savedText('js/main.js'), 'file');
  assert.equal(await sw.savedText('index.html'), 'file');
});

test('install: two failures leave nothing half-saved', async () => {
  const sw = loadSw(() => Promise.reject(new TypeError('no signal')));
  await assert.rejects(sw.install(), /no signal/);
  assert.equal(sw.store.size, 0);
});
