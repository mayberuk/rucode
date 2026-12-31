import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  findServerUpdates,
  serverUpdatesKey,
  updateServers,
  updateServersResultText,
  type UpdatableMachine,
} from "./updateServers.ts";

function machine(
  id: string,
  serverVersion: string,
  overrides: Partial<UpdatableMachine> & { readonly selfUpdate?: "boot-service" | null } = {},
): UpdatableMachine {
  const { selfUpdate = "boot-service", ...rest } = overrides;
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate === null ? {} : { serverSelfUpdate: selfUpdate }),
        },
      } as NonNullable<UpdatableMachine["serverConfig"]>["environment"],
    },
    connected: true,
    canMaintain: true,
    updateState: { status: "idle" },
    ...rest,
  };
}

describe("findServerUpdates", () => {
  it("leaves out a server that already waits to install this release once idle", async () => {
    const waiting = (id: string, targetVersion: string) =>
      machine(id, "2.0.0", {
        updateState: {
          status: "waiting",
          fromVersion: "2.0.0",
          targetVersion,
          waitingFor: [],
          unreadable: false,
        },
      });
    const machines = [waiting("same", "2.1.0"), waiting("older", "2.0.5")];

    const { plan, issues } = await findServerUpdates(machines, {
      findUpdate: async () => "2.1.0",
      errorText: String,
    });

    expect(plan.map(({ label }) => label)).toEqual(["older"]);
    expect(issues).toEqual([{ label: "same", reason: "updates when idle" }]);
    expect(serverUpdatesKey([waiting("same", "2.1.0")])).not.toBe(
      serverUpdatesKey([machine("same", "2.0.0")]),
    );
  });
});

describe("updateServers", () => {
  it("moves each server along its own channel and reports the ones it could not update", async () => {
    const newest: Record<string, string | null> = {
      "2.0.0": "2.1.0",
      "2.1.0": null,
      "2.2.0-nightly.20261201.1": "2.2.0-nightly.20261202.1",
    };
    const asked: string[][] = [];
    const result = await updateServers(
      [
        machine("stable", "2.0.0"),
        machine("nightly", "2.2.0-nightly.20261201.1"),
        machine("current", "2.1.0"),
        machine("offline", "2.0.0", { connected: false }),
        machine("manual", "2.0.0", { selfUpdate: null }),
        machine("viewer", "2.0.0", { canMaintain: false }),
        machine("fails", "2.0.0"),
        machine("raced", "2.0.0"),
      ],
      {
        findUpdate: async (version) => newest[version] ?? null,
        confirm: async (servers) => {
          asked.push(servers.map(({ label, targetVersion }) => `${label} ${targetVersion}`));
          return true;
        },
        // Another client updated this one while the question was open.
        runningVersion: (environmentId) => (environmentId === "raced" ? "2.1.0" : "2.0.0"),
        update: async ({ label }) =>
          label === "fails" || label === "raced" ? "not a newer version" : null,
        errorText: String,
      },
    );

    expect(asked.map((servers) => servers.toSorted())).toEqual([
      ["fails 2.1.0", "nightly 2.2.0-nightly.20261202.1", "raced 2.1.0", "stable 2.1.0"],
    ]);
    expect(result?.updated).toBe(2);
    expect(updateServersResultText(result!)).toMatchObject({
      summary: "Updated 2 servers.",
      problem: "3 servers were not updated",
    });
    expect(result?.issues.map(({ label }) => label).toSorted()).toEqual([
      "fails",
      "manual",
      "viewer",
    ]);
  });
});
