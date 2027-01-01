import type { Attrs } from "./config.js";

/**
 * Named logger, the same API as the Node SDK (and React Native, `sdks/react-native/src/logger.js`; keep the three aligned):
 * `log.info(msg, attrs)` and `log.info(attrs, msg)` give the same record, `log.error(err)` / `log.error('x', err)` /
 * `log.error('x', { err })` put the Error into OTel `exception.*`, `child`, `once`, `throttle` and `sample`.
 */
export type Level = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
type In = Record<string, unknown>;
type Emit = (msgOrAttrs?: unknown, attrsOrMsg?: unknown) => void;
export interface Logger extends Record<Level, Emit> {
  child(attrs: In): Logger;
  /** Once per key per session: memory before consent, then `wt.log` in sessionStorage (see `persistLogState`). */
  once(key: string, level: Level, msg: unknown, attrs?: unknown): void;
  /** First call in full, then one record per window with `repeat.count` (calls suppressed) and the last attrs. */
  throttle(key: string, window: string | number, level: Level, msg: unknown, attrs?: unknown): void;
  /** Keeps `rate` (0..1) of the calls; kept records carry `sample.rate`. */
  sample(rate: number, level: Level, msg: unknown, attrs?: unknown): void;
}
export type Sink = (level: Level, message: string, attrs: Attrs) => void;

const LEVELS: Level[] = ["trace", "debug", "info", "warn", "error", "fatal"];
const UNIT: Record<string, number> = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
const SECRET = /pass|secret|token|auth|cookie|key|session|card|cvv/i;

/** `'24h'`, `'15m'`, `'30s'`, `'1d'`, `'500ms'` or milliseconds. */
export function windowMs(w: string | number): number {
  if (typeof w === "number") return w;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(String(w).trim());
  return m ? Number(m[1]) * UNIT[m[2]!]! : 6e4;
}

const prim = (v: unknown): v is string | number | boolean => ["string", "number", "boolean"].includes(typeof v);

/** OTel `exception.*`, causes as `exception.cause.*` up to 3 levels; own enumerable props with secret-like names are dropped. */
export function errorAttrs(e: Error, out: Attrs = {}, pre = "exception", depth = 0): Attrs {
  out[`${pre}.type`] = e.name || "Error";
  out[`${pre}.message`] = String(e.message ?? "");
  if (e.stack) out[`${pre}.stacktrace`] = String(e.stack);
  for (const k of Object.keys(e)) {
    const v = (e as unknown as In)[k];
    if (k !== "cause" && prim(v) && !SECRET.test(k)) out[`${pre}.${k}`] = v;
  }
  const c = (e as { cause?: unknown }).cause;
  if (c instanceof Error && depth < 2) errorAttrs(c, out, `${pre}.cause`, depth + 1);
  else if (c !== undefined && prim(c) && depth < 3) out[`${pre}.cause.message`] = String(c);
  return out;
}

/** Normalises both argument orders into `[message, attrs]`; an Error anywhere top-level becomes `exception.*`. */
export function normalize(a?: unknown, b?: unknown, base: In = {}): [string, Attrs] {
  let msg: unknown = a;
  let raw: unknown = b;
  if (a !== null && typeof a === "object" && !(a instanceof Error) && (typeof b === "string" || b === undefined)) [msg, raw] = [b, a];
  const out: Attrs = {};
  const put = (o: In): void => {
    for (const [k, v] of Object.entries(o)) {
      if (v instanceof Error) errorAttrs(v, out);
      else if (prim(v)) out[k] = v;
      else if (v != null) {
        try { out[k] = JSON.stringify(v).slice(0, 2048); } catch { /* cyclic: dropped */ }
      }
    }
  };
  put(base);
  if (raw instanceof Error) errorAttrs(raw, out);
  else if (raw && typeof raw === "object") put(raw as In);
  if (msg instanceof Error) {
    errorAttrs(msg, out);
    msg = msg.message;
  }
  return [msg == null ? String(out["exception.message"] ?? "") : String(msg), out];
}

type Throttled = { until: number; n: number; level: Level; msg: unknown; attrs: unknown; timed?: boolean };
interface Shared { now: () => number; random: () => number; seen: Set<string>; th: Map<string, Throttled>; save?: (write?: boolean) => void }
/** Page-wide, so two `logger('x')` calls share once/throttle state. */
const PAGE: Pick<Shared, "seen" | "th" | "save"> = { seen: new Set(), th: new Map() };
const LOG_KEY = "wt.log";

/**
 * Called by the running (consented) client: once/throttle state now lives per session in sessionStorage, so a reload
 * or the next page of the same session keeps it. State gathered in memory before consent is merged in. `undefined`
 * (consent revoked) removes the key and goes back to memory only.
 */
export function persistLogState(sessionId?: () => string): void {
  const store = (): Storage | undefined => { try { return globalThis.sessionStorage; } catch { return undefined; } };
  if (!sessionId) {
    PAGE.save = undefined;
    try { store()?.removeItem(LOG_KEY); } catch { /* blocked storage */ }
    return;
  }
  let sid = "";
  try {
    const sid0 = sessionId();
    const raw = JSON.parse(store()?.getItem(LOG_KEY) ?? "null") as { sid: string; seen: string[]; th: Record<string, number> } | null;
    if (raw?.sid === sid0) {
      for (const k of raw.seen) PAGE.seen.add(k);
      for (const [k, until] of Object.entries(raw.th)) if (!PAGE.th.has(k)) PAGE.th.set(k, { until, n: 0, level: "info", msg: "", attrs: undefined });
    }
    sid = sid0;
  } catch { /* corrupt or blocked: memory only for what was there */ }
  PAGE.save = (write = true) => {
    try {
      const now = sessionId();
      // a new session starts with nothing seen
      if (now !== sid) { PAGE.seen.clear(); PAGE.th.clear(); sid = now; }
      if (!write) return;
      const th: Record<string, number> = {};
      for (const [k, t] of PAGE.th) th[k] = t.until;
      store()?.setItem(LOG_KEY, JSON.stringify({ sid, seen: [...PAGE.seen].slice(-500), th }));
    } catch { /* quota or blocked: memory only */ }
  };
  PAGE.save();
}

export function makeLogger(name: string, sink: Sink, o: { now?: () => number; random?: () => number; fresh?: boolean } = {}): Logger {
  const st = o.fresh ? { seen: new Set<string>(), th: new Map<string, Throttled>() } : PAGE;
  const sh = { now: o.now ?? Date.now, random: o.random ?? Math.random, seen: st.seen, th: st.th, get save() { return (st as Shared).save; } } as Shared;
  return build(name, {}, sink, sh);
}

function build(name: string, base: In, sink: Sink, sh: Shared): Logger {
  const emit = (level: Level, a?: unknown, b?: unknown, extra?: Attrs): void => {
    try {
      const [m, at] = normalize(a, b, base);
      sink(level, m, { ...at, ...extra, "logger.name": name });
    } catch { /* a logger never throws into the app */ }
  };
  const flushThrottle = (key: string, t: Throttled): void => {
    if (t.n > 0) emit(t.level, t.msg, t.attrs, { "repeat.count": t.n, "throttle.key": key });
    t.n = 0;
  };
  const log = {} as Logger;
  for (const l of LEVELS) log[l] = (a?: unknown, b?: unknown) => emit(l, a, b);
  log.child = (attrs) => build(name, { ...base, ...attrs }, sink, sh);
  log.once = (key, level, msg, attrs) => {
    const k = `${name}\u0000${key}`;
    sh.save?.(false); // rolls state over first when the session changed
    if (sh.seen.has(k)) return;
    sh.seen.add(k);
    sh.save?.();
    emit(level, msg, attrs);
  };
  log.throttle = (key, window, level, msg, attrs) => {
    const now = sh.now();
    const k = `${name}\u0000${key}`;
    sh.save?.(false);
    const t = sh.th.get(k);
    if (t && now < t.until) {
      Object.assign(t, { n: t.n + 1, level, msg, attrs });
      // window restored from an earlier page: its summary timer starts here
      if (!t.timed) (t.timed = true, setTimeout(() => sh.th.get(k) === t && (flushThrottle(key, t), sh.th.delete(k), sh.save?.()), t.until - now));
      return;
    }
    if (t) flushThrottle(key, t);
    const ms = windowMs(window);
    const nt: Throttled = { until: now + ms, n: 0, level, msg, attrs, timed: true };
    sh.th.set(k, nt);
    sh.save?.();
    emit(level, msg, attrs);
    // the summary of a window goes out when it ends, even if no later call comes
    const timer = setTimeout(() => sh.th.get(k) === nt && (flushThrottle(key, nt), sh.th.delete(k), sh.save?.()), ms) as unknown as { unref?: () => void };
    timer.unref?.();
  };
  log.sample = (rate, level, msg, attrs) => {
    if (sh.random() < rate) emit(level, msg, attrs, { "sample.rate": rate });
  };
  return log;
}
