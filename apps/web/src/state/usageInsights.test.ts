import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UsageFleetRead,
  UsageLedgerStatus,
  UsageMachine,
  UsageMachineAnswer,
  UsageReadRequest,
  UsageTotals,
} from "@t3tools/contracts/usageLedger";
import { mergeLedgerAnswers } from "@t3tools/shared/usageInsights";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { fleetView, refreshAccountReads, usageInsights } from "./usageInsights";

const at = DateTime.makeUnsafe("2026-12-17T14:05:00Z");
const devbox = EnvironmentId.make("devbox-biruk");
const work = EnvironmentId.make("devbox-work");
const macbook = EnvironmentId.make("macbook");

const totals = (costUsd: number): UsageTotals => ({
  tokens: { input: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 1, reasoning: 0 },
  costUsd,
  requests: 1,
  unpricedRequests: 0,
  sessions: 1,
  activeHours: 0,
});

const status = (
  state: UsageLedgerStatus["state"],
  reason: UsageLedgerStatus["reason"] = null,
): UsageLedgerStatus => ({ state, reason, lastIngestAt: null, otelReceiver: "listening" });

const answer = (
  environmentId: EnvironmentId,
  costUsd: number,
  ledgerStatus: UsageLedgerStatus,
): UsageMachineAnswer => ({
  environmentId,
  asOf: at,
  status: ledgerStatus,
  body: {
    _tag: "ledger",
    result: {
      totals: totals(costUsd),
      previousTotals: null,
      groups: [],
      series: [],
      oldestRecordAt: null,
    },
  },
});

const machine = (
  environmentId: EnvironmentId,
  label: string,
  state: UsageMachine["state"],
): UsageMachine => ({ environmentId, label, state, lastSeenAt: at });

const read = (
  machines: ReadonlyArray<UsageMachine>,
  answers: ReadonlyArray<UsageMachineAnswer>,
): UsageFleetRead => ({
  asOf: at,
  partial: machines.some((entry) => entry.state !== "answered"),
  machines,
  answers,
});

describe("fleetView", () => {
  it("has no figures and no machines while nothing has answered", () => {
    expect(
      fleetView({ read: null, pending: true, failedEnvironments: [] }, mergeLedgerAnswers),
    ).toEqual({
      value: null,
      pending: true,
      asOf: null,
      machines: [],
      missingMachines: [],
      unavailable: [],
      allUnavailable: false,
      backfilling: false,
      failedEnvironments: [],
    });
  });

  it("lists the machines that did not answer beside the answered figures", () => {
    const offline = machine(macbook, "MacBook", "offline");
    const failed = machine(work, "devbox · work", "failed");
    const view = fleetView(
      {
        read: read(
          [machine(devbox, "devbox · biruk", "answered"), offline, failed],
          [answer(devbox, 12.5, status("ready"))],
        ),
        pending: false,
        failedEnvironments: [],
      },
      mergeLedgerAnswers,
    );
    expect(view.value?.totals.costUsd).toBe(12.5);
    expect(view.missingMachines).toEqual([offline, failed]);
    expect(view.allUnavailable).toBe(false);
  });

  it("leaves a machine without a ledger out of the figures and names its reason", () => {
    const view = fleetView(
      {
        read: read(
          [
            machine(devbox, "devbox · biruk", "answered"),
            machine(work, "devbox · work", "answered"),
          ],
          [
            answer(devbox, 12.5, status("ready")),
            answer(work, 99, status("unavailable", "newerFormat")),
          ],
        ),
        pending: false,
        failedEnvironments: [],
      },
      mergeLedgerAnswers,
    );
    expect(view.value?.totals.costUsd).toBe(12.5);
    expect(view.unavailable).toEqual([
      { environmentId: work, label: "devbox · work", reason: "newerFormat" },
    ]);
    expect(view.allUnavailable).toBe(false);
  });

  it("says every machine is unavailable only when no answering machine has a ledger", () => {
    const view = fleetView(
      {
        read: read(
          [
            machine(devbox, "devbox · biruk", "answered"),
            machine(work, "devbox · work", "answered"),
          ],
          [
            answer(devbox, 1, status("unavailable", "openFailed")),
            answer(work, 2, status("unavailable", "newerFormat")),
          ],
        ),
        pending: false,
        failedEnvironments: [],
      },
      mergeLedgerAnswers,
    );
    expect(view.value).toBeNull();
    expect(view.allUnavailable).toBe(true);
    expect(view.unavailable.map((entry) => entry.reason)).toEqual(["openFailed", "newerFormat"]);
  });

  it("says the history is still being read while any usable machine is backfilling", () => {
    const view = (...states: ReadonlyArray<UsageLedgerStatus["state"]>) =>
      fleetView(
        {
          read: read(
            [
              machine(devbox, "devbox · biruk", "answered"),
              machine(work, "devbox · work", "answered"),
            ],
            [answer(devbox, 1, status(states[0]!)), answer(work, 2, status(states[1]!))],
          ),
          pending: false,
          failedEnvironments: [],
        },
        mergeLedgerAnswers,
      );
    expect(view("ready", "backfilling").backfilling).toBe(true);
    expect(view("backfilling", "backfilling").backfilling).toBe(true);
    expect(view("ready", "ready").backfilling).toBe(false);
    expect(view("backfilling", "unavailable").backfilling).toBe(true);
    expect(view("unavailable", "unavailable").backfilling).toBe(false);
  });

  it("passes on the environments whose read failed", () => {
    expect(
      fleetView({ read: null, pending: false, failedEnvironments: [macbook] }, mergeLedgerAnswers)
        .failedEnvironments,
    ).toEqual([macbook]);
  });
});

describe("refreshAccountReads", () => {
  it("re-reads what is on screen, the opened windows included, and asks for nothing else", () => {
    const weekly = {
      windowId: "seven_day",
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent: 40,
      resetsAt: null,
      windowDurationMins: null,
      observedAt: at,
      stale: false,
      pointsPerHour: null,
      pace: null,
      runsOutAt: null,
      unusedAtResetPercent: null,
    };
    const accounts: UsageFleetRead = {
      ...read([], []),
      answers: [
        {
          environmentId: devbox,
          asOf: at,
          status: status("ready"),
          body: {
            _tag: "accounts",
            result: [
              {
                accountKey: AccountKey.make("acct-main"),
                providerInstanceIds: [],
                windows: [weekly, { ...weekly, windowId: "five_hour", kind: "session" }],
                limitedUntil: null,
                activeSessions: 0,
                lastReadingAt: at,
              },
            ],
          },
        },
      ],
    };
    const asked: string[] = [];
    const atoms = Atom.family((key: string) =>
      Atom.make(() => {
        asked.push(key);
        return AsyncResult.success(accounts);
      }),
    );
    const nameOf = (environmentId: EnvironmentId, request: UsageReadRequest) =>
      [environmentId, request._tag, request._tag === "window" ? request.query.windowId : ""]
        .filter(Boolean)
        .join(" ");
    using _reads = vi
      .spyOn(usageInsights, "read")
      .mockImplementation(({ environmentId, request }) => atoms(nameOf(environmentId, request)));
    const shown = [
      "devbox-biruk accounts",
      "devbox-biruk activity",
      "devbox-biruk window five_hour",
    ];
    const unmount = shown.map((key) => appAtomRegistry.mount(atoms(key)));
    asked.length = 0;

    refreshAccountReads([devbox, macbook]);
    expect(asked.toSorted()).toEqual(shown);
    for (const release of unmount) release();
  });
});
