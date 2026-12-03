export { Gatekeeper } from "./client.js";
export { CircuitBreaker, type BreakerState } from "./breaker.js";
export { LocalFallback } from "./fallback.js";
export {
  resolveClientIp,
  normaliseIp,
  type IpResult,
  type IpOptions,
  type HeaderSource,
} from "./ip.js";
export { rateLimitHeaders, denialResponse, denialStatus, denialBody } from "./headers.js";
export { expressMiddleware, type ExpressOptions } from "./adapters/express.js";
export { guard, withGatekeeper, type GuardOptions, type GuardResult } from "./adapters/fetch.js";
export { createGate } from "./adapters/next.js";
export { protectAction, type ActionOptions } from "./adapters/actions.js";
export * from "./types.js";
