import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { excluder, pathMatches } from "./exclude.js";
import { init, type WatchtowerClient } from "./index.js";
import { bodyOf, stubFetch } from "./testutil.js";

describe("pathMatches", () => {
  it.each([
    ["/dashboard", "/dashboard", true],
    ["/dashboard", "/dashboard/", true],
    ["/dashboard", "/dashboard/x", false],
    ["dashboard", "/dashboard", true], // a missing leading slash is added
    ["/:username", "/alice", true],
    ["/:username", "/", false],
    ["/:username", "/alice/x", false],
    ["/u/:id/edit", "/u/7/edit", true],
    ["/l/*", "/l/a/b", true],
    ["/l/*", "/l", true],
    ["/l/*", "/lx", false],
    ["/a b", "/a%20b", true],
    ["/", "/", true],
    ["/", "/x", false],
  ])("%s vs %s", (p, path, ok) => expect(pathMatches(p, path)).toBe(ok));
});

describe("excluder", () => {
  it("hosts_predicate_and_fail_closed", () => {
    history.pushState({}, "", "/x");
    expect(excluder({ hosts: [location.hostname.toUpperCase()] })!()).toBe(true);
    expect(excluder({ hosts: ["other.test"] })!()).toBe(false);
    expect(excluder((u) => u.pathname === "/x")!()).toBe(true);
    expect(excluder(() => { throw new Error("x"); })!()).toBe(true);
    expect(excluder(undefined)).toBeUndefined();
  });
});

const cfg = { publishableKey: "wtp_abcd1234_x", endpoint: "https://edge.test", service: "web", excludePaths: ["/:username", "/l/*"] };
const live: WatchtowerClient[] = [];
const start = (c: Parameters<typeof init>[0]): WatchtowerClient => {
  const x = init(c);
  live.push(x);
  return x;
};
const hide = (): void => {
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
};

describe("excludePaths", () => {
  let beacon: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    sessionStorage.clear();
    vi.useFakeTimers();
    beacon = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", { value: beacon, configurable: true });
  });
  afterEach(() => {
    for (const x of live.splice(0)) x.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("client_side_navigation_into_an_excluded_page_sends_nothing_and_leaving_resumes_the_session", async () => {
    history.pushState({}, "", "/app/dashboard");
    const f = stubFetch();
    const c = start(cfg);
    await vi.advanceTimersByTimeAsync(100);
    const sid = c.sessionId();
    c.event("buffered-before-nav"); // queued, not yet flushed
    c.log("a log line");
    const before = f.calls.length;
    history.pushState({}, "", "/alice");
    c.event("on-excluded-page");
    c.captureError(new Error("never seen"));
    await vi.advanceTimersByTimeAsync(10 * 60_000); // past every flush, retry and sample interval
    hide();
    expect(f.calls.length).toBe(before);
    expect(beacon).not.toHaveBeenCalled();
    history.pushState({}, "", "/app/dashboard");
    await vi.advanceTimersByTimeAsync(100);
    c.event("after");
    await vi.advanceTimersByTimeAsync(6000);
    const sent = f.events().map((x) => bodyOf(x.init));
    expect(sent.length).toBeGreaterThan(0);
    const names = sent.flatMap((b) => b.events.map((e: { name: string }) => e.name));
    expect(names).toContain("after");
    expect(names).not.toContain("buffered-before-nav");
    expect(names).not.toContain("on-excluded-page");
    expect(sent.every((b) => b.session_id === sid)).toBe(true);
    expect(c.sessionId()).toBe(sid);
  });

  it("replaceState_into_an_excluded_page_also_stops_everything", async () => {
    history.pushState({}, "", "/app/dashboard");
    const f = stubFetch();
    const c = start(cfg);
    await vi.advanceTimersByTimeAsync(100);
    c.event("x");
    history.replaceState({}, "", "/l/some/page");
    const n = f.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.calls.length).toBe(n);
  });

  it("an_initial_load_on_an_excluded_path_never_starts_the_client", async () => {
    history.pushState({}, "", "/alice");
    const f = stubFetch();
    const c = start(cfg);
    c.event("x");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    hide();
    expect(f.calls.length).toBe(0);
    expect(beacon).not.toHaveBeenCalled();
    history.pushState({}, "", "/app/dashboard");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.calls.some((x) => x.url.endsWith("/v1/rum/config"))).toBe(true); // started on the way out
  });

  it("stop_restores_history", () => {
    history.pushState({}, "", "/app/dashboard");
    const orig = history.pushState;
    stubFetch();
    const c = start(cfg);
    expect(history.pushState).not.toBe(orig);
    c.stop();
    expect(history.pushState).toBe(orig);
  });
});
