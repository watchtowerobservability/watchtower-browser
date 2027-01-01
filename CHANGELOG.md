# Changelog

## 0.8.2
- Inside a Tauri webview the session id is the native one (`window.__WATCHTOWER_NATIVE__.sessionId`, set by `tauri-plugin-watchtower`), so a JS error and the native crash around it share one session. Without the plugin nothing changes.

## 0.8.1 (2026-12-17)
- Logger `once` / `throttle` now hold per session, not per page: after consent the keys (names and window ends only) live in sessionStorage `wt.log` (declared in `storage.json`), state gathered before consent is kept in memory and merged in, a new session starts clean, `revokeConsent()` removes the key.

## 0.8.0 (2026-12-17)

- `client.logger(name)`: the Node SDK's logger API. `log.info(msg, attrs)` and `log.info(attrs, msg)` give the same record; an Error passed as the message, the attrs or any top-level attr value becomes OTel `exception.type` / `exception.message` / `exception.stacktrace`, causes as `exception.cause.*` (3 levels), own props like `code` / `status` as `exception.<prop>` (secret-like names dropped). Levels `trace` … `fatal`, `child(attrs)`, `once(key, …)` and `throttle(key, '24h', …)` (first in full, then one record per window with `repeat.count`) per page, `sample(rate, …)` with `sample.rate`. Records carry `logger.name` and go through `log` (consent, exclusions, remote kill switch, `lucida.*` and session stamping unchanged).

- Script build (`wt.min.js`) starts itself from its own tag: `data-publishable-key`, `data-service` (default the hostname), `data-endpoint` (default the script's origin), `data-environment`, and `data-consent="cookiemunch"` (wait for Cookie Munch consent) or `"pending"` (wait for `Watchtower.grantConsent()`). A page needs no code.
- `window.Watchtower.grantConsent()` / `revokeConsent()` reach the client `init` started (called before `init`, they apply when it runs).
- Hosted, pinned copies: every release at `https://edge.watchtowerops.net/v<version>/wt.min.js` (immutable, CORS), with its SRI hash at `/v<version>/wt.min.js.sri`; the build writes `dist/wt.min.js.sri`. Use these instead of a third-party CDN.

## 0.7.1 (2026-12-14)

- The source map upload plugins stop at the first quota refusal (HTTP 413 `quota_exceeded`) instead of sending every remaining map.

## 0.7.0 (2026-11-25)

- New `init({ excludePaths })`: pages the SDK must never observe. A list of path patterns (`/alice` exact, `/:username` one segment, a final `*` the rest, e.g. `/l/*`), or `{ paths?, hosts?, match? }` for custom domains (`hosts`, bare hostnames) and a predicate `match(url: URL)`; a throwing predicate excludes. On a client-side navigation into an excluded page (`pushState`, `replaceState`, back/forward, the Next route hook) the client tears down all capture (errors, spans, vitals, replay, resource timing, console and network breadcrumbs), drops every buffered and queued event (memory, offline store, replay chunks, logs, timers) and sends nothing (no unload or visibility flush, no config request); leaving builds a new client on the same session id, re-applying `setUser`/`setAttribute`. A page that loads on an excluded path never starts the client. Calls made while excluded are dropped, not held. See the README for the exact matcher rules.
- The client uses the `release` of `/v1/rum/config` (the Next.js tunnel adds the server's `WT_RELEASE`) when `init` has no `release` and none is found on the page; an explicit option always wins. Events carry it because the transport starts only after the config answered; log records sent before that carry none.
- Replay: `handle.stop(true)` discards unsent chunks instead of flushing them (used by the exclusion and by `revokeConsent()`, which no longer flushes replay on the way out).
- Fix: probe polling stops with the client (its timer was never cleared).
- README: spans go to `endpoint` without `otlpEndpoint` (since 0.5.8); calls held by `consent: "pending"` replay with their original timestamps.

## 0.6.2 (2026-11-23)

- The npm package no longer ships source maps (`.map` files and their `sourceMappingURL` comments). They pointed at minified SDK internals and made up most of the download; your own app's source maps are unaffected.

## 0.6.1 (2026-11-23)

- Fix: the type declarations now resolve under `moduleResolution: "node16"` / `"nodenext"` (relative imports carry `.js`; before, every import from the package was TS2834/TS2835). The declaration build runs with NodeNext so this cannot regress.

## 0.6.0 (2026-11-19)

- New `@watchtowerobservability/browser/errors` entry (`dist/errors.js`, under 2.5 KB gzipped): `initErrors({ endpoint, publishableKey, release?, environment?, service?, maxEvents = 50 })` and `captureError(err)`. It needs no consent: no cookies, no localStorage or sessionStorage, no session or user id, nothing queued. Each error (message, type, parsed stack frames, page URL without query, release, capture-time timestamp) is one `fetch` POST (`keepalive`, `text/plain`, key in `?k=`, so no CORS preflight). At most `maxEvents` per page; identical message+stack is sent once. When the full client starts later (after `grantConsent()`), it takes over: the entry removes its listeners and forwards `captureError` to the full client, so nothing is reported twice.
- Fix: with `consent: "pending"`, calls held until `grantConsent()` keep the timestamp of the original call instead of the replay time (events and logs).
- A request refused with 403 `origin_not_allowed` (`/v1/rum/config`, `/v1/rum/events`) now logs one console warning per page load, even without `debug`, naming the origin and saying to add it to the publishable key's origins or enable `allow_localhost` for development.
- Fix: the build now emits `dist/lite.d.ts` (the `./lite` types target was missing from the tarball). Every `types` target in `exports` is produced by the build.
- Fix: `./vite-plugin`, `./rollup-plugin` and `./webpack-plugin` ship `.d.ts` (`dist/plugins/*.d.ts`) and a `types` condition; no more TS7016.
- `urlScrubbing` accepts `{ preset: "strict" | "pii" | "off", allow?, deny? }`: a preset plus your own rules. The old forms still work.
- Bundler plugins: source map uploads retry up to 4 times on 429, 5xx and network errors (exponential backoff, `Retry-After` honoured), at most 4 uploads in flight. Behaviour change: `failOnError` now defaults to false everywhere (it was true when `$CI` was set); a failed upload logs a warning. For maps written by later build steps use `wtctl sourcemaps upload`.

## 0.5.8 (2026-11-16)

- Fix: `propagateTo` without `otlpEndpoint` injected no `traceparent` (tracing was off). It now sends spans to `endpoint` (the edge, or your tunnel), which accepts `/v1/traces` for publishable keys. `otlpEndpoint` still wins when set. If no endpoint is usable, one console warning explains.
- Behaviour change: requests to `propagateTo` origins no longer carry W3C `baggage` (it leaked `lucida.session_id` and broke CORS preflights that allow only `traceparent`/`tracestate`). Only `traceparent` is sent. New opt-in `propagateBaggage: true` restores the Lucida session baggage.

## 0.5.7 (2026-11-16)

- Spans the endpoint refuses (HTTP 401, 403 or 404 on `/v1/traces`) now log one console warning per page load naming the URL and status, instead of being dropped silently. The edge now serves `POST /v1/traces` for publishable keys, so the `tunnelHandler` setup delivers spans.

## 0.5.6 (2026-11-15)

- Behaviour change (privacy): with `userActions` on, an action with no `data-wt-action` is named by a text-free selector (tag, id, up to 3 classes, `data-testid`, or `name`), never by the element's text, which could hold names and emails on admin screens. New option `actionNameFromText: true` restores text names (<= 128 chars). `data-wt-action` still wins.
- New `@watchtowerobservability/browser/lite` entry (`dist/lite.js`): `init` and the same API, with no references to the replay, assist, feedback or probes chunks. Use it in single-file builds (Vite inlining dynamic imports) to avoid pulling replay (about 65 KB gzipped); those options are no-ops there.
- `cookieMunchConsent` is exported from the main entry and so is on the `wt.min.js` global (`Watchtower.cookieMunchConsent(client)`); it was only in the ESM `/consent` entry.
- The `/beacon` entry and `consent: "granted" | "pending" | "denied"` shipped in 0.5.5 (see below).
- Browser logs survive failures: a 429 or 5xx retries with backoff (honouring `Retry-After`), a network failure parks the batch in IndexedDB until the next successful send. Other 4xx responses still drop the batch and warn once.
- Opt-in `storage` option: slow or failed IndexedDB, Cache Storage and localStorage operations as `db` events (main-thread work flagged `db.main_thread`), quota and per-store sizes as `storage` events. Lazy chunk; the core bundle does not grow.
- `@watchtowerobservability/browser/storage`: `instrumentSqlJs(db)` and `instrumentWaSqlite(sqlite3)` (operation and table only, never statement text).

## 0.5.5 (2026-11-15)

- Privacy: `revokeConsent()` now aborts in-flight event and log sends, makes the transport and log shipper inert (a send that fails after the revoke is not parked offline, the offline restore is skipped), and deletes the `wt-offline` and `wt-offline-logs` IndexedDB databases with `indexedDB.deleteDatabase` instead of only emptying them (also when consent was still pending). No fetch or `sendBeacon` happens after the revoke, including on `pagehide` / `visibilitychange`.
- `consent: "pending"` now holds up to 100 data calls (`captureError`, `event`, `measure`, `log`, `flag`, `setUser`, `setAttribute`, `setView`) in memory and replays them on `grantConsent()`; `revokeConsent()` drops them. Before, calls made while pending were dropped.
- `urlScrubbing` also takes the presets `"strict"` (= `true`), `"pii"` (adds emails, phone numbers, card numbers, IPv4 in path segments) and `"off"` (= `false`), named like the node SDK's `redact`.
- README documents the `propagateTo` contract (`traceparent`, `baggage` only with a Lucida session, never `tracestate`; the target's `Access-Control-Allow-Headers`).
- New `@watchtowerobservability/browser/beacon` entry (`dist/beacon.js`, `dist/beacon.min.js`, about 1.5 KB gzipped): LCP, CLS, INP (approximated) and up to 10 errors, one `sendBeacon` when the page is hidden. See the README. `init()` returns `{ grantConsent, revokeConsent }` and takes `consent: "granted" | "pending" | "denied"` (default `granted`): unless granted nothing is sent.
- `persistAnonId: true` is now implemented: an anonymous UUID in `localStorage` (`wt.anon`, sent as the `wt.anon_id` attribute), removed by `revokeConsent()`. Default stays off. Declared in the storage declaration.
- The build now empties `dist/` first; older builds left stale hashed chunks (`instrument/tracing-*.js`, `web-vitals.attribution-*.js`) that were published (about 81 KB each).
- `package.json` declares `"license": "Apache-2.0"`.

## 0.5.4

- The build writes `dist/manifest.json`: every `.js` file a self-hoster must serve (path, bytes, sha256, SRI `sha384-` integrity) plus the package version. Generated over the real dist output.
- `dist/storage.json` (and `storageDeclaration` from `src/storage-declaration.ts`): machine-readable list of every client-side storage item the SDK writes. No cookies.
- A lazy chunk that fails to load (404, or HTML served by an SPA fallback) logs one `console.error` naming the chunk and base URL and pointing at `manifest.json`. Public methods still never throw.

## 0.5.3

- URL scrubbing is narrower: only secret-looking path segments are redacted (UUIDs, hex runs >= 16, JWTs, digit runs >= 16, random-looking tokens >= 16 chars mixing letters and digits). Hosts are never touched; readable words, kebab/snake slugs, short ids (`/config/a1b2c3d4`) and file names stay. Behaviour change: 10 to 15 character ids that used to be redacted now show, and 24+ character words without a digit are no longer redacted. Same rule as the node SDK and the gateway; `urlScrubbing.allow` / `.deny` still override.

## 0.5.2

- URL scrubbing no longer redacts readable kebab slugs (lowercase words joined by hyphens, e.g. `/gallery/legal-consultation-intake`); `Xk29dLq0aPz7Xk29dLq0aPz7` is still redacted. New `urlScrubbing: { allow?: RegExp[], deny?: RegExp[] }` (tested per path segment; deny wins, then allow, then the defaults). `false` still turns scrubbing off.
- `init({ lucida })` also takes a getter `() => client | undefined`, resolved each time ids are needed, so the client can load after init.

## 0.5.1

- **Fix: router adapters had no effect in 0.5.0** (`useNextRouteTracking` and the React, Vue, Angular and Svelte adapters). The adapters and the instrumentation ship as separate bundles, each with its own copy of the route state, so the route the adapter set never reached view names; views stayed concrete URLs (`/gallery/contact`). The route now lives on one shared global. Upgrade to get `/gallery/:typeId`.
- Lucida distinct id: `init({ lucida })` / `globalThis.lucida` with `getDistinctId()` now also stamps `lucida.distinct_id` (like `lucida.session_id`; `setAttribute("lucida.distinct_id", id)` wins). Watchtower builds Lucida person links from it.

## 0.5.0

- Event hooks: `client.on("error", cb)` and `client.on("vital", cb)` return an unsubscribe function. `error` gets `{event_id, trace_id?, fingerprint?, message (300 chars), type?, handled, url (no query), ts}` for every captured error (`captureError` is `handled: true`; `window.onerror` and unhandled rejections are `false`); `event_id` is the RUM event `id` ingest stores. `vital` gets `{name, value, rating, navigation_id, url, final}` once per vital per page view, when the page is hidden. Callbacks never throw into the host. Feature-detect with `typeof client.on === "function"` or this version.
- `exposeGlobal: true | "<name>"`: sets `globalThis[name]` (default `watchtower`) and dispatches `watchtower:ready` on window. On by default in the script build (`wt.min.js`), off for npm/ESM.
- Lucida session id: `setAttribute("lucida.session_id", id)` (or `init({ lucida })`) now also stamps error events, logs and spans as `lucida.session_id`, besides the batch attrs, and is sent as W3C baggage `lucida.session_id=<id>` on requests that get a `traceparent` (`propagateTo`).

## 0.4.0

- URL scrubbing is on by default: reported URLs (page, referrer, view/nav/resource/vital `url`, fetch/XHR `http.url`/`url.full`/`url.path`, `url.query` removed) lose query and fragment, and secret-looking path segments (UUIDs, >= 24 chars, >= 10 chars with a letter and a digit) become `:redacted`. Stack-frame script URLs lose only their query. `urlScrubbing: false` opts out.
- Router adapters: with `useNextRouteTracking` (or any adapter) the first page load and client navigations report the route pattern (`/gallery/:typeId`), not the concrete path. Views and navs wait for the adapter's `setRoute` (max 300 ms, or page hide); the first view without an adapter is also delayed by up to 300 ms.
- A relative same-origin `endpoint` (`/api/wt`, a first-party tunnel) works for logs and traces too and is never instrumented as app traffic. README documents the tunnel (`tunnelHandler` in `@watchtowerobservability/node/next`) and a full Next.js CSP.
- `@watchtowerobservability/browser/consent`: `cookieMunchConsent(wt, { rum, replay })`.
- `init({ lucida })`: a client with `getSessionId()`, used before `globalThis.lucida`.
- `grantConsent()` is documented and tested as idempotent.

## 0.3.0

- Lazy chunks load through static imports by default, so webpack 5 / Next 15 build without the "Critical dependency" warning and send events; an explicit `*Url` option or the IIFE build still loads by URL (`webpackIgnore`).
- Types ship (`dist/*.d.ts`, `types` conditions in `exports`); `./package.json` is exported.
- `SDK.version` follows package.json. The "Uncaught " prefix no longer doubles up in error titles.

## 0.1.0

- Initial public release.
