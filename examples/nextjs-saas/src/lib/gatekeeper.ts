import { Gatekeeper } from "@riddhisc/gatekeeper-sdk";

// `next build` imports route modules to collect page data, before any real env exists.
const isBuild = process.env.NEXT_PHASE === "phase-production-build";

function required(name: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (isBuild) return "build-placeholder";
  throw new Error(`Missing ${name}. Copy .env.example to .env.local`);
}

export const gatekeeper = new Gatekeeper({
  apiUrl: isBuild ? "http://localhost:3001" : required("GATEKEEPER_URL"),
  apiKey: required("GATEKEEPER_API_KEY"),
  timeoutMs: 80,
  failMode: process.env.GATEKEEPER_FAIL_MODE === "closed" ? "closed" : "open",
  trustedProxyDepth: Number(process.env.GATEKEEPER_TRUSTED_PROXY_DEPTH ?? 1),
  // If Gatekeeper is unreachable and we fail open, these coarse per-process limits still apply.
  fallback: {
    rules: [
      {
        id: "login-fallback",
        routes: ["/login", "/api/login"],
        algorithm: "fixed_window",
        limit: 3,
        windowMs: 60_000,
      },
      {
        id: "ai-fallback",
        routes: ["/api/ai/*"],
        algorithm: "token_bucket",
        limit: 5,
        windowMs: 60_000,
      },
    ],
  },
  circuitBreaker: { failureThreshold: 3, resetMs: 5000 },
  onError: (e) => {
    console.warn(`[gatekeeper] degraded: ${e.code} ${e.message}`);
  },
});
