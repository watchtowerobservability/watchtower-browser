import {
  DEFAULT_REMOTE,
  SDK,
  defaultRelease,
  type Attrs,
  type RemoteConfig,
  type RumEventV1,
  type WatchtowerConfig,
  type WtErrorEvent,
  type WtVital,
} from "./config.js";
import { clock, hashUserId, nowMs, rand, uuid } from "./ids.js";
import { excluder } from "./exclude.js";
import { lucidaAttrs } from "./lucida.js";
import { scrubUrl, setUrlScrubbing, stripQuery } from "./scrub.js";
import { posthogAttrs, registerSession } from "./posthog.js";
import type { Uninstall } from "./instrument/ctx.js";
import { makeFlagRecorder } from "./instrument/flags.js";
import { makeJourney, type Journey } from "./instrument/journeys.js";
import { fetchRemoteConfig } from "./remote_config.js";
import type { ReplayHandle } from "./replay/index.js";
import type { MaskLevel } from "./replay/config.js";
import { LogShipper, type LogLevel } from "./logs.js";
import { makeLogger, persistLogState, type Logger, type Level } from "./logger.js";
import { chunkFailed } from "./chunk-error.js";
import { deleteOfflineDbs, idbStore } from "./queue.js";
import { Session } from "./session.js";
import { Transport, type Envelope } from "./transport.js";

export type { WtErrorEvent, WtVital } from "./config.js";
export type { RumEventV1, WatchtowerConfig, ExcludePaths, ReplayConfig, FlagAdapter, StorageConfig } from "./config.js";

export type { Journey };
export type { Logger, Level } from "./logger.js";
export { errorAttrs } from "./logger.js";
export type { Feedback, FeedbackWidgetOptions } from "./feedback.js";
export { cookieMunchConsent } from "./consent.js"; // on the `wt.min.js` global too
export { growthBookAdapter, launchDarklyAdapter, openFeatureHook } from "./instrument/flags.js";

export interface WatchtowerClient {
  captureError(err: unknown, ctx?: Attrs): void;
  setUser(u: { id?: string }): void;
  setAttribute(k: string, v: string | number | boolean): void;
  journey(name: string): Journey;
  flag(key: string, value: unknown): void;
  /** A log record (level default info) with the session id. */
  log(message: string, o?: { level?: Level; attrs?: Attrs }): void;
  /** Named logger (`logger.name`), the Node SDK's API: both arg orders, Errors to `exception.*`, child, once, throttle, sample. */
  logger(name: string): Logger;
  /** Report a view by name, for apps whose routes do not map to URLs. */
  setView(name: string): void;
  /** Stop sending events and logs until `unpause`; the instruments stay installed. */
  pause(): void;
  unpause(): void;
  /** A numeric measurement, sent as vital `custom.<name>`. */
  measure(name: string, value: number, attrs?: Attrs): void;
  /** A named custom event. */
  event(name: string, attrs?: Attrs): void;
  /** Dynamic probe point: `vars` runs only while an active probe targets `name` (needs `probes.key`). */
  probe(name: string, vars: () => Record<string, unknown>): void;
  /** Hooks, fired after the SDK's own capture; a throwing callback is swallowed. Returns an unsubscribe function. */
  on(event: "error", cb: (e: WtErrorEvent) => void): () => void;
  on(event: "vital", cb: (v: WtVital) => void): () => void;
  stop(): void;
  replay: { start(): void; stop(): void; flush(): Promise<void> };
  sessionId(): string;
  /** Send user feedback, linked to the last captured error, the session and its replay (ERR-014). */
  feedback(f: import("./feedback.js").Feedback): Promise<boolean>;
  /** Add the opt-in feedback button and dialog; with `openOnError` it also asks after an error. */
  feedbackWidget(o?: import("./feedback.js").FeedbackWidgetOptions): void;
  shutdown(): Promise<void>;
  /** Start the SDK after `init({ consent: "pending" })`; a no-op while already running. */
  grantConsent(): void;
  /** Stop, drop queued events and logs, and clear `wt.session`; `grantConsent()` starts afresh. */
  revokeConsent(): void;
}

declare const __WT_IIFE__: boolean;
/** A lazy chunk. An explicit URL (or the script-tag IIFE build, which has no bundler) loads by URL,
 * with `webpackIgnore`/`@vite-ignore` so bundlers leave the expression alone; otherwise the static
 * `stat()` import lets webpack, Next and Vite split and resolve the chunk themselves. */
function chunk<T>(url: string | undefined, rel: string, stat: () => Promise<T>): Promise<T> {
  const bad = (base: string) => (e: unknown): never => chunkFailed(url ?? rel, base, e);
  if (url) return ((__WT_IIFE__ ? import(/* @vite-ignore */ url) : import("./load-url.js").then((m) => m.loadUrl(url))) as Promise<T>).catch(bad(url));
  if (__WT_IIFE__) {
    const href = new URL(rel, import.meta.url).href;
    return (import(/* webpackIgnore: true */ /* @vite-ignore */ href) as Promise<T>).catch(bad(new URL(".", href).href));
  }
  return stat().catch(bad("the bundler's public path"));
}

const noop = (): void => undefined;
const NOOP_CLIENT: WatchtowerClient = {
  captureError: noop,
  setUser: noop,
  setAttribute: noop,
  journey: () => ({ step: noop, fail: noop }),
  flag: noop,
  log: noop,
  logger: (name: string) => makeLogger(name, noop),
  setView: noop,
  pause: noop,
  unpause: noop,
  measure: noop,
  event: noop,
  probe: noop,
  on: () => noop,
  stop: noop,
  replay: { start: noop, stop: noop, flush: () => Promise.resolve() },
  sessionId: () => "",
  feedback: () => Promise.resolve(false),
  feedbackWidget: noop,
  shutdown: () => Promise.resolve(),
  grantConsent: noop,
  revokeConsent: noop,
};

/** Every public method swallows its own errors: the SDK never throws into the host app. */
function safe<A extends unknown[], R>(fn: (...a: A) => R, dflt: R, debug?: boolean): (...a: A) => R {
  return (...a) => {
    try {
      return fn(...a);
    } catch (e) {
      if (debug) console.warn("[watchtower]", e);
      return dflt;
    }
  };
}

export function init(cfg: WatchtowerConfig): WatchtowerClient {
  try {
    const c = gated(cfg.release ? cfg : { ...cfg, release: defaultRelease() });
    expose(cfg, c);
    return c;
  } catch (e) {
    if (cfg?.debug) console.warn("[watchtower] init failed", e);
    return NOOP_CLIENT;
  }
}

/** `exposeGlobal`: `globalThis[name] = client` and a `watchtower:ready` event; on by default only in the script build. */
function expose(cfg: WatchtowerConfig, client: WatchtowerClient): void {
  const v = cfg.exposeGlobal ?? __WT_IIFE__;
  const name = typeof v === "string" ? v : v ? "watchtower" : "";
  if (!name) return;
  (globalThis as Record<string, unknown>)[name] = client;
  if (typeof window !== "undefined" && typeof Event === "function") window.dispatchEvent(new Event("watchtower:ready"));
}

type Built = { client: WatchtowerClient; revoke: () => void; drop: () => void };

const HELD = new Set<string>(["captureError", "event", "measure", "log", "flag", "setUser", "setAttribute", "setView"]);
const HELD_MAX = 100;

/** Consent and exclusion gate: calls go to the running client, or to the no-op one while consent is not granted or the
 * page is excluded (`excludePaths`). While consent is "pending" (never granted, not revoked) up to 100 data calls are held
 * in memory, replayed on `grantConsent()` with their original timestamps and dropped on `revokeConsent()`; after a revoke
 * they are dropped, not held. An excluded page tears the client down (nothing buffered survives, the session id stays)
 * and calls made there are dropped; leaving it builds a new client on the same session. */
function gated(cfg: WatchtowerConfig): WatchtowerClient {
  const isExcluded = excluder(cfg.excludePaths);
  let granted = cfg.consent !== "pending";
  let excl = isExcluded?.() ?? false;
  let cur: Built | undefined;
  let held: Array<[keyof WatchtowerClient, unknown[], number]> | undefined = granted ? undefined : [];
  let resumed = false; // a client was built before: re-apply the user and attributes it had
  let user: unknown[] | undefined;
  const attrs: Record<string, unknown> = {};
  const c = (): WatchtowerClient => cur?.client ?? NOOP_CLIENT;
  const run = (k: keyof WatchtowerClient, a: unknown[], at?: number): void => {
    if (at) clock.at = at;
    safe(() => (cur!.client[k] as (...x: unknown[]) => unknown)(...a), undefined, cfg.debug)();
    clock.at = 0;
  };
  const sync = (replay?: typeof held): void => {
    if (granted && !excl && !cur) {
      cur = build(cfg);
      if (resumed) {
        if (user) run("setUser", user);
        for (const [k, v] of Object.entries(attrs)) run("setAttribute", [k, v]);
      }
      resumed = true;
      for (const [k, a, at] of replay ?? []) run(k, a, at);
    } else if ((!granted || excl) && cur) {
      cur.drop();
      cur = undefined;
    }
  };
  sync();
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(NOOP_CLIENT) as Array<keyof WatchtowerClient>) {
    out[k] = (...a: unknown[]) => {
      if (k === "setUser") user = a;
      else if (k === "setAttribute") attrs[String(a[0])] = a[1];
      if (!cur && held && !excl && HELD.has(k)) {
        if (held.length < HELD_MAX) held.push([k, a, Date.now()]);
        return undefined;
      }
      return (c()[k] as (...x: unknown[]) => unknown)(...a);
    };
  }
  // through `log`, so consent holding, exclusion and remote kill switches apply to logger records too
  out.logger = (name: string) => makeLogger(String(name), (level, message, attrs) => (out.log as WatchtowerClient["log"])(message, { level, attrs }));
  out.replay = { start: () => c().replay.start(), stop: () => c().replay.stop(), flush: () => c().replay.flush() };
  out.grantConsent = safe(() => {
    if (granted) return;
    granted = true;
    const q = held;
    held = undefined;
    sync(q);
  }, undefined, cfg.debug);
  out.revokeConsent = safe(() => {
    cur?.revoke();
    cur = undefined;
    granted = false;
    held = undefined;
    user = undefined;
    for (const k of Object.keys(attrs)) delete attrs[k];
    resumed = false;
    new Session().clear();
    deleteOfflineDbs();
  }, undefined, cfg.debug);
  if (isExcluded) {
    // history (the app router uses pushState), back/forward, and the Next route hook (`trackRoute`)
    const recheck = safe(() => {
      const e = isExcluded();
      if (e === excl) return;
      excl = e;
      if (e && held) held = [];
      sync();
    }, undefined, cfg.debug);
    const h = history;
    const { pushState, replaceState } = h;
    const wrap = (f: typeof pushState): typeof pushState =>
      function (this: History, ...a) {
        f.apply(this, a);
        recheck();
      };
    const mine = { push: wrap(pushState), replace: wrap(replaceState) };
    h.pushState = mine.push;
    h.replaceState = mine.replace;
    const g = globalThis as Record<symbol, (() => void) | undefined>;
    const hook = Symbol.for("watchtower.recheck");
    g[hook] = recheck;
    window.addEventListener("popstate", recheck);
    const unhook = (): void => {
      if (h.pushState === mine.push) h.pushState = pushState;
      if (h.replaceState === mine.replace) h.replaceState = replaceState;
      if (g[hook] === recheck) delete g[hook];
      window.removeEventListener("popstate", recheck);
    };
    const { stop, shutdown } = out as { stop: () => void; shutdown: () => Promise<void> };
    out.stop = () => (unhook(), stop());
    out.shutdown = () => (unhook(), shutdown());
  }
  return out as unknown as WatchtowerClient;
}

/** Our browser-check runner sets `__WT_SYNTHETIC__`; k6 browser sets `k6`. Such sessions are tagged
 * `synthetic` so RUM views can leave them out. */
export function syntheticAttrs(w: Record<string, unknown> = window as unknown as Record<string, unknown>): Attrs {
  const m = w.__WT_SYNTHETIC__ as { check_id?: unknown; run_id?: unknown } | undefined;
  if (m && typeof m === "object") {
    const a: Attrs = { synthetic: true, "synthetic.source": "watchtower" };
    if (typeof m.check_id === "string") a["synthetic.check_id"] = m.check_id.slice(0, 64);
    if (typeof m.run_id === "string") a["synthetic.run_id"] = m.run_id.slice(0, 64);
    return a;
  }
  return "k6" in w ? { synthetic: true, "synthetic.source": "k6" } : {};
}

/** Resolves when a prerendered page is shown (at once when it was not prerendered). */
function activated(): Promise<boolean> {
  if (!(document as { prerendering?: boolean }).prerendering) return Promise.resolve(false);
  return new Promise((r) => document.addEventListener("prerenderingchange", () => r(true), { once: true }));
}

function build(cfg: WatchtowerConfig): Built {
  setUrlScrubbing(cfg.urlScrubbing);
  const session = new Session(undefined, cfg.persistAnonId === true);
  persistLogState(() => session.id()); // built only once consent is granted
  const attrs: Attrs = syntheticAttrs();
  let remote: RemoteConfig = DEFAULT_REMOTE;
  let userHash: string | undefined;
  let userPending: Promise<void> = Promise.resolve();
  let stopped = false;
  let revoked = false;
  let paused = false;
  let lastErrorId: string | undefined;
  let onError: (() => void) | undefined;
  let activeSpan: { trace_id: string; span_id: string } | undefined;
  const hooks = { error: new Set<(e: WtErrorEvent) => void>(), vital: new Set<(v: WtVital) => void>() };
  const fire = (k: "error" | "vital", payload: WtErrorEvent | WtVital): void => {
    for (const cb of [...(hooks[k] as Set<(p: unknown) => void>)]) safe(cb, undefined, cfg.debug)(payload);
  };
  // an explicit setAttribute("lucida.session_id" | "lucida.distinct_id") wins over the Lucida client / global
  const lucida = (): Attrs => {
    const l = lucidaAttrs(cfg.lucida);
    for (const k of ["lucida.session_id", "lucida.distinct_id"]) if (attrs[k]) l[k] = attrs[k]!;
    return l;
  };

  const rate = (): number => remote.sample_rate ?? cfg.sampleRate ?? 1;
  const errRate = (): number => remote.error_sample_rate ?? cfg.errorSampleRate ?? 1;

  const envelope = (): Envelope => ({
    session_id: session.id(),
    sent_at_ns: Date.now() * 1e6,
    sdk: { ...SDK },
    app: { service: cfg.service, release: cfg.release, env: cfg.environment },
    page: { url: scrubUrl(location.href), referrer: document.referrer ? scrubUrl(document.referrer) : undefined },
    device: {
      ua: navigator.userAgent,
      viewport: [window.innerWidth, window.innerHeight],
      dpr: window.devicePixelRatio,
    },
    user: { id_hash: userHash },
    attrs: { ...attrs, ...posthogAttrs(), ...lucida(), "wt.sample_rate": rate(), ...(session.anonId() ? { "wt.anon_id": session.anonId()! } : {}) },
  });

  const transport = new Transport({
    endpoint: cfg.endpoint,
    key: cfg.publishableKey,
    envelope,
    beforeFlush: () => userPending,
    offline: idbStore<RumEventV1>(),
    onReject: (status, n) => {
      if (cfg.debug) console.warn(`[watchtower] server refused ${n} events (HTTP ${status}); dropped and counted`);
    },
  });

  const emit = (type: RumEventV1["type"], name: string, extra: Partial<RumEventV1> = {}): void => {
    if (stopped || paused || !remote.rum_enabled) return;
    if (!session.sampled(rate()) && !(type === "error" && rand() < errRate())) return;
    let e: RumEventV1 | null = { id: uuid(), ts_ns: nowMs() * 1e6, type, name, attrs: {}, ...extra };
    if (type === "error") e.attrs = { ...lucida(), ...e.attrs };
    if (cfg.beforeSend) e = cfg.beforeSend(e);
    if (!e) return;
    transport.push(e);
    if (type === "error") {
      lastErrorId = e.id;
      onError?.();
      // the event `id` is what ingest stores as the event id
      fire("error", {
        event_id: e.id, trace_id: e.trace_id, message: String(e.attrs.message ?? "").slice(0, 300), type: e.name,
        handled: e.attrs.handled === true, url: stripQuery(location.href), ts: Math.round(e.ts_ns / 1e6),
      });
    }
  };

  // the edge forwards /v1/logs to the gateway, so the RUM endpoint is a working default
  const logResource: Attrs = {
    "service.name": cfg.service,
    ...(cfg.release ? { "service.version": cfg.release } : {}),
    ...(cfg.environment ? { "deployment.environment.name": cfg.environment } : {}),
  };
  const logs = new LogShipper(cfg.otlpEndpoint ?? cfg.endpoint, cfg.publishableKey, logResource, idbStore<unknown>("wt-offline-logs"));
  // beforeSend sees the same `action`/`log` shape it always did, so existing scrubbers keep working
  const log = (level: LogLevel, message: string, at: Attrs = {}, span?: { trace_id?: string; span_id?: string }): void => {
    if (stopped || paused || !remote.rum_enabled || remote.browser_logs === false || !session.sampled(rate())) return;
    let e: RumEventV1 | null = { id: uuid(), ts_ns: nowMs() * 1e6, type: "action", name: "log",
      attrs: { ...at, "log.level": level, message: message.slice(0, 2048) } };
    if (cfg.beforeSend) e = cfg.beforeSend(e);
    if (!e) return;
    const { message: m, "log.level": lvl, ...rest } = e.attrs;
    logs.push((lvl ?? level) as LogLevel, String(m ?? ""), { ...attrs, ...posthogAttrs(), "session.id": session.id(), ...lucida(), ...rest }, span);
  };

  const hashUser = (id: string | undefined): Promise<void> =>
    (id ? hashUserId(id, remote.id_salt ?? "") : Promise.resolve(undefined)).then(
      (h) => void (userHash = h),
      () => void (userHash = undefined),
    );

  const flushHidden = (): void => {
    if (document.visibilityState === "hidden") {
      transport.flushBeacon();
      void logs.flush();
    }
  };
  const onHide = (): void => {
    transport.flushBeacon();
    void logs.flush();
  };
  // bfcache restore: the session may have expired while the page was frozen
  const onShow = (e: Event): void => {
    if ((e as PageTransitionEvent).persisted) emit("nav", "bfcache_restore", { attrs: { "session.restored": true } });
  };
  document.addEventListener("visibilitychange", flushHidden);
  window.addEventListener("pagehide", onHide);
  window.addEventListener("pageshow", onShow);

  // a prerendered page sends nothing (and starts no session work) until the user sees it
  const ready = activated().then((pre) => {
    if (pre) attrs["page.prerendered"] = true;
    return fetchRemoteConfig(cfg.endpoint, cfg.publishableKey);
  }).then((r) => {
    remote = r;
    if (!cfg.release && r.release) {
      // the server's release (tunnel `WT_RELEASE`): events are stamped when flushed and the transport starts only now
      cfg.release = r.release;
      logResource["service.version"] = r.release;
    }
    if (revoked) return; // a plain shutdown still starts the transport so it can flush what was queued
    if (cfg.posthog?.register) registerSession(session.id());
    transport.start();
  });

  // Recorder (rrweb) is a separate lazy chunk: only fetched when replay is on locally and remotely.
  const replayRemote = (r: RemoteConfig) => ({
    enabled: r.replay.enabled,
    maskLevel: (r.replay as { mask_level?: MaskLevel }).mask_level,
  });
  const replayReady: Promise<ReplayHandle | undefined> = ready
    .then(async () => {
      if (cfg.replay?.enabled !== true || !remote.replay.enabled) return undefined;
      const mod = await chunk(cfg.replay.scriptUrl, "replay.js", () => import("./replay/index.js"));
      const h = mod.startReplay({
        cfg: cfg.replay,
        remote: replayRemote(remote),
        endpoint: cfg.endpoint,
        key: cfg.publishableKey,
        sessionId: () => session.id(),
        sampled: (rate) => session.sampled(rate),
        errorSampled: (rate) => rand() < rate,
        refetchRemote: async () => replayRemote(await fetchRemoteConfig(cfg.endpoint, cfg.publishableKey)),
      });
      if (!stopped) h.auto();
      return h;
    })
    .catch(() => undefined);

  // Co-browse assist: a lazy chunk, only fetched when `assist.enabled` is set locally.
  let assist: { stop(): void } | undefined;
  let replayHandle: ReplayHandle | undefined;
  void replayReady.then((h) => void (replayHandle = h));
  void ready
    .then(async () => {
      if (cfg.assist?.enabled !== true || stopped) return;
      const mod = await chunk(cfg.assist.scriptUrl, "assist.js", () => import("./assist.js"));
      const r = cfg.replay;
      assist = mod.startAssist({
        cfg: { ...cfg.assist, allowControl: cfg.cobrowse?.allowControl === true || cfg.assist.allowControl === true },
        resolve: (id) => replayHandle?.node(id) ?? null, endpoint: cfg.endpoint, key: cfg.publishableKey, sessionId: () => session.id(),
        startReplay: () => void replayReady.then((h) => h?.start()),
        mask: () => mod.maskRules(r?.maskLevel, replayRemote(remote).maskLevel, r?.maskTextSelector, r?.blockSelector),
      });
    })
    .catch(() => undefined);

  const d = cfg.debug;
  const recordFlag = makeFlagRecorder(
    (key, at) => emit("flag", key, { attrs: at }),
    (k, v) => void (attrs[k] = v),
  );
  // Instrumentation (vitals, errors, tracing, ...) is a lazy chunk, like replay.
  let uninstall: Uninstall | undefined;
  void ready
    .then(async () => {
      if (stopped || !remote.rum_enabled) return;
      const mod = await chunk(cfg.instrumentUrl, "instrument/index.js", () => import("./instrument/index.js"));
      const u = await mod.install({ cfg, emit, log, sessionId: () => session.id(), extraAttrs: () => ({ ...posthogAttrs(), ...lucida() }),
        onVital: (v) => fire("vital", v),
        onSpan: (s) => void (activeSpan = s),
        profilingEnabled: () => remote.profiling?.enabled ?? cfg.profiling === true,
        setAttribute: (k, v) => void (attrs[k] = v),
      });
      if (stopped) u();
      else uninstall = u;
    })
    .catch((e: unknown) => {
      if (cfg.debug) console.warn("[watchtower] instrumentation unavailable", e);
    });

  // Dynamic probes: a lazy chunk, only fetched when `probes.key` is configured.
  let probes: Promise<import("./probes.js").Probes | undefined> | undefined;
  let probeTimer: ReturnType<typeof setInterval> | undefined;
  const probe = safe((name: string, vars: () => Record<string, unknown>) => {
    if (!cfg.probes) return;
    probes ??= ready
      .then(async () => {
        const mod = await chunk(cfg.probes!.url, "probes.js", () => import("./probes.js"));
        const p = mod.createProbes({
          endpoint: cfg.endpoint, key: cfg.probes!.key, service: cfg.service, env: cfg.environment, version: cfg.release,
          emit: (n, at) => emit("action", n, { attrs: at }),
        });
        const tick = (): void => void p.poll().catch(() => undefined);
        tick();
        probeTimer = setInterval(tick, 30_000);
        (probeTimer as { unref?: () => void }).unref?.();
        return p;
      })
      .catch(() => undefined);
    void probes.then((p) => p?.hit(name, vars));
  }, undefined, d);

  const halt = (drop: boolean): void => {
    stopped = true;
    clearInterval(probeTimer);
    uninstall?.();
    assist?.stop();
    void replayReady.then((h) => h?.stop(drop));
    document.removeEventListener("visibilitychange", flushHidden);
    window.removeEventListener("pagehide", onHide);
    window.removeEventListener("pageshow", onShow);
  };
  const stop = safe(() => halt(false), undefined, d);

  // User feedback: a lazy chunk, fetched on the first `feedback` or `feedbackWidget` call.
  type FeedbackMod = typeof import("./feedback.js");
  let feedbackMod: Promise<FeedbackMod> | undefined;
  const loadFeedback = (): Promise<FeedbackMod> =>
    (feedbackMod ??= chunk(cfg.feedback?.scriptUrl, "feedback.js", () => import("./feedback.js")));
  const feedbackCtx = {
    endpoint: cfg.endpoint, key: cfg.publishableKey, sessionId: () => session.id(), lastErrorId: () => lastErrorId,
    flushReplay: () => replayReady.then((h) => h?.flush()),
  };

  const client: WatchtowerClient = {
    captureError: safe((err: unknown, ctx?: Attrs) => {
      const e = err instanceof Error ? err : new Error(String(err));
      void replayReady.then((h) => h?.trigger());
      emit("error", e.name, {
        ...(activeSpan ? activeSpan : {}),
        attrs: {
          ...ctx,
          message: e.message.slice(0, 1024),
          stack: (e.stack ?? "").slice(0, 2000),
          handled: true,
        },
      });
    }, undefined, d),
    setUser: safe((u: { id?: string }) => {
      userPending = ready.then(() => hashUser(u.id));
    }, undefined, d),
    setAttribute: safe((k: string, v: string | number | boolean) => void (attrs[k] = v), undefined, d),
    journey: (name: string): Journey =>
      makeJourney(name, (n, at) => safe(() => emit("journey", n, { attrs: at }), undefined, d)()),
    flag: safe(recordFlag, undefined, d),
    log: safe((message: string, o?: { level?: LogLevel; attrs?: Attrs }) => log(o?.level ?? "info", String(message), o?.attrs), undefined, d),
    logger: (name: string) => makeLogger(String(name), (level, message, attrs) => log(level, message, attrs)),
    setView: safe((name: string) => {
      const n = String(name).slice(0, 128);
      attrs["view.name"] = n;
      emit("view", n, { attrs: { route: n } });
    }, undefined, d),
    pause: () => void (paused = true),
    unpause: () => void (paused = false),
    measure: safe((name: string, value: number, at?: Attrs) => {
      if (Number.isFinite(value)) emit("vital", `custom.${String(name).slice(0, 128)}`, { value, attrs: { ...at, "wt.kind": "measurement" } });
    }, undefined, d),
    event: safe((name: string, at?: Attrs) => emit("action", String(name).slice(0, 128), { attrs: { ...at, "wt.kind": "event" } }), undefined, d),
    probe,
    on: ((event: "error" | "vital", cb: (x: never) => void): (() => void) => {
      const set = hooks[event] as Set<unknown> | undefined;
      if (!set || typeof cb !== "function") return noop;
      set.add(cb);
      return () => void set.delete(cb);
    }) as WatchtowerClient["on"],
    stop,
    replay: {
      start: safe(() => void replayReady.then((h) => h?.start()), undefined, d),
      stop: safe(() => void replayReady.then((h) => h?.stop()), undefined, d),
      flush: () => replayReady.then((h) => h?.flush()).then(() => undefined, () => undefined),
    },
    sessionId: safe(() => session.id(), "", d),
    feedback: (f) => Promise.resolve().then(loadFeedback).then((m) => m.sendFeedback(feedbackCtx, f)).catch(() => false),
    feedbackWidget: safe((o?: import("./feedback.js").FeedbackWidgetOptions) => {
      void loadFeedback().then((m) => {
        if (stopped) return;
        const w = m.mountWidget(feedbackCtx, o);
        let last = 0;
        if (o?.openOnError) {
          onError = () => {
            if (Date.now() - last < 60_000) return;
            last = Date.now();
            w.open(true);
          };
        }
      }).catch(() => undefined);
    }, undefined, d),
    shutdown: async () => {
      try {
        stop();
        await ready;
        await Promise.all([transport.shutdown(), logs.flush()]);
      } catch {
        /* never throws */
      }
    },
    grantConsent: noop,
    revokeConsent: noop,
  };

  if (cfg.user?.id) userPending = ready.then(() => hashUser(cfg.user?.id));
  cfg.flags?.forEach((a) => a.attach(client.flag));
  // drops everything unsent (queued events, logs, replay chunks, offline copies); the session id is kept
  const drop = safe(() => {
    revoked = true;
    halt(true);
    transport.discard();
    logs.discard();
  }, undefined, d);
  const revoke = (): void => {
    drop();
    session.clear();
    persistLogState();
  };
  // the consent-free `/errors` entry steps aside: this client's own handlers take over, its captureError forwards here
  safe(() => (globalThis as { [k: symbol]: { handoff?: (f: (e: unknown) => void) => void } | undefined })[Symbol.for("watchtower.errors")]?.handoff?.((e) => client.captureError(e)), undefined, d)();
  return { client, revoke, drop };
}
