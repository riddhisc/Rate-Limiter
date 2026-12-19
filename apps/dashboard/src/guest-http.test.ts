import { MemoryControlStore } from "@gatekeeper/control-plane";
import { MemoryAuthStore } from "./auth-store.js";
import { describeGuestHttp } from "./guest-http-suite.js";

describeGuestHttp("in-memory stores", () => ({
  auth: new MemoryAuthStore(),
  control: new MemoryControlStore(),
}));
