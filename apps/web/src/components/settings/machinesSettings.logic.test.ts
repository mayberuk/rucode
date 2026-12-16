import { EnvironmentId, type SameMachineServer } from "@t3tools/contracts";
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
      [environment(personal, "devbox"), environment(work, null), environment(laptop, "laptop")],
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
