import { withGatekeeper } from "@riddhisc/gatekeeper-sdk";
import { checkCredentials } from "@/lib/auth";
import { gatekeeper } from "@/lib/gatekeeper";

/** JSON twin of the login form so scripts (and the attack demo) can hit the same protected logic. */
export const POST = withGatekeeper(gatekeeper, async (req: Request) => {
  const { email, password } = (await req.json()) as { email?: string; password?: string };
  const ok = checkCredentials(email ?? "", password ?? "");
  return Response.json(ok ? { ok: true } : { ok: false, error: "invalid_credentials" }, {
    status: ok ? 200 : 401,
  });
});
