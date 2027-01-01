import { describe, expect, it, vi } from "vitest";
import { makeLogger, persistLogState, windowMs } from "./logger.js";

const setup = (o: { random?: () => number } = {}) => {
  const out: Array<[string, string, Record<string, unknown>]> = [];
  let t = 0;
  const log = makeLogger("ebay:signature", (l, m, a) => out.push([l, m, a]), { now: () => t, fresh: true, ...o });
  return { out, log, tick: (ms: number) => (t += ms) };
};

describe("logger", () => {
  it("both arg orders give the same record", () => {
    const { out, log } = setup();
    log.info("sold", { userId: 7 });
    log.info({ userId: 7 }, "sold");
    expect(out[0]).toEqual(out[1]);
    expect(out[0]).toEqual(["info", "sold", { userId: 7, "logger.name": "ebay:signature" }]);
  });

  it("errors anywhere become exception.* with causes and props", () => {
    const { out, log } = setup();
    const root = new TypeError("socket closed");
    const err = Object.assign(new Error("upload failed"), { cause: root, code: "E1", status: 403, apiToken: "x" });
    log.error(err);
    log.error("x", err);
    log.error("x", { err, userId: 1 });
    expect(out[0]![1]).toBe("upload failed");
    for (const [, , a] of out) {
      expect(a["exception.type"]).toBe("Error");
      expect(a["exception.message"]).toBe("upload failed");
      expect(String(a["exception.stacktrace"])).toContain("upload failed");
      expect(a["exception.code"]).toBe("E1");
      expect(a["exception.status"]).toBe(403);
      expect(a["exception.apiToken"]).toBeUndefined();
      expect(a["exception.cause.type"]).toBe("TypeError");
      expect(a["exception.cause.message"]).toBe("socket closed");
    }
    expect(out[2]![2].userId).toBe(1);
  });

  it("child merges attrs", () => {
    const { out, log } = setup();
    log.child({ jobId: "j" }).warn("slow", { ms: 5 });
    expect(out[0]).toEqual(["warn", "slow", { jobId: "j", ms: 5, "logger.name": "ebay:signature" }]);
  });

  it("once per key per page, shared by loggers of the page", () => {
    const out: string[] = [];
    const a = makeLogger("n", (_l, m) => out.push(m));
    a.once("k", "warn", "m");
    a.once("k", "warn", "m");
    makeLogger("n", (_l, m) => out.push(m)).once("k", "warn", "m");
    expect(out).toEqual(["m"]);
  });

  it("throttle: first in full, then one summary per window with repeat.count", () => {
    vi.useFakeTimers();
    const { out, log, tick } = setup();
    log.throttle("k", "1m", "error", "down", { n: 1 });
    log.throttle("k", "1m", "error", "down", { n: 2 });
    log.throttle("k", "1m", "error", "down", { n: 3 });
    expect(out).toHaveLength(1);
    tick(60_000);
    vi.advanceTimersByTime(60_000);
    expect(out).toHaveLength(2);
    expect(out[1]![2]).toMatchObject({ n: 3, "repeat.count": 2 });
    log.throttle("k", "1m", "error", "down", { n: 4 });
    expect(out[2]![2]).toMatchObject({ n: 4 });
    expect(out[2]![2]["repeat.count"]).toBeUndefined();
    vi.useRealTimers();
  });

  it("sample keeps the rate", () => {
    const { out, log } = setup({ random: () => 0.005 });
    log.sample(0.01, "info", "x");
    log.sample(0.001, "info", "x");
    expect(out).toHaveLength(1);
    expect(out[0]![2]["sample.rate"]).toBe(0.01);
  });

  it("window parse", () => {
    expect(windowMs("24h")).toBe(864e5);
    expect(windowMs("15m")).toBe(9e5);
    expect(windowMs(5)).toBe(5);
  });

  it("once holds per session in sessionStorage only after consent, and resets on a new session", () => {
    const mem = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
    const out: string[] = [];
    const log = makeLogger("p", (_l, m) => out.push(m));
    log.once("a", "info", "pre-consent");
    expect(mem.size).toBe(0); // nothing written before consent
    let sid = "s1";
    persistLogState(() => sid);
    expect(JSON.parse(mem.get("wt.log")!).seen).toContain("p\u0000a");
    log.once("b", "info", "b");
    expect(JSON.parse(mem.get("wt.log")!).seen).toContain("p\u0000b");
    log.once("a", "info", "again");
    expect(out).toEqual(["pre-consent", "b"]);
    sid = "s2";
    log.once("a", "info", "new session");
    expect(out).toContain("new session");
    persistLogState();
    expect(mem.has("wt.log")).toBe(false);
    vi.unstubAllGlobals();
  });
});
