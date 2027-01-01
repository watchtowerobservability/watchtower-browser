import { afterEach, describe, expect, it, vi } from "vitest";
import { trackRoute } from "../adapters/router.js";
import { normalizeRoute } from "./ctx.js";
import { installNavigation, setRoute } from "./navigation.js";
import { mkCtx } from "./testutil.js";

let un: (() => void) | undefined;
afterEach(() => {
  vi.useRealTimers();
  un?.();
  setRoute(undefined);
  history.replaceState(null, "", "/");
});

describe("navigation", () => {
  it("route_change_emits_view_with_previous_route", () => {
    vi.useFakeTimers(); // the clock and the frames are the test's: 16 ms a frame
    history.replaceState(null, "", "/home");
    const { c, events } = mkCtx();
    const navs: string[] = [];
    un = installNavigation(c, [(n) => navs.push(`${n.previous}>${n.route}`)]);
    window.dispatchEvent(new Event("pagehide")); // the first view waits for a router adapter otherwise
    vi.advanceTimersByTime(960); // on /home for 60 frames
    history.pushState(null, "", "/cart");
    expect(events.map((e) => e.type)).toEqual(["view", "nav"]);
    expect(events[1]!.attrs.previous_route).toBe("/home");
    expect(navs).toEqual(["/home>/cart"]);
    vi.advanceTimersToNextFrame();
    expect(events.filter((e) => e.type === "view")).toHaveLength(1); // not before the paint
    vi.advanceTimersToNextFrame();
    const v = events.filter((e) => e.type === "view")[1]!;
    expect(v.name).toBe("/cart");
    expect(v.attrs.previous_route).toBe("/home");
    expect(v.attrs.previous_duration_ms).toBe(960);
    expect(v.value).toBe(32); // the frame after the paint
  });

  it("same_url_replace_is_not_a_navigation", () => {
    const { c, events } = mkCtx();
    un = installNavigation(c, []);
    history.replaceState(null, "", location.href);
    expect(events.filter((e) => e.type === "nav")).toHaveLength(0);
  });

  it("uninstall_restores_history", () => {
    const orig = history.pushState;
    const { c } = mkCtx();
    installNavigation(c, [])();
    expect(history.pushState).toBe(orig);
  });

  it("route_normalization_replaces_ids", () => {
    expect(normalizeRoute("/users/42/orders/3b241101-e2bb-4255-8caf-4136c566a962?x=1")).toBe("/users/:id/orders/:id");
    expect(normalizeRoute("/a/abcdef0123456789ab")).toBe("/a/:id");
    expect(normalizeRoute("/about")).toBe("/about");
  });

  it("first_load_view_reports_the_adapter_pattern_not_the_concrete_path", () => {
    history.replaceState(null, "", "/gallery/contact");
    const { c, events } = mkCtx();
    un = installNavigation(c, []);
    expect(events).toHaveLength(0); // waits for the hook: it runs after hydration
    trackRoute("/gallery/contact", { typeId: "contact" });
    expect(events.map((e) => [e.type, e.name])).toEqual([["view", "/gallery/:typeId"]]);
    expect(events[0]!.attrs.url).toBe(`${location.origin}/gallery/contact`);
  });

  it("first_load_view_without_an_adapter_falls_back_to_the_path", () => {
    vi.useFakeTimers();
    history.replaceState(null, "", "/about");
    const { c, events } = mkCtx();
    un = installNavigation(c, []);
    vi.advanceTimersByTime(299);
    expect(events).toHaveLength(0); // still waiting for an adapter
    vi.advanceTimersByTime(1);
    expect(events.map((e) => e.name)).toEqual(["/about"]);
  });

  it("client_navigation_reports_the_pattern_set_after_pushState", () => {
    trackRoute("/gallery/contact", { typeId: "contact" });
    history.replaceState(null, "", "/gallery/contact");
    const { c, events } = mkCtx();
    un = installNavigation(c, []);
    history.pushState(null, "", "/gallery/other"); // the router's effect has not run yet
    expect(events.filter((e) => e.type === "nav")).toHaveLength(0);
    trackRoute("/gallery/other", { typeId: "other" });
    const nav = events.find((e) => e.type === "nav")!;
    expect(nav.name).toBe("/gallery/:typeId");
    expect(nav.attrs.previous_route).toBe("/gallery/:typeId");
  });

  it("two_bundled_copies_share_the_route", async () => {
    // dist/adapters and dist/instrument each bundle navigation.ts; the adapter's copy must reach the instrument's (W-30)
    vi.resetModules();
    const a = await import("./navigation.js");
    vi.resetModules();
    const b = await import("./navigation.js");
    expect(a).not.toBe(b);
    a.setRoute("/gallery/:typeId");
    expect(b.currentRoute()).toBe("/gallery/:typeId");
    a.setRoute(undefined);
  });
});
