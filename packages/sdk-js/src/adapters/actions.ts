import type { Gatekeeper } from "../client.js";
import type { HeaderSource } from "../ip.js";
import type { SubjectInput } from "../types.js";
import { RateLimitError } from "../types.js";
import { clientIp, ipSubject } from "./context.js";

export interface ActionOptions<A extends unknown[]> {
  /** Stable name used to select the rule, e.g. "/login" or "action:login". */
  route: string;
  /** Pass `headers` from "next/headers": `() => headers()`. */
  getHeaders: () => HeaderSource | Promise<HeaderSource>;
  subject?: (ctx: { ip: string; args: A }) => SubjectInput | Promise<SubjectInput>;
  plan?: (ctx: { args: A }) => string | undefined;
}

/**
 * Wraps a Server Action. When the request is not allowed it throws RateLimitError (catch it in the
 * action's caller or error boundary and show `error.retryAfterSeconds` to the user).
 */
export function protectAction<A extends unknown[], R>(
  gk: Gatekeeper,
  action: (...args: A) => Promise<R>,
  options: ActionOptions<A>,
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const headers = await options.getHeaders();
    const ip = clientIp(gk, headers);
    const subject = options.subject ? await options.subject({ ip, args }) : ipSubject(ip);
    const plan = options.plan?.({ args });
    const decision = await gk.check({
      subject,
      route: options.route,
      method: "POST",
      ...(plan === undefined ? {} : { plan }),
    });
    if (!decision.allowed) throw new RateLimitError(decision);
    return action(...args);
  };
}
