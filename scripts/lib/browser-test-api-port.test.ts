import { describe, expect, it } from "vite-plus/test";
import * as Hash from "effect/Hash";

import { browserTestApiPort } from "./browser-test-api-port.ts";

const hashed = (dir: string) => 20_000 + ((Hash.string(dir) >>> 0) % 4_000);

describe("browserTestApiPort", () => {
  it.each(["1024", "24123", "65535"])(
    "returns AIRSPACE_PORT_BASE_WEB_BROWSER_API %s as is",
    (value) => {
      expect(browserTestApiPort({ AIRSPACE_PORT_BASE_WEB_BROWSER_API: value }, "/checkout")).toBe(
        Number(value),
      );
    },
  );

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["non-numeric", "abc"],
    ["fractional", "24123.5"],
    ["negative", "-24123"],
    ["zero", "0"],
    ["one below 1024", "1023"],
    ["one above 65535", "65536"],
  ])(
    "falls back to the checkout hash when AIRSPACE_PORT_BASE_WEB_BROWSER_API is %s",
    (_label, value) => {
      expect(browserTestApiPort({ AIRSPACE_PORT_BASE_WEB_BROWSER_API: value }, "/checkout")).toBe(
        hashed("/checkout"),
      );
    },
  );

  it("falls back when AIRSPACE_PORT_BASE_WEB_BROWSER_API is absent from the environment", () => {
    expect(browserTestApiPort({}, "/checkout")).toBe(hashed("/checkout"));
  });

  it("ignores the generic AIRSPACE_PORT_BASE, which is the first lease of any resource", () => {
    expect(browserTestApiPort({ AIRSPACE_PORT_BASE: "24123" }, "/checkout")).toBe(
      hashed("/checkout"),
    );
  });

  it("prefers AIRSPACE_PORT_BASE_WEB_BROWSER_API over the generic AIRSPACE_PORT_BASE", () => {
    expect(
      browserTestApiPort(
        { AIRSPACE_PORT_BASE: "24123", AIRSPACE_PORT_BASE_WEB_BROWSER_API: "25000" },
        "/checkout",
      ),
    ).toBe(25_000);
  });

  it("derives the fallback from the checkout directory, deterministically, in 20000-23999", () => {
    const dirs = [
      "/home/a/rucode",
      "/home/a/rucode-worktrees/feature",
      "/srv/ci/build-17/apps/web",
      "/opt/x",
    ];
    for (const dir of dirs) {
      const port = browserTestApiPort({}, dir);
      expect(port).toBe(hashed(dir));
      expect(browserTestApiPort({}, dir)).toBe(port);
      expect(port).toBeGreaterThanOrEqual(20_000);
      expect(port).toBeLessThanOrEqual(23_999);
    }
    expect(new Set(dirs.map((dir) => browserTestApiPort({}, dir))).size).toBeGreaterThan(1);
  });
});
