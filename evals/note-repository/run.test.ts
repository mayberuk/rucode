import { describe, expect, it } from "vite-plus/test";

import { gradeRepository, knownRepositories, noteRepositoryCases } from "./cases.ts";

describe("gradeRepository", () => {
  it.each([
    ["acme/storefront", "acme/storefront", "right"],
    [null, null, "empty"],
    ["acme/storefront", null, "missed"],
    ["acme/storefront", "acme/toolbelt", "wrong"],
    [null, "acme/toolbelt", "wrong"],
  ] as const)("grades %s filled as %s as %s", (expected, filled, grade) => {
    expect(gradeRepository(expected, filled)).toBe(grade);
  });

  it("expects only repositories the cases offer", () => {
    const names = knownRepositories.map(({ name }) => name);
    for (const { expected } of noteRepositoryCases) {
      if (expected !== null) expect(names).toContain(expected);
    }
  });
});
