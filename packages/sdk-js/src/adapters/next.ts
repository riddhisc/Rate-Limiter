import type { Gatekeeper } from "../client.js";
import { guard, type GuardOptions, type GuardResult } from "./fetch.js";

/**
 * Next.js middleware helper. It returns the guard result; compose it with NextResponse yourself so
 * the SDK needs no dependency on `next`:
 *
 *   const gate = createGate(gk, { route: "/api/public" });
 *   export async function middleware(req: NextRequest) {
 *     const g = await gate(req);
 *     if (g.response) return g.response;
 *     return NextResponse.next({ headers: g.headers });
 *   }
 */
export function createGate(
  gk: Gatekeeper,
  options: GuardOptions = {},
): (req: Request) => Promise<GuardResult> {
  return (req) => guard(gk, req, options);
}
