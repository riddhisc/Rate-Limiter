import { describe, expect, it } from "vitest";
import { opsAccess } from "./ops-access.js";

describe("opsAccess", () => {
  it("is open when no token is configured", () => {
    expect(opsAccess(undefined, undefined)).toBe("open");
    expect(opsAccess("", "Bearer anything")).toBe("open");
  });
  it("grants only the exact bearer token", () => {
    expect(opsAccess("s3cret", "Bearer s3cret")).toBe("granted");
    expect(opsAccess("s3cret", "bearer s3cret")).toBe("granted");
    expect(opsAccess("s3cret", "Bearer s3cre")).toBe("denied");
    expect(opsAccess("s3cret", "Bearer s3cret-and-more")).toBe("denied");
    expect(opsAccess("s3cret", "s3cret")).toBe("denied");
    expect(opsAccess("s3cret", undefined)).toBe("denied");
  });
});
