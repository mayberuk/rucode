import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceConfig, ProviderInstanceEnvironmentVariable } from "./providerInstance.ts";

const decodeEnvironmentVariable = Schema.decodeUnknownSync(ProviderInstanceEnvironmentVariable);
const decodeInstance = Schema.decodeUnknownSync(ProviderInstanceConfig);
const encodeInstance = Schema.encodeSync(ProviderInstanceConfig);

describe("ProviderInstanceEnvironmentVariable", () => {
  it("treats a stored reference as sensitive even when the flag is missing or false", () => {
    const secret = { provider: "onepassword", reference: "op://Private/item/field" };
    expect(decodeEnvironmentVariable({ name: "API_KEY", secret })).toMatchObject({
      value: secret,
      sensitive: true,
    });
    expect(decodeEnvironmentVariable({ name: "API_KEY", sensitive: false, secret }).sensitive).toBe(
      true,
    );
  });
});

describe("ProviderInstanceConfig", () => {
  it.each([
    ["without a delegate profile", { driver: "codex", displayName: "Codex", enabled: true }],
    [
      "with a delegate profile",
      {
        driver: "claudeAgent",
        delegateProfile: {
          name: "reviewer",
          roles: ["implementation", "research", "review", "design", "test", "general"],
          model: "claude-opus-5-6",
          options: [
            { id: "effort", value: "high" },
            { id: "fastMode", value: true },
          ],
        },
      },
    ],
    [
      "with only the profile fields it needs",
      { driver: "codex", delegateProfile: { name: "builder", model: "gpt-6.1-sol" } },
    ],
  ])("round-trips an instance %s unchanged", (_name, stored) => {
    const decoded = decodeInstance(stored);
    expect(decoded).toEqual(stored);
    expect(encodeInstance(decoded)).toEqual(stored);
  });

  it.each([
    ["an unknown role", { name: "reviewer", roles: ["reviewer"], model: "claude-opus-5-6" }],
    ["no model", { name: "reviewer" }],
    ["a blank name", { name: " ", model: "claude-opus-5-6" }],
  ])("refuses a delegate profile with %s", (_name, delegateProfile) => {
    expect(() => decodeInstance({ driver: "claudeAgent", delegateProfile })).toThrow();
  });
});
