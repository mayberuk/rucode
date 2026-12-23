// oxlint-disable effecttsgo/node-builtin-import -- Reads airspace.toml from disk to check the port variable name against it.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import { browserTestApiPort } from "./browser-test-api-port.ts";

// 20_000 + (djb2-xor hash of "/checkout", as effect/Hash computes it, as uint32) % 4_000.
// A changed formula moves every checkout's port, so it must fail here.
const CHECKOUT_PORT = 20_386;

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
        CHECKOUT_PORT,
      );
    },
  );

  it("falls back when AIRSPACE_PORT_BASE_WEB_BROWSER_API is absent from the environment", () => {
    expect(browserTestApiPort({}, "/checkout")).toBe(CHECKOUT_PORT);
  });

  it("ignores the generic AIRSPACE_PORT_BASE, which is the first lease of any resource", () => {
    expect(browserTestApiPort({ AIRSPACE_PORT_BASE: "24123" }, "/checkout")).toBe(CHECKOUT_PORT);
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
    expect(browserTestApiPort({}, "/checkout")).toBe(CHECKOUT_PORT);
    for (const dir of dirs) {
      const port = browserTestApiPort({}, dir);
      expect(browserTestApiPort({}, dir)).toBe(port);
      expect(port).toBeGreaterThanOrEqual(20_000);
      expect(port).toBeLessThanOrEqual(23_999);
    }
    expect(new Set(dirs.map((dir) => browserTestApiPort({}, dir))).size).toBeGreaterThan(1);
  });

  it("reads the variable airspace derives from the ports resource in airspace.toml", () => {
    const toml = NodeFS.readFileSync(new URL("../../airspace.toml", import.meta.url), "utf8");
    const resources = [...toml.matchAll(/^\[resources\.([\w-]+)\]\s*\nports\s*=/gm)].map(
      (match) => match[1],
    );
    expect(resources).toEqual(["web-browser-api"]);
    const key = `AIRSPACE_PORT_BASE_${resources[0]!.toUpperCase().replaceAll("-", "_")}`;
    expect(browserTestApiPort({ [key]: "24123" }, "/checkout")).toBe(24_123);
  });
});
