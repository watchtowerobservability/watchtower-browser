import type { ExcludePaths } from "./config.js";

const dec = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const segs = (p: string): string[] => p.split(/[?#]/)[0]!.split("/").filter(Boolean);

/** Does `pattern` (`/a`, `/:param`, `/l/*`) match the URL path? See `ExcludePaths`. */
export function pathMatches(pattern: string, path: string): boolean {
  const p = segs(pattern);
  const s = segs(path).map(dec);
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "*" && i === p.length - 1) return true;
    if (i >= s.length) return false;
    if (!p[i]!.startsWith(":") && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}

/** `() => is the current page excluded`; undefined when nothing is configured. */
export function excluder(x: ExcludePaths | undefined): (() => boolean) | undefined {
  if (!x) return undefined;
  const o = typeof x === "function" ? { match: x } : Array.isArray(x) ? { paths: x } : x;
  const hosts = o.hosts?.map((h) => h.toLowerCase());
  return () => {
    try {
      const u = new URL(location.href);
      return !!hosts?.includes(u.hostname.toLowerCase()) || !!o.paths?.some((p) => pathMatches(p, u.pathname)) || !!o.match?.(u);
    } catch {
      return true; // fail closed: a privacy rule that cannot be evaluated excludes
    }
  };
}
