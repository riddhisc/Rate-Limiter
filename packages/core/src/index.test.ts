import { describe, expect, it } from "vitest";
import { ALGORITHM_KINDS } from "./index.js";

describe("core scaffold", () => {
  it("exposes the four planned algorithms", () => {
    expect(ALGORITHM_KINDS).toHaveLength(4);
  });
});
