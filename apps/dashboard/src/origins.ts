/**
 * DASHBOARD_ORIGIN: the exact address or addresses the dashboard is served from.
 *
 * One value is the normal case. A short comma-separated list lets a server answer on two addresses
 * for a while, for example the new custom domain and the old onrender.com address during a move.
 * The first entry is the canonical one: it is the address used in emailed links. A write is
 * accepted only if its Origin header is exactly one of the entries (string equality: no wildcards,
 * no pattern, no "ends with"), so a look-alike host, another port or http instead of https is refused.
 */

const MAX_ORIGINS = 3;
// scheme://host[:port], lower case, and nothing else: no path, no trailing slash, no wildcard.
const ORIGIN =
  /^https?:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;

/** Parse the setting. An unset or empty value gives an empty list (the caller decides if that is allowed). */
export function parseOrigins(value: string | undefined, production: boolean): readonly string[] {
  if (value === undefined || value.trim() === "") return [];
  const entries = value.split(",").map((entry) => entry.trim());
  if (entries.length > MAX_ORIGINS)
    throw new Error(
      `DASHBOARD_ORIGIN lists ${String(entries.length)} addresses; at most ${String(MAX_ORIGINS)} are allowed`,
    );
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!ORIGIN.test(entry))
      throw new Error(
        `DASHBOARD_ORIGIN entry "${entry}" is not an exact origin: use scheme://host[:port] in lower case, with no path, no trailing slash and no wildcard`,
      );
    if (production && !entry.startsWith("https://"))
      throw new Error(`DASHBOARD_ORIGIN entry "${entry}" must use https in production`);
    if (seen.has(entry)) throw new Error(`DASHBOARD_ORIGIN lists "${entry}" twice`);
    seen.add(entry);
  }
  return entries;
}

/** The address used in emailed links: the first entry. */
export function canonicalOrigin(origins: readonly string[]): string | undefined {
  return origins[0];
}

/** True only for an exact match with one of the entries. */
export function isAllowedOrigin(origins: readonly string[], origin: string): boolean {
  return origins.includes(origin);
}

/** One line for the start-up log: which origins may write. They are configuration, never shown to visitors. */
export function allowedOriginsLine(list: readonly string[]): string {
  return list.length === 0
    ? "write origin check: no DASHBOARD_ORIGIN set, accepting only the request's own host"
    : `write origin check: accepting ${list.join(", ")}`;
}

/**
 * Parses LEGACY_HOSTS: exact host names (no scheme, port, path or wildcard) whose page requests are
 * redirected to the canonical address. Empty or unset means none. Throws on a malformed entry, so a
 * typo stops the start instead of silently redirecting nothing.
 */
export function parseLegacyHosts(
  value: string | undefined,
  canonical: string | undefined,
): readonly string[] {
  const entries = (value ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e !== "");
  if (entries.length > 3) throw new Error("LEGACY_HOSTS lists at most 3 host names");
  const seen = new Set<string>();
  const canonicalHost = canonical === undefined ? undefined : new URL(canonical).hostname;
  for (const host of entries) {
    if (
      !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
        host,
      )
    )
      throw new Error(`LEGACY_HOSTS entry "${host}" is not a plain lower-case host name`);
    if (seen.has(host)) throw new Error(`LEGACY_HOSTS lists "${host}" twice`);
    if (host === canonicalHost)
      throw new Error(`LEGACY_HOSTS must not list the canonical host "${host}" (redirect loop)`);
    seen.add(host);
  }
  if (entries.length > 0 && canonical === undefined)
    throw new Error("LEGACY_HOSTS needs DASHBOARD_ORIGIN, because that is where visitors go");
  return entries;
}

/** The host name of a Host header, lower-case and without a port. Empty when it is unusable. */
export function hostnameOf(hostHeader: string | undefined): string {
  if (hostHeader === undefined || hostHeader.length > 255) return "";
  const host = hostHeader.trim().toLowerCase();
  if (host.startsWith("[")) return ""; // IPv6 literals are never a legacy host
  const colon = host.lastIndexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
}
