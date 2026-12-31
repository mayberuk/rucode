import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SameMachineServer } from "@t3tools/contracts/environment";
import { describe, expect, it } from "vite-plus/test";

import {
  linkStatus,
  machinesSettingsModel,
  type MachineEnvironment,
} from "./machinesSettings.logic";

const personal = EnvironmentId.make("personal");
const work = EnvironmentId.make("work");
const dev = EnvironmentId.make("dev");

function environment(environmentId: EnvironmentId, machineKey: string | null): MachineEnvironment {
  return {
    environmentId,
    label: environmentId,
    machineKey,
    machineLabel: machineKey,
    origin: null,
    platform: null,
    login: environmentId,
    devServer: environmentId === dev,
  };
}

function found(environmentId: EnvironmentId, linked = false): SameMachineServer {
  return {
    environmentId,
    label: environmentId,
    origin: "http://localhost",
    login: `socket-${environmentId}`,
    linked,
  };
}

describe("machines settings grouping", () => {
  it("groups known and discovered logins by machine, using the reported socket owner", () => {
    const laptop = EnvironmentId.make("laptop");
    const { machines } = machinesSettingsModel(
      [
        { ...environment(personal, "devbox"), login: null },
        { ...environment(work, null), login: null },
        environment(laptop, "laptop"),
      ],
      new Map([
        [personal, [found(work)]],
        [work, [found(personal)]],
      ]),
      personal,
    );
    expect(machines.map((machine) => machine.machineLabel)).toEqual(["devbox", "laptop"]);
    expect(machines[0]).toMatchObject({
      thisMachine: true,
      logins: [
        { environmentId: personal, login: "socket-personal", link: undefined },
        { environmentId: work, login: "socket-work", link: { sourceId: personal } },
      ],
    });
  });

  it("picks the known login's server over an impostor on an earlier port", () => {
    const impostor = { ...found(work), login: "mallory", origin: "http://127.0.0.1:3773" };
    const genuine = { ...found(work), login: "work", origin: "http://127.0.0.1:3774" };
    const { machines } = machinesSettingsModel(
      [environment(personal, "devbox"), environment(work, "devbox")],
      new Map([[personal, [impostor, genuine]]]),
      personal,
    );
    expect(machines[0]?.logins[1]?.link?.target).toEqual(genuine);
  });

  it.each([
    ["only another login claims the id", "work", ["mallory"], undefined],
    ["no claim can be told apart", "work", [null, null], undefined],
    ["the client does not know the login", null, ["mallory", "work"], undefined],
    ["the machine cannot name the sole claim's owner", "work", [null], "work"],
  ])("offers the right link when %s", (_, known, claims, expected) => {
    const { machines } = machinesSettingsModel(
      [environment(personal, "devbox"), { ...environment(work, "devbox"), login: known }],
      new Map([[personal, claims.map((login) => ({ ...found(work), login }))]]),
      personal,
    );
    expect(machines[0]?.logins[1]?.link?.target.login).toBe(expected);
  });

  it.each([
    [false, false, "found"],
    [true, false, "forward"],
    [false, true, "found"],
    [true, true, "both"],
  ])("reports forward=%s and reverse=%s as %s", (forward, reverse, status) => {
    expect(
      linkStatus({
        sourceId: personal,
        target: found(work, forward),
        reverse: found(personal, reverse),
      }),
    ).toBe(status);
  });

  it("counts dev servers without adding them to the machines or discovery rows", () => {
    const { machines, devServers } = machinesSettingsModel(
      [environment(personal, "devbox"), environment(dev, "devbox")],
      new Map([[personal, [found(dev)]]]),
      personal,
    );
    expect(
      machines.flatMap(({ logins }) => logins.map(({ environmentId }) => environmentId)),
    ).toEqual([personal]);
    expect(devServers.map(({ environmentId }) => environmentId)).toEqual([dev]);
  });

  it("keeps disconnected environments with unknown machine keys separate when discovery is empty", () => {
    const { machines } = machinesSettingsModel(
      [environment(personal, null), environment(work, null)],
      new Map([[personal, []]]),
      personal,
    );
    expect(
      machines.map(({ logins }) => logins.map(({ environmentId, link }) => [environmentId, link])),
    ).toEqual([[[personal, undefined]], [[work, undefined]]]);
  });
});
