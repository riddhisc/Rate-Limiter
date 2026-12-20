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
