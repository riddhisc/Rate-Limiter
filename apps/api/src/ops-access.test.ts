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
  it("refuses everyone when a token is required but none is configured", () => {
    expect(opsAccess(undefined, undefined, true)).toBe("denied");
    expect(opsAccess("", "Bearer anything", true)).toBe("denied");
    expect(opsAccess(undefined, "Bearer ", true)).toBe("denied");
  });
  it("is unchanged by `required` once a token is configured", () => {
    expect(opsAccess("s3cret", "Bearer s3cret", true)).toBe("granted");
    expect(opsAccess("s3cret", "Bearer nope", true)).toBe("denied");
  });
});
