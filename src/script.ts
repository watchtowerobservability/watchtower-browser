// Entry of the script-tag build (`wt.min.js`, global `window.Watchtower`): the package API, consent calls that reach
// the running client, and auto-init from the loading tag's `data-` attributes, so a page needs no code.
import { cookieMunchConsent } from "./consent.js";
import { init as baseInit, type WatchtowerClient } from "./index.js";
import type { WatchtowerConfig } from "./config.js";

export * from "./index.js";

let last: WatchtowerClient | undefined;
let wanted: "grant" | "revoke" | undefined; // a consent call made before `init`, applied when it runs

export function init(cfg: WatchtowerConfig): WatchtowerClient {
  last = baseInit(cfg);
  if (wanted === "grant") last.grantConsent();
  else if (wanted === "revoke") last.revokeConsent();
  wanted = undefined;
  return last;
}

/** `grantConsent()` of the client `init` returned (or, before `init`, applied when it runs). */
export function grantConsent(): void {
  if (last) last.grantConsent();
  else wanted = "grant";
}

/** `revokeConsent()` of the client `init` returned (or, before `init`, applied when it runs). */
export function revokeConsent(): void {
  if (last) last.revokeConsent();
  else wanted = "revoke";
}

/** `<script src=".../wt.min.js" data-publishable-key data-service [data-endpoint] [data-environment] [data-consent]>`: starts
 * the client when the tag has a key. `data-endpoint` defaults to the script's own origin (the edge serves it);
 * `data-consent="cookiemunch"` waits for Cookie Munch consent, `"pending"` for `Watchtower.grantConsent()`. */
export function autoInit(el: HTMLScriptElement | null): WatchtowerClient | undefined {
  try {
    const d = el?.dataset;
    if (!d?.publishableKey) return undefined;
    const mode = d.consent?.toLowerCase();
    const c = init({
      publishableKey: d.publishableKey,
      service: d.service || location.hostname,
      endpoint: d.endpoint || new URL(el!.src, location.href).origin,
      ...(d.environment ? { environment: d.environment } : {}),
      ...(mode === "cookiemunch" || mode === "pending" ? { consent: "pending" as const } : {}),
    });
    if (mode === "cookiemunch") cookieMunchConsent(c);
    return c;
  } catch {
    return undefined; // the SDK never throws into the host page
  }
}

autoInit(typeof document === "undefined" ? null : (document.currentScript as HTMLScriptElement | null));
