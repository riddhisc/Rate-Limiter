// Try the dashboard on your own machine with no database and no Redis: everything is kept in memory
// and lost when you stop it. Run: pnpm --filter @gatekeeper/dashboard dev:memory
import { ControlPlane, MemoryControlStore } from "@gatekeeper/control-plane";
import { createApp } from "./app.js";
import { MemoryAuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";

const cp = new ControlPlane({
  store: new MemoryControlStore(),
  publisher: {
    publishSnapshot: () => Promise.resolve(),
    setKeyProjection: () => Promise.resolve(),
    revokeKey: () => Promise.resolve(),
  },
  pepper: "local-development-only",
});
const server = createApp({
  cp,
  auth: new AuthService({ store: new MemoryAuthStore() }),
  secureCookies: false,
});
const port = Number(process.env.PORT ?? 3002);
server.listen(port, "127.0.0.1", () => {
  console.log(
    `Gatekeeper dashboard (in-memory, nothing is saved): http://localhost:${String(port)}`,
  );
});
