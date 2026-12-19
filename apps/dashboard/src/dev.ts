// Try the dashboard on your own machine with no database and no Redis: everything is kept in memory
// and lost when you stop it. Run: pnpm --filter @gatekeeper/dashboard dev:memory
import { ControlPlane, MemoryControlStore } from "@gatekeeper/control-plane";
import { createApp } from "./app.js";
import { reapGuests } from "./guest.js";
import { MemoryAuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";
import { createMailer } from "./mailer.js";
import { loadSecretBox } from "./mfa-crypto.js";

const cp = new ControlPlane({
  store: new MemoryControlStore(),
  publisher: {
    publishSnapshot: () => Promise.resolve(),
    setKeyProjection: () => Promise.resolve(),
    revokeKey: () => Promise.resolve(),
  },
  pepper: "local-development-only",
});
const port = Number(process.env.PORT ?? 3002);
// Emails are printed in this terminal. This entry point is for local use only.
const mfaKeys = loadSecretBox(process.env, false);
if (mfaKeys.warning !== undefined) console.warn(mfaKeys.warning);
const auth = new AuthService({
  store: new MemoryAuthStore(),
  mailer: createMailer(process.env),
  mfa: mfaKeys.box,
  baseUrl: `http://localhost:${String(port)}`,
});
const server = createApp({
  cp,
  auth,
  secureCookies: false,
  requireVerifiedEmail: false,
  demo: {},
});
setInterval(() => {
  reapGuests({ auth, cp }).catch((error: unknown) => {
    console.warn("[guests]", error);
  });
}, 60_000).unref();
server.listen(port, "127.0.0.1", () => {
  console.log(
    `Gatekeeper dashboard (in-memory, nothing is saved): http://localhost:${String(port)}`,
  );
});
