import {
  AccountKey,
  AccountPoolKey,
  EnvironmentId,
  ProviderInstanceId,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
  type AccountSignInStatus,
  type MachineAccountScope,
  type UsageAccountReading,
} from "@t3tools/contracts";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  canvasDropVerdict,
  canvasEdges,
  canvasEscapeStep,
  canvasLayout,
  canvasMachineId,
  canvasNeighbourhood,
  canvasPoolId,
  defaultCanvasLayout,
  fitCanvasView,
  fiveHourMeter,
  machineSignInStatus,
  nudgeCanvasNode,
  signInLineLabel,
  signInLineStyle,
  type CanvasEscapeState,
  type CanvasShape,
} from "./accountsCanvas.logic";

const devboxBiruk = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macBook = EnvironmentId.make("macbook");
const spareMachine = EnvironmentId.make("spare-machine");
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const personalCodex = AccountPoolKey.make("codex:personal");
const workClaude = AccountPoolKey.make("claudeAgent:org:org-work");
const mainKey = AccountKey.make("claudeAgent:1111111111111111:none");
const spareKey = AccountKey.make("claudeAgent:2222222222222222:none");
const workKey = AccountKey.make("claudeAgent:3333333333333333:org-work");
const proKey = AccountKey.make("codex:6666666666666666:none");
const plusKey = AccountKey.make("codex:7777777777777777:none");
const NOW = DateTime.makeUnsafe("2026-12-17T14:05:00Z");
const HOUR = 3_600_000;
const at = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);

function entry(key: AccountKey, work = false): AccountRegistryEntry {
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    organizationId: work ? "org-work" : null,
    planKind: work ? "organization" : "individual",
    plan: work ? "team" : "max",
    scope: work ? "work" : "personal",
    label: null,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
  };
}

function signIn(
  accountKey: AccountKey,
  instance: string,
  status: AccountSignInStatus = "signedIn",
): AccountSignIn {
  return {
    instanceId: ProviderInstanceId.make(instance),
    accountKey,
    origin: "adopted",
    status,
    mismatchKind: status === "mismatch" ? "otherOrganization" : null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: status === "signedIn" || status === "expiring",
    checkedAt: null,
  };
}

function snapshot(
  environmentId: EnvironmentId,
  machineScope: MachineAccountScope,
  accounts: ReadonlyArray<AccountRegistryEntry>,
  signIns: ReadonlyArray<AccountSignIn>,
): AccountRegistrySnapshot {
  return { environmentId, machineScope, accounts, pools: [], signIns };
}

const main = entry(mainKey);
const work = entry(workKey, true);
const fleet = mergeAccountFleet([
  snapshot(
    devboxBiruk,
    "personal",
    [main, entry(spareKey), entry(proKey), entry(plusKey)],
    [
      signIn(mainKey, "claudeAgent"),
      signIn(spareKey, "claudeAgent_account_1"),
      signIn(proKey, "codex"),
      signIn(plusKey, "codex_account_1", "expired"),
    ],
  ),
  snapshot(devboxWork, "work", [work], [signIn(workKey, "claudeAgent", "expiring")]),
  snapshot(macBook, "work", [work], [signIn(workKey, "claudeAgent", "mismatch")]),
  snapshot(spareMachine, "any", [], []),
]);
const accountOf = (key: AccountKey) => fleet.accounts.find((account) => account.key === key)!;

const shape: CanvasShape = {
  machines: [devboxBiruk, devboxWork, macBook],
  pools: [
    { key: personalClaude, accountKeys: [mainKey, spareKey] },
    { key: personalCodex, accountKeys: [proKey, plusKey] },
    { key: workClaude, accountKeys: [workKey] },
  ],
  edges: canvasEdges(fleet, new Set([devboxBiruk, devboxWork, macBook])),
};

describe("default layout", () => {
  // A frame is a 32 px head, 44 px cards 20 px apart and an 8 px foot, so two accounts make it
  // 148 px tall and one 84 px; frames stand 24 px apart at x 360. Card centres: Main 54,
  // Spare 118, Pro 226, Plus 290, Work 398.
  it("stacks the pools and sets each machine level with the accounts signed in on it", () => {
    expect(Object.fromEntries(defaultCanvasLayout(shape))).toEqual({
      [canvasPoolId(personalClaude)]: { x: 360, y: 0 },
      [canvasPoolId(personalCodex)]: { x: 360, y: 172 },
      [canvasPoolId(workClaude)]: { x: 360, y: 344 },
      // Centred on (54 + 118 + 226 + 290) / 4 = 172.
      [canvasMachineId(devboxBiruk)]: { x: 0, y: 150 },
      [canvasMachineId(devboxWork)]: { x: 0, y: 376 },
      // Also wants 376, so it sits one card and a 14 px gap below.
      [canvasMachineId(macBook)]: { x: 0, y: 434 },
    });
  });

  it("puts a machine with no sign-ins after the others, never over one", () => {
    const layout = defaultCanvasLayout({ ...shape, machines: [spareMachine, ...shape.machines] });
    expect(layout.get(canvasMachineId(spareMachine))).toEqual({ x: 0, y: 492 });
    expect(layout.get(canvasMachineId(devboxBiruk))).toEqual({ x: 0, y: 150 });
  });
});

describe("saved positions", () => {
  it("keeps moved cards where the owner left them and gives new ones their default place", () => {
    const layout = canvasLayout(
      { ...shape, machines: [...shape.machines, spareMachine] },
      {
        [canvasPoolId(personalCodex)]: [520, -40],
        [canvasMachineId(devboxWork)]: [-80, 12],
        "machine:gone-for-now": [1, 1],
      },
    );
    expect(Object.fromEntries(layout)).toEqual({
      [canvasPoolId(personalClaude)]: { x: 360, y: 0 },
      [canvasPoolId(personalCodex)]: { x: 520, y: -40 },
      [canvasPoolId(workClaude)]: { x: 360, y: 344 },
      [canvasMachineId(devboxBiruk)]: { x: 0, y: 150 },
      [canvasMachineId(devboxWork)]: { x: -80, y: 12 },
      [canvasMachineId(macBook)]: { x: 0, y: 434 },
      [canvasMachineId(spareMachine)]: { x: 0, y: 492 },
    });
  });
});

describe("fit", () => {
  // The cards span 576 x 478: machines from x 0, frames to 360 + 216; MacBook ends at 434 + 44.
  const bounds = { x: 0, y: 0, width: 576, height: 478 };

  it("enlarges a small fleet no further than the map does, centred", () => {
    const view = fitCanvasView(bounds, { width: 1000, height: 700 });
    expect(view.scale).toBe(1.15);
    expect(view.x).toBeCloseTo((1000 - 576 * 1.15) / 2);
    expect(view.y).toBeCloseTo((700 - 478 * 1.15) / 2);
  });

  it("stops at 0.75 in a small window and centres the cards wherever they were dragged", () => {
    const view = fitCanvasView({ ...bounds, x: -100, y: 50 }, { width: 400, height: 300 });
    expect(view.scale).toBe(0.75);
    expect(view.x).toBeCloseTo((400 - 576 * 0.75) / 2 + 100 * 0.75);
    expect(view.y).toBeCloseTo((300 - 478 * 0.75) / 2 - 50 * 0.75);
  });
});

describe("arrow keys", () => {
  it.each([
    ["ArrowLeft", false, { x: 92, y: 50 }],
    ["ArrowRight", false, { x: 108, y: 50 }],
    ["ArrowUp", false, { x: 100, y: 42 }],
    ["ArrowDown", true, { x: 100, y: 90 }],
    ["ArrowLeft", true, { x: 60, y: 50 }],
  ] as const)("moves a card for %s (Shift %s)", (key, shift, expected) => {
    expect(nudgeCanvasNode({ x: 100, y: 50 }, key, shift)).toEqual(expected);
  });

  it("ignores other keys", () => {
    expect(nudgeCanvasNode({ x: 100, y: 50 }, "Enter", false)).toBeNull();
  });
});

describe("sign-in lines", () => {
  it.each([
    ["signedIn", true, { tone: "busy", dash: null, width: 1.75 }],
    ["signedIn", false, { tone: "idle", dash: null, width: 1.25 }],
    ["expiring", true, { tone: "warning", dash: "1 5", width: 1.5 }],
    ["expired", false, { tone: "warning", dash: "5 4", width: 1.5 }],
    ["signedOut", false, { tone: "warning", dash: "5 4", width: 1.5 }],
    ["mismatch", false, { tone: "warning", dash: "5 4", width: 1.5 }],
    ["unknown", true, { tone: "unchecked", dash: "1 5", width: 1.25 }],
  ] as const)("draws %s (agents running: %s)", (status, busy, style) => {
    expect(signInLineStyle(status, busy)).toEqual(style);
  });

  it.each([
    ["signedIn", null, null, null],
    ["expiring", at(2 * 24 * HOUR + 6 * HOUR), null, "Expires in 2 days"],
    ["expiring", at(30 * HOUR), null, "Expires in 1 day"],
    ["expiring", at(5 * HOUR), null, "Expires in less than a day"],
    ["expiring", null, null, "Expires soon"],
    ["expired", at(-17 * HOUR), null, "Expired"],
    ["signedOut", null, null, "Signed out"],
    ["mismatch", null, "otherOrganization", "Different organization"],
    ["mismatch", null, "otherAccount", "Different account"],
    ["unknown", null, null, "Couldn't check"],
  ] as const)("labels %s expiring %s (%s) as %s", (status, loginExpiresAt, mismatchKind, label) => {
    expect(signInLineLabel({ status, loginExpiresAt, mismatchKind }, NOW)).toBe(label);
  });
});

describe("machine status", () => {
  it.each([
    [devboxBiruk, "expired"],
    [devboxWork, "expiring"],
    [macBook, "mismatch"],
    [spareMachine, null],
  ] as const)("reads %s as %s", (environmentId, status) => {
    expect(machineSignInStatus(fleet, environmentId)).toBe(status);
  });

  it("reads an expiring sign-in over one that could not be checked", () => {
    const mixed = mergeAccountFleet([
      snapshot(
        devboxWork,
        "work",
        [work, main],
        [
          signIn(mainKey, "claudeAgent_account_1", "unknown"),
          signIn(workKey, "claudeAgent", "expiring"),
        ],
      ),
    ]);
    expect(machineSignInStatus(mixed, devboxWork)).toBe("expiring");
  });
});

describe("drop verdicts", () => {
  it.each([
    ["Main on MacBook, a work machine", mainKey, macBook, true, { kind: "outsideBoundary" }],
    ["Main on the work persona", mainKey, devboxWork, true, { kind: "outsideBoundary" }],
    ["Work on the personal persona", workKey, devboxBiruk, true, { kind: "outsideBoundary" }],
    ["Main on a machine that takes any account", mainKey, spareMachine, true, { kind: "signIn" }],
    [
      "Main where nobody may manage accounts",
      mainKey,
      spareMachine,
      false,
      { kind: "unavailable" },
    ],
    [
      "Main on a machine whose accounts are not loaded",
      mainKey,
      EnvironmentId.make("loading"),
      true,
      { kind: "unavailable" },
    ],
  ] as const)("offers %s", (_case, accountKey, environmentId, manageable, verdict) => {
    expect(
      canvasDropVerdict({ fleet, account: accountOf(accountKey), environmentId, manageable }),
    ).toEqual(verdict);
  });

  it.each([
    ["Plus where its sign-in expired", plusKey, devboxBiruk, "codex_account_1", "expired"],
    ["Work where another organization is signed in", workKey, macBook, "claudeAgent", "mismatch"],
    ["Main where it is already signed in", mainKey, devboxBiruk, "claudeAgent", "signedIn"],
  ] as const)(
    "offers Sign in again for %s",
    (_case, accountKey, environmentId, instance, status) => {
      expect(
        canvasDropVerdict({
          fleet,
          account: accountOf(accountKey),
          environmentId,
          manageable: true,
        }),
      ).toEqual({
        kind: "signInAgain",
        signIn: expect.objectContaining({ environmentId, instanceId: instance, status }),
      });
    },
  );
});

describe("Escape", () => {
  const none: CanvasEscapeState = {
    menu: false,
    confirm: false,
    linking: false,
    selection: false,
    expanded: false,
  };
  it.each([
    [
      { ...none, menu: true, confirm: true, linking: true, selection: true, expanded: true },
      "menu",
    ],
    [{ ...none, confirm: true, linking: true, selection: true, expanded: true }, "confirm"],
    [{ ...none, linking: true, selection: true, expanded: true }, "linking"],
    [{ ...none, selection: true, expanded: true }, "selection"],
    [{ ...none, expanded: true }, "expanded"],
    [none, null],
  ] as const)("steps back from %o to %s", (state, step) => {
    expect(canvasEscapeStep(state)).toBe(step);
  });
});

describe("neighbourhood", () => {
  const edgeOf = (accountKey: AccountKey, environmentId: EnvironmentId) =>
    shape.edges.find(
      (edge) => edge.accountKey === accountKey && edge.environmentId === environmentId,
    )!.id;

  it("lights a machine, its lines, their accounts and pools", () => {
    expect(
      canvasNeighbourhood({ kind: "machine", environmentId: devboxWork }, shape, new Set()),
    ).toEqual({
      machines: new Set([devboxWork]),
      pools: new Set([workClaude]),
      accounts: new Set([workKey]),
      edges: new Set([edgeOf(workKey, devboxWork)]),
    });
  });

  it("lights a pool's accounts and every machine they are signed in on", () => {
    expect(canvasNeighbourhood({ kind: "pool", poolKey: personalCodex }, shape, new Set())).toEqual(
      {
        machines: new Set([devboxBiruk]),
        pools: new Set([personalCodex]),
        accounts: new Set([proKey, plusKey]),
        edges: new Set([edgeOf(proKey, devboxBiruk), edgeOf(plusKey, devboxBiruk)]),
      },
    );
  });

  it("lights only the automatic pools for Switching rules", () => {
    expect(
      canvasNeighbourhood({ kind: "rules" }, shape, new Set([personalClaude, personalCodex])),
    ).toEqual({
      machines: new Set(),
      pools: new Set([personalClaude, personalCodex]),
      accounts: new Set([mainKey, spareKey, proKey, plusKey]),
      edges: new Set(),
    });
  });
});

describe("5-hour meter", () => {
  const reading = (usedPercent: number, resetsAt = at(HOUR)): UsageAccountReading => ({
    accountKey: mainKey,
    providerInstanceIds: [],
    windows: [
      {
        windowId: "five_hour",
        kind: "session",
        label: "5-hour",
        usedPercent,
        resetsAt,
        windowDurationMins: 300,
        observedAt: NOW,
        stale: false,
        pointsPerHour: null,
        pace: null,
        runsOutAt: null,
        unusedAtResetPercent: null,
      },
    ],
    limitedUntil: null,
    activeSessions: 0,
    lastReadingAt: NOW,
  });

  it.each([
    [88, 12, "warning"],
    [91, 9, "error"],
    [90, 10, "error"],
    [80, 20, "warning"],
    [22, 78, null],
  ] as const)("reads %s%% used as %s%% left (%s)", (used, left, tone) => {
    expect(fiveHourMeter(reading(used), NOW)).toEqual({
      leftPercent: left,
      resetsAt: at(HOUR),
      tone,
    });
  });

  it("reads a window whose reset has passed as full", () => {
    expect(fiveHourMeter(reading(97, at(-60_000)), NOW)).toEqual({
      leftPercent: 100,
      resetsAt: null,
      tone: null,
    });
  });

  it("has no meter without a 5-hour reading", () => {
    expect(fiveHourMeter(null, NOW)).toBeNull();
    expect(fiveHourMeter({ ...reading(10), windows: [] }, NOW)).toBeNull();
  });
});
