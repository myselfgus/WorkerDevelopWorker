import { describe, expect, it } from "vitest";
import { requireSlug, safeRelativePath } from "../src/lib/ids";

describe("workspace identifiers", () => {
  it("accepts stable project slugs", () => {
    expect(requireSlug("worker-developer-1")).toBe("worker-developer-1");
  });

  it("rejects traversal and invalid slugs", () => {
    expect(() => safeRelativePath("src/../../secret")).toThrow("Unsafe path");
    expect(() => requireSlug("Two Words")).toThrow();
  });

  it("normalizes a leading slash without changing the project root", () => {
    expect(safeRelativePath("/src/index.ts")).toBe("src/index.ts");
  });
});
