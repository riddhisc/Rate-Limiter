import { withGatekeeper } from "@riddhisc/gatekeeper-sdk";
import { gatekeeper } from "@/lib/gatekeeper";
import { fakeCompletion } from "@/lib/llm";

/**
 * Paid-style endpoint. Each allowed call costs money, so the limiter keys on the signed-in user
 * (falling back to IP) and applies that user's plan.
 * DEMO ONLY: x-demo-user / x-demo-plan are client-supplied. In a real app read both from the session.
 */
export const POST = withGatekeeper(
  gatekeeper,
  async (req: Request) => {
    const { prompt } = (await req.json()) as { prompt?: string };
    return Response.json(fakeCompletion(prompt ?? ""));
  },
  {
    subject: (req, ip) => {
      const user = req.headers.get("x-demo-user");
      return user === null ? { type: "ip", value: ip } : { type: "user", value: user };
    },
    plan: (req) => req.headers.get("x-demo-plan") ?? undefined,
  },
);
