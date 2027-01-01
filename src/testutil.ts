import { setImmediate as turn } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { vi } from "vitest";

export interface Call {
  url: string;
  init: RequestInit;
}

export function bodyOf(init: RequestInit): any {
  const b = init.body as string | ArrayBuffer | Uint8Array;
  return JSON.parse(typeof b === "string" ? b : gunzipSync(Buffer.from(b as ArrayBuffer)).toString());
}

/** Stub global fetch: config endpoint answers `config`, the events endpoint answers `events(n)`. */
export function stubFetch(
  config: unknown = { rum_enabled: true, id_salt: "salt", replay: { enabled: false } },
  events: (n: number) => Response = () => new Response(null, { status: 202 }),
) {
  const calls: Call[] = [];
  let read!: () => void;
  const configRead = new Promise<void>((r) => (read = r));
  const f = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (url.endsWith("/v1/rum/config")) {
      const r = new Response(JSON.stringify(config), { status: 200 });
      const json = r.json.bind(r);
      r.json = () => json().finally(read);
      return r;
    }
    return events(calls.filter((c) => c.url.includes("/v1/rum/events")).length);
  });
  vi.stubGlobal("fetch", f);
  return {
    calls,
    events: () => calls.filter((c) => c.url.includes("/v1/rum/events")),
    /** Resolves once the client has read its remote config and run what it chains on that read (the transport is started,
     * unless consent was revoked). The chain is promise callbacks only, so one turn of the real event loop (never a faked
     * timer) is past all of it. */
    started: async (): Promise<void> => {
      await configRead;
      await turn();
    },
  };
}
