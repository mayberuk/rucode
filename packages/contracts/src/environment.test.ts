import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor, SameMachineServer } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeSameMachineServer = Schema.decodeUnknownSync(SameMachineServer);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("decodes the full legacy descriptor with no host or dev marker", () => {
    expect(decodeDescriptor(descriptor)).toEqual(descriptor);
  });

  it.each([
    { machineKey: "56f9032bb6288093c17f4efbb656de2c", devServer: false },
    { machineKey: null, devServer: true },
  ])(
    "keeps the public host and dev marker with machine key $machineKey",
    ({ machineKey, devServer }) => {
      const host = { machineKey, machineLabel: "devbox" };
      expect(
        decodeDescriptor({ ...descriptor, host: { ...host, login: "biruk" }, devServer }),
      ).toEqual({ ...descriptor, host, devServer });
    },
  );

  it.each([
    { host: null },
    { host: { machineLabel: "devbox" } },
    { host: { machineKey: null } },
    { host: { machineKey: 4, machineLabel: "devbox" } },
    { host: { machineKey: null, machineLabel: false } },
    { devServer: "true" },
  ])("rejects malformed machine identity fields %j", (fields) => {
    expect(() => decodeDescriptor({ ...descriptor, ...fields })).toThrow();
  });

  it.each(["linkUsageRead", "threadAccountChoice"] as const)(
    "keeps %s only when advertised",
    (capability) => {
      expect(decodeDescriptor(descriptor).capabilities).not.toHaveProperty(capability);
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, [capability]: true },
        }).capabilities[capability],
      ).toBe(true);
      expect(() =>
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, [capability]: "yes" },
        }),
      ).toThrow();
    },
  );

  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});

describe("SameMachineServer", () => {
  const server = {
    environmentId: "environment-work",
    label: "devbox",
    origin: "http://127.0.0.1:3774",
    login: "work",
    linked: false,
  } as const;

  it.each([
    { login: "work", linked: false },
    { login: null, linked: true },
  ])("decodes a server with login $login and linked $linked", (fields) => {
    expect(decodeSameMachineServer({ ...server, ...fields })).toEqual({ ...server, ...fields });
  });

  it.each([
    { environmentId: undefined },
    { origin: "" },
    { origin: undefined },
    { login: undefined },
    { login: 1000 },
    { linked: undefined },
    { linked: "false" },
  ])("rejects a server with %j", (fields) => {
    expect(() => decodeSameMachineServer({ ...server, ...fields })).toThrow();
  });
});
