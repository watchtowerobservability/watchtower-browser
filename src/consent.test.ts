import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS } from "./config.js";
import { init } from "./index.js";
import { bodyOf, stubFetch } from "./testutil.js";

const cfg = { publishableKey: "wtp_abcd1234_x", endpoint: "https://edge.test", service: "web" };

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** After a revoke: start-up has finished and every flush timer that could still be armed (events and logs, 5 s each) has run. */
async function settled(f: ReturnType<typeof stubFetch>): Promise<void> {
  await f.started();
  await vi.advanceTimersByTimeAsync(LIMITS.flushMs);
}

describe("consent", () => {
  it("pending_sends_nothing_until_granted", async () => {
    const f = stubFetch();
    const c = init({ ...cfg, consent: "pending" });
    c.event("before");
    c.captureError(new Error("x"));
    await c.shutdown();
    expect(f.calls).toHaveLength(0);
    expect(sessionStorage.getItem("wt.session")).toBeNull();
    expect(c.sessionId()).toBe("");

    c.grantConsent();
    c.event("after");
    void c.shutdown();
    await vi.waitFor(() => expect(f.events().length).toBeGreaterThan(0), { timeout: 3000 });
    expect(sessionStorage.getItem("wt.session")).not.toBeNull();
  });

  it("pending_holds_data_calls_and_replays_them_on_grant", async () => {
    const f = stubFetch();
    const c = init({ ...cfg, consent: "pending" });
    c.event("held-one");
    c.setAttribute("a", "b");
    c.grantConsent();
    void c.shutdown();
    await vi.waitFor(() => expect(JSON.stringify(f.events())).toContain("held-one"), { timeout: 3000 });
  });

  it("pending_queue_is_bounded_and_dropped_on_revoke", async () => {
    const f = stubFetch();
    const c = init({ ...cfg, consent: "pending" });
    for (let i = 0; i < 150; i++) c.event(`e${i}`);
    c.revokeConsent();
    c.grantConsent();
    c.event("after-grant");
    await c.shutdown(); // everything queued has been sent
    const names = f.events().flatMap((x) => bodyOf(x.init).events).map((e: { name: string }) => e.name);
    expect(names).toContain("after-grant");
    expect(names).not.toContain("e0");
  });

  it("revoke_never_sends_after_and_deletes_both_offline_databases", async () => {
    vi.useFakeTimers();
    const f = stubFetch();
    const beacon = vi.fn(() => true);
    const del = vi.fn();
    vi.stubGlobal("navigator", { ...navigator, sendBeacon: beacon });
    vi.stubGlobal("indexedDB", { deleteDatabase: del, open: () => { throw new Error("no idb"); } });
    const c = init(cfg);
    c.event("queued");
    c.log("queued-log");
    c.revokeConsent();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    await settled(f);
    await c.shutdown();
    expect(f.calls.filter((x) => x.init.method === "POST")).toHaveLength(0); // the remote-config GET at start is not a send
    expect(beacon).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith("wt-offline");
    expect(del).toHaveBeenCalledWith("wt-offline-logs");
  });

  it("revoke_stops_drops_queue_and_clears_session", async () => {
    vi.useFakeTimers();
    const f = stubFetch();
    const c = init(cfg);
    const id = c.sessionId();
    expect(id).not.toBe("");
    c.event("queued");
    c.revokeConsent();
    expect(sessionStorage.getItem("wt.session")).toBeNull();
    c.event("after-revoke");
    await c.shutdown();
    await settled(f);
    expect(f.events()).toHaveLength(0);
    expect(c.sessionId()).toBe("");

    c.grantConsent();
    expect(c.sessionId()).not.toBe(id);
  });
});

describe("pending replay keeps the original timestamp", () => {
  it("held_events_are_not_stamped_with_the_replay_time", async () => {
    const t0 = 1_700_000_000_000;
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });
    const f = stubFetch();
    const c = init({ ...cfg, consent: "pending" });
    c.event("old-one");
    vi.setSystemTime(t0 + 60_000); // consent comes a minute later
    c.grantConsent();
    void c.shutdown();
    await vi.waitFor(() => expect(f.events().length).toBeGreaterThan(0), { timeout: 3000 });
    const ev = f.events().flatMap((x) => bodyOf(x.init).events).find((e: { name: string }) => e.name === "old-one");
    expect(ev.ts_ns).toBe(t0 * 1e6);
  });
});
