import { MemoryAuthStore } from "./auth-store.js";
import { describeMfaStore } from "./mfa-store-contract.js";

describeMfaStore("in-memory store", () => new MemoryAuthStore());
