// Try the dashboard on your own machine with no database and no Redis: everything is kept in memory
// and lost when you stop it. Run: pnpm --filter @gatekeeper/dashboard dev:memory
import { ControlPlane, MemoryControlStore } from "@gatekeeper/control-plane";
import { createApp } from "./app.js";
import { MemoryAuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";
import { createMailer } from "./mailer.js";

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
const auth = new AuthService({
  store: new MemoryAuthStore(),
  mailer: createMailer(process.env),
  baseUrl: `http://localhost:${String(port)}`,
});
const server = createApp({ cp, auth, secureCookies: false, requireVerifiedEmail: false });
server.listen(port, "127.0.0.1", () => {
  console.log(
    `Gatekeeper dashboard (in-memory, nothing is saved): http://localhost:${String(port)}`,
  );
});
