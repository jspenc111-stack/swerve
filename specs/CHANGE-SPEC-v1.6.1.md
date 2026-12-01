# Swerve v1.6.1 — Change spec: offline play on weak connections

> **For Claude Code.** This spec builds on **v1.6.0** (on `main`). Read `CLAUDE.md` and `SPEC.md` first.
>
> - Work on one branch, **`claude/v1.6.1-offline`**, from the latest `main`, and open one pull request into `main`.
> - Set `APP_VERSION` to **`1.6.1`**.
> - Replace `CLAUDE.md` with the updated `CLAUDE.md` that comes with this spec, and copy this file into the repo as `specs/CHANGE-SPEC-v1.6.1.md`.
> - Don't stop to ask questions. Write the PR description in plain language. The owner approves the PR in the GitHub app; don't merge it yourself.
> - **This is urgent:** the game can't start on a weak connection.

---

## The problem

The owner opened the installed app away from good internet. It showed only the full-screen logo (Android's loading screen) and never started.

**Cause:**
- `sw.js` is network-first: it asks the site for each file and only uses the saved copy if the request **fails**.
- With no connection at all, requests fail at once, so the saved copy loads (0.2 s).
- On a **weak or half-working** connection (patchy mobile data, roaming, or hotel Wi-Fi that wants a sign-in), a request doesn't fail. It **hangs**, so the game never loads.

**Reproduced** with a test server that never answers: v1.6.0 was still stuck after 20 s. A fully offline reload loaded fine.

---

## Fix 1 — Time limit on the network (`sw.js`)

Replace `networkFirst` with the version below. It was prototyped against v1.6.0, and all 380 tests passed.

- **Weak connection:** the game was ready in **3.2 s** (previously stuck).
- **Fully offline:** **0.2 s** (unchanged).

**How it works:**
- If a saved copy exists, the network gets `NETWORK_TIMEOUT_MS` (3000 ms) to answer. If it's too slow, the saved copy is used.
- For the next `SLOW_MODE_MS` (30 s), files come straight from the saved copy, so the rest of the game loads at once instead of waiting 3 s per file. The network keeps refreshing the saved copy in the background.
- **Still network-first:** when the connection answers within 3 s, the fresh file is used and saved, so updates still arrive right away.
- If the site answers with an error, the saved copy is used, as before.
- With no saved copy, behave as before (wait for the network).

```js
// A weak or half-working connection can make a request hang for minutes
// instead of failing. So the network gets NETWORK_TIMEOUT_MS to answer; after
// that the saved copy is used, and for SLOW_MODE_MS afterwards the game loads
// straight from the saved copy (still refreshing it in the background).
const NETWORK_TIMEOUT_MS = 3000;
const SLOW_MODE_MS = 30000;
let slowUntil = 0;

async function networkFirst(request, url) {
  const cache = await caches.open(CACHE_NAME);
  const saved = await savedCopy(cache, request, url);
  // 'no-cache' asks the site whether the file changed, skipping stale browser copies.
  const network = fetch(new Request(url.href, { cache: 'no-cache', credentials: 'same-origin' }))
    .then((fresh) => {
      if (fresh.ok && !url.pathname.endsWith('/sw.js')) cache.put(stripSearch(url), fresh.clone());
      return fresh;
    });
  if (saved && Date.now() < slowUntil) {
    network.catch(() => {});          // keep refreshing quietly in the background
    return saved;
  }
  if (saved) {
    const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS, 'timeout'));
    let result;
    try { result = await Promise.race([network, timeout]); } catch (err) { return saved; } // offline
    if (result === 'timeout') {       // weak connection: stop waiting
      slowUntil = Date.now() + SLOW_MODE_MS;
      network.catch(() => {});
      return saved;
    }
    return result.ok ? result : saved; // site error (e.g. 404): keep playing
  }
  return network;                     // nothing saved yet: wait for the network
}
```

Keep `savedCopy` and `stripSearch` as they are, and keep the existing header comment, adding one line about the time limit.

---

## Fix 2 — Ask the phone to keep the saved copy (`main.js`)

Android can clear a web app's saved files when the phone is very low on storage. After the service worker registers, call:

```js
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
```

- This asks the phone to treat Swerve's saved copy as permanent. For an installed app, Android normally agrees without showing anything.
- **No new data is stored.** It only changes how the existing saved copy is treated.

---

## Fix 3 — Make sure the first save actually finishes

- **`install` step:** keep `cache.addAll` (so a half-saved copy is never used), but retry the whole precache once after 2 s if it fails. A brief signal drop during the first download shouldn't leave the phone without an offline copy.
- **`PRECACHE` list:** check it still lists every file in `js/`, `icons/` and the root that the game loads. The app-files test already checks this; keep it passing.

---

## Tests

**Add `tests/offline.test.js`.** Load `sw.js` in Node with small fakes for `self`, `caches` and `fetch`, without a browser, and check:
1. **Normal connection:** a network answer within the time limit is returned and saved.
2. **Hanging connection:** a network request that never resolves returns the saved copy after the time limit.
3. **Slow mode:** after a timeout, the next request returns the saved copy straight away, and the background request still updates the saved copy when it finishes.
4. **Errors:**
   - a network error returns the saved copy;
   - a 404 with a saved copy returns the saved copy;
   - with no saved copy, the network result (or error) passes through.
5. **Never saved:** `sw.js` itself is never saved into the cache.

Use fake timers or a small `NETWORK_TIMEOUT_MS` override so the tests run fast.

**All existing tests pass.**

**If a browser is available**, also repeat the owner's situation: load the game, make every request hang, reload, and confirm the start screen appears within about 4 s. Then do the same fully offline.

---

## Docs

- **`SPEC.md`** (offline section): explain the 3-second time limit and slow mode, the request to keep the saved copy, and the install retry.
- **`README.md`:** one line, "Works offline and on weak connections; open it once online after each update."
- **`CLAUDE.md`:** replace it with the new version.

---

## Manual checklist (put this in the PR description)

1. **With good internet**, open Swerve from the home-screen icon. The start screen shows **v1.6.1**. Wait about 10 seconds.
2. **Airplane mode, with Wi-Fi off:** close Swerve fully and reopen it. It loads almost instantly.
3. **Weak connection** (for example, airplane mode with Wi-Fi on but connected to a network that needs a sign-in, or in a lift or tunnel): reopen it. The start screen appears within about 4 seconds.
4. **Back on good internet:** a later update still arrives as before.

---

## Build order

1. **Fixes:** Fix 1, Fix 2 and Fix 3, plus `tests/offline.test.js`. Set `APP_VERSION` to 1.6.1.
2. **Docs and PR:**
   - `SPEC.md`, `README.md`, the new `CLAUDE.md` and `specs/CHANGE-SPEC-v1.6.1.md`.
   - A privacy check: no new stored data, no network requests beyond the app's own files, the CSP is intact, no personal info.
   - Open the PR with the checklist.
