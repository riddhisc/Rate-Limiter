import { MemoryAuthStore } from "./auth-store.js";
import { describeMfaHttp } from "./mfa-http-suite.js";

describeMfaHttp("in-memory store", () => new MemoryAuthStore());
