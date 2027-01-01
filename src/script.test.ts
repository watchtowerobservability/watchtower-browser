import { afterEach, expect, it, vi } from "vitest";

const client = { grantConsent: vi.fn(), revokeConsent: vi.fn(), replay: { start: vi.fn(), stop: vi.fn() } };
const baseInit = vi.fn((_cfg: unknown) => client);
vi.mock("./index.js", () => ({ init: (cfg: unknown) => baseInit(cfg) }));

const { autoInit, grantConsent, revokeConsent } = await import("./script.js");

const tag = (attrs: Record<string, string>): HTMLScriptElement => {
  const s = document.createElement("script");
  s.src = "https://edge.example.com/v0.7.2/wt.min.js";
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
  return s;
};

afterEach(() => {
  vi.clearAllMocks();
  delete (window as { CookieMunch?: unknown }).CookieMunch;
});

it("a tag without a key starts nothing", () => {
  expect(autoInit(tag({ "data-service": "shop" }))).toBeUndefined();
  expect(autoInit(null)).toBeUndefined();
  expect(baseInit).not.toHaveBeenCalled();
});

it("reads key, service and endpoint (default: the script's origin) from data attributes", () => {
  autoInit(tag({ "data-publishable-key": "wtp_x", "data-service": "shop", "data-environment": "prod" }));
  expect(baseInit).toHaveBeenCalledWith({ publishableKey: "wtp_x", service: "shop", endpoint: "https://edge.example.com", environment: "prod" });
  autoInit(tag({ "data-publishable-key": "wtp_x", "data-endpoint": "https://e.other.net" }));
  expect(baseInit.mock.calls[1]![0]).toMatchObject({ endpoint: "https://e.other.net", service: location.hostname });
});

it("data-consent=cookiemunch waits as pending and grants on Cookie Munch consent", () => {
  autoInit(tag({ "data-publishable-key": "wtp_x", "data-service": "shop", "data-consent": "cookiemunch" }));
  expect(baseInit.mock.calls[0]![0]).toMatchObject({ consent: "pending" });
  expect(client.grantConsent).not.toHaveBeenCalled();
  (window as { CookieMunch?: unknown }).CookieMunch = { hasResponse: true, consent: { statistics: true } };
  window.dispatchEvent(new Event("CookieMunchOnConsentReady"));
  expect(client.grantConsent).toHaveBeenCalledTimes(1);
});

it("the global grant/revoke reach the running client", () => {
  autoInit(tag({ "data-publishable-key": "wtp_x", "data-consent": "pending" }));
  grantConsent();
  revokeConsent();
  expect(client.grantConsent).toHaveBeenCalledTimes(1);
  expect(client.revokeConsent).toHaveBeenCalledTimes(1);
});
