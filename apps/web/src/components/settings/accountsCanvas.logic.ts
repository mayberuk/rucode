import type {
  AccountKey,
  AccountPoolKey,
  AccountSignInStatus,
  EnvironmentId,
  UsageAccountReading,
} from "@t3tools/contracts";
import {
  derivedPoolKey,
  machineVerdict,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { fitFleetLayout, type FleetViewTransform } from "@t3tools/client-runtime/environments-map";

/** Card and frame sizes in scene pixels, matched to the Environments map's node cards. */
export const CANVAS = {
  machineWidth: 176,
  machineHeight: 44,
  frameWidth: 216,
  accountWidth: 200,
  accountHeight: 44,
  frameHead: 32,
  accountGap: 20,
  framePad: 8,
  poolX: 360,
  poolGap: 24,
  machineGap: 14,
} as const;

/** Below this the cards' 11px text stops being legible, so a large fleet pans instead. */
const FIT_MIN_SCALE = 0.75;
const NUDGE = 8;
const NUDGE_FAR = 40;
const DAY_MS = 86_400_000;

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

export interface CanvasRect extends CanvasPoint {
  readonly width: number;
  readonly height: number;
}

export const canvasMachineId = (environmentId: EnvironmentId) => `machine:${environmentId}`;
export const canvasPoolId = (poolKey: AccountPoolKey) => `pool:${poolKey}`;
const canvasEdgeId = (signIn: AccountFleetSignIn) =>
  `${signIn.accountKey}|${signIn.environmentId}|${signIn.instanceId}`;

export interface CanvasEdge {
  readonly id: string;
  readonly accountKey: AccountKey;
  readonly environmentId: EnvironmentId;
  readonly signIn: AccountFleetSignIn;
}

export interface CanvasShape {
  /** In the order the page lists them. */
  readonly machines: ReadonlyArray<EnvironmentId>;
  /** In the order the page lists them; accounts in their frame's order. */
  readonly pools: ReadonlyArray<{
    readonly key: AccountPoolKey;
    readonly accountKeys: ReadonlyArray<AccountKey>;
  }>;
  readonly edges: ReadonlyArray<CanvasEdge>;
}

/** Saved card positions by node id, as stored on this device. */
export const SavedCanvasPositions = Schema.Record(
  Schema.String,
  Schema.Tuple([Schema.Finite, Schema.Finite]),
);
export type SavedCanvasPositions = typeof SavedCanvasPositions.Type;

export function canvasEdges(fleet: AccountFleet, machines: ReadonlySet<EnvironmentId>) {
  return fleet.accounts.flatMap((account) =>
    account.signIns
      .filter((signIn) => machines.has(signIn.environmentId))
      .map((signIn): CanvasEdge => ({
        id: canvasEdgeId(signIn),
        accountKey: account.key,
        environmentId: signIn.environmentId,
        signIn,
      })),
  );
}

export function poolFrameHeight(accountCount: number): number {
  const count = Math.max(1, accountCount);
  return (
    CANVAS.frameHead +
    count * CANVAS.accountHeight +
    (count - 1) * CANVAS.accountGap +
    CANVAS.framePad
  );
}

/** An account card's top-left inside its pool frame. */
export function accountOffset(index: number): CanvasPoint {
  return {
    x: CANVAS.framePad,
    y: CANVAS.frameHead + index * (CANVAS.accountHeight + CANVAS.accountGap),
  };
}

/**
 * Pools stack down the right column in page order. Each machine sits level with the accounts
 * signed in on it, so few lines cross, and machines never overlap; one with no sign-ins goes last.
 */
export function defaultCanvasLayout(shape: CanvasShape): Map<string, CanvasPoint> {
  const positions = new Map<string, CanvasPoint>();
  const accountCentre = new Map<AccountKey, number>();
  let poolTop = 0;
  for (const pool of shape.pools) {
    positions.set(canvasPoolId(pool.key), { x: CANVAS.poolX, y: poolTop });
    pool.accountKeys.forEach((accountKey, index) => {
      accountCentre.set(accountKey, poolTop + accountOffset(index).y + CANVAS.accountHeight / 2);
    });
    poolTop += poolFrameHeight(pool.accountKeys.length) + CANVAS.poolGap;
  }
  const wanted = shape.machines.map((environmentId, order) => {
    const centres = shape.edges
      .filter((edge) => edge.environmentId === environmentId)
      .flatMap((edge) => {
        const centre = accountCentre.get(edge.accountKey);
        return centre === undefined ? [] : [centre];
      });
    const top =
      centres.length === 0
        ? Number.POSITIVE_INFINITY
        : centres.reduce((sum, centre) => sum + centre, 0) / centres.length -
          CANVAS.machineHeight / 2;
    return { environmentId, order, top };
  });
  let nextFree = Number.NEGATIVE_INFINITY;
  for (const machine of wanted.toSorted(
    (left, right) => left.top - right.top || left.order - right.order,
  )) {
    const floor = nextFree === Number.NEGATIVE_INFINITY ? 0 : nextFree;
    const y = Number.isFinite(machine.top) ? Math.max(machine.top, nextFree) : floor;
    positions.set(canvasMachineId(machine.environmentId), { x: 0, y });
    nextFree = y + CANVAS.machineHeight + CANVAS.machineGap;
  }
  return positions;
}

/** Saved positions win for nodes still drawn; a node never moved takes its default place. */
export function canvasLayout(
  shape: CanvasShape,
  saved: SavedCanvasPositions,
): Map<string, CanvasPoint> {
  const positions = defaultCanvasLayout(shape);
  for (const id of positions.keys()) {
    const point = saved[id];
    if (point !== undefined) positions.set(id, { x: point[0], y: point[1] });
  }
  return positions;
}

export function canvasBounds(
  shape: CanvasShape,
  positions: ReadonlyMap<string, CanvasPoint>,
): CanvasRect {
  const rects: CanvasRect[] = [];
  for (const environmentId of shape.machines) {
    const point = positions.get(canvasMachineId(environmentId));
    if (point) rects.push({ ...point, width: CANVAS.machineWidth, height: CANVAS.machineHeight });
  }
  for (const pool of shape.pools) {
    const point = positions.get(canvasPoolId(pool.key));
    if (point) {
      rects.push({
        ...point,
        width: CANVAS.frameWidth,
        height: poolFrameHeight(pool.accountKeys.length),
      });
    }
  }
  if (rects.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The Environments map's fit, centred on the cards wherever they were dragged, never below 0.75. */
export function fitCanvasView(
  bounds: CanvasRect,
  viewport: { readonly width: number; readonly height: number },
): FleetViewTransform {
  const fitted = fitFleetLayout(bounds, viewport);
  const scale = Math.max(FIT_MIN_SCALE, fitted.scale);
  return {
    scale,
    x: (viewport.width - bounds.width * scale) / 2 - bounds.x * scale,
    y: (viewport.height - bounds.height * scale) / 2 - bounds.y * scale,
  };
}

const ARROW_STEPS: Readonly<Record<string, CanvasPoint>> = {
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
};

/** Where an arrow key moves a focused card, or null for any other key. */
export function nudgeCanvasNode(point: CanvasPoint, key: string, far: boolean): CanvasPoint | null {
  const step = ARROW_STEPS[key];
  if (step === undefined) return null;
  const distance = far ? NUDGE_FAR : NUDGE;
  return { x: point.x + step.x * distance, y: point.y + step.y * distance };
}

export function canvasCurve(x1: number, y1: number, x2: number, y2: number): string {
  const direction = x2 >= x1 ? 1 : -1;
  const reach = Math.max(40, Math.abs(x2 - x1) / 2) * direction;
  return `M${x1} ${y1}C${x1 + reach} ${y1} ${x2 - reach} ${y2} ${x2} ${y2}`;
}

export interface CanvasLineEnds {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

/**
 * Each sign-in line runs from its machine's side to its account card. Lines leaving one card get
 * their own anchors, ordered by where they land, so none cross at the card.
 */
export function canvasLineEnds(
  shape: CanvasShape,
  positions: ReadonlyMap<string, CanvasPoint>,
): Map<string, CanvasLineEnds> {
  const accountTopLeft = new Map<AccountKey, CanvasPoint>();
  for (const pool of shape.pools) {
    const frame = positions.get(canvasPoolId(pool.key));
    if (!frame) continue;
    pool.accountKeys.forEach((accountKey, index) => {
      const offset = accountOffset(index);
      accountTopLeft.set(accountKey, { x: frame.x + offset.x, y: frame.y + offset.y });
    });
  }
  const drawn = shape.edges.flatMap((edge) => {
    const machine = positions.get(canvasMachineId(edge.environmentId));
    const account = accountTopLeft.get(edge.accountKey);
    return machine && account ? [{ edge, machine, account }] : [];
  });
  const spread = (
    key: (entry: (typeof drawn)[number]) => string,
    order: (entry: (typeof drawn)[number]) => number,
    gap: number,
  ) => {
    const offsets = new Map<string, number>();
    const groups = new Map<string, Array<(typeof drawn)[number]>>();
    for (const entry of drawn) {
      const group = groups.get(key(entry));
      if (group) group.push(entry);
      else groups.set(key(entry), [entry]);
    }
    for (const group of groups.values()) {
      group
        .toSorted((left, right) => order(left) - order(right))
        .forEach((entry, index) =>
          offsets.set(entry.edge.id, (index - (group.length - 1) / 2) * gap),
        );
    }
    return offsets;
  };
  const atMachine = spread(
    (entry) => entry.edge.environmentId,
    (entry) => entry.account.y,
    8,
  );
  const atAccount = spread(
    (entry) => entry.edge.accountKey,
    (entry) => entry.machine.y,
    12,
  );
  const ends = new Map<string, CanvasLineEnds>();
  for (const { edge, machine, account } of drawn) {
    const right = account.x + CANVAS.accountWidth / 2 >= machine.x + CANVAS.machineWidth / 2;
    ends.set(edge.id, {
      x1: right ? machine.x + CANVAS.machineWidth : machine.x,
      y1: machine.y + CANVAS.machineHeight / 2 + (atMachine.get(edge.id) ?? 0),
      x2: right ? account.x : account.x + CANVAS.accountWidth,
      y2: account.y + CANVAS.accountHeight / 2 + (atAccount.get(edge.id) ?? 0),
    });
  }
  return ends;
}

export type CanvasLineTone = "busy" | "idle" | "warning" | "unchecked";

export interface CanvasLineStyle {
  readonly tone: CanvasLineTone;
  /** An SVG dash array; null draws a solid line. */
  readonly dash: string | null;
  readonly width: number;
}

const DOTTED = "1 5";
const DASHED = "5 4";

/** Healthy lines stay quiet and grow heavier where agents run; trouble is amber and broken. */
export function signInLineStyle(status: AccountSignInStatus, busy: boolean): CanvasLineStyle {
  switch (status) {
    case "signedIn":
      return busy
        ? { tone: "busy", dash: null, width: 1.75 }
        : { tone: "idle", dash: null, width: 1.25 };
    case "expiring":
      return { tone: "warning", dash: DOTTED, width: 1.5 };
    case "expired":
    case "signedOut":
    case "mismatch":
      return { tone: "warning", dash: DASHED, width: 1.5 };
    case "unknown":
      return { tone: "unchecked", dash: DOTTED, width: 1.25 };
  }
}

/** The short label a line carries; null while the sign-in is healthy. */
export function signInLineLabel(
  signIn: Pick<AccountFleetSignIn, "status" | "mismatchKind" | "loginExpiresAt">,
  now: DateTime.Utc,
  resolve: MessageResolver = mSource,
): string | null {
  switch (signIn.status) {
    case "signedIn":
      return null;
    case "expiring": {
      if (signIn.loginExpiresAt === null) return resolve(msg("Expires soon"));
      const days = Math.floor(
        (DateTime.toEpochMillis(signIn.loginExpiresAt) - DateTime.toEpochMillis(now)) / DAY_MS,
      );
      if (days < 1) return resolve(msg("Expires in less than a day"));
      return resolve(
        msg`${plural(
          { count: days },
          {
            one: part`Expires in ${{ count: days }} day`,
            other: part`Expires in ${{ count: days }} days`,
          },
        )}`,
      );
    }
    case "expired":
      return resolve(msg("Expired"));
    case "signedOut":
      return resolve(msg("Signed out"));
    case "mismatch":
      return signIn.mismatchKind === "otherOrganization"
        ? resolve(msg("Different organization"))
        : resolve(msg("Different account"));
    case "unknown":
      return resolve(msg("Couldn't check"));
  }
}

const STATUS_SEVERITY: Record<AccountSignInStatus, number> = {
  mismatch: 5,
  expired: 4,
  signedOut: 3,
  expiring: 2,
  unknown: 1,
  signedIn: 0,
};

/** The sign-in on this machine that most needs the owner; null with no sign-ins there. */
export function machineSignInStatus(
  fleet: AccountFleet,
  environmentId: EnvironmentId,
): AccountSignInStatus | null {
  let worst: AccountSignInStatus | null = null;
  for (const account of fleet.accounts) {
    for (const signIn of account.signIns) {
      if (signIn.environmentId !== environmentId) continue;
      if (worst === null || STATUS_SEVERITY[signIn.status] > STATUS_SEVERITY[worst]) {
        worst = signIn.status;
      }
    }
  }
  return worst;
}

export type CanvasDropVerdict =
  | { readonly kind: "signIn" }
  | { readonly kind: "signInAgain"; readonly signIn: AccountFleetSignIn }
  | { readonly kind: "outsideBoundary" }
  /** The machine's accounts are not loaded, or this client may not manage them. */
  | { readonly kind: "unavailable" };

/** What dropping an account's plus on a machine offers. */
export function canvasDropVerdict(input: {
  readonly fleet: AccountFleet;
  readonly account: AccountFleetAccount;
  readonly environmentId: EnvironmentId;
  readonly manageable: boolean;
}): CanvasDropVerdict {
  const { fleet, account, environmentId } = input;
  const machine = fleet.machines.find((entry) => entry.environmentId === environmentId);
  if (!input.manageable || machine === undefined) return { kind: "unavailable" };
  const existing = account.signIns.find((signIn) => signIn.environmentId === environmentId);
  if (existing !== undefined) return { kind: "signInAgain", signIn: existing };
  return machineVerdict(machine.machineScope, poolScopeOf(derivedPoolKey(account))) === "allowed"
    ? { kind: "signIn" }
    : { kind: "outsideBoundary" };
}

export interface CanvasEscapeState {
  readonly menu: boolean;
  readonly confirm: boolean;
  readonly linking: boolean;
  readonly selection: boolean;
  readonly expanded: boolean;
}

export type CanvasEscapeStep = keyof CanvasEscapeState;

const ESCAPE_ORDER: ReadonlyArray<CanvasEscapeStep> = [
  "menu",
  "confirm",
  "linking",
  "selection",
  "expanded",
];

/** What Escape steps back from; null once nothing is left, when Escape closes Settings. */
export function canvasEscapeStep(state: CanvasEscapeState): CanvasEscapeStep | null {
  return ESCAPE_ORDER.find((step) => state[step]) ?? null;
}

export type CanvasFocus =
  | { readonly kind: "machine"; readonly environmentId: EnvironmentId }
  | { readonly kind: "pool"; readonly poolKey: AccountPoolKey }
  | { readonly kind: "account"; readonly accountKey: AccountKey }
  | { readonly kind: "rules" };

export interface CanvasNeighbourhood {
  readonly machines: ReadonlySet<EnvironmentId>;
  readonly pools: ReadonlySet<AccountPoolKey>;
  readonly accounts: ReadonlySet<AccountKey>;
  readonly edges: ReadonlySet<string>;
}

/** What a focus lights: its own node, the lines touching it and whatever they join. */
export function canvasNeighbourhood(
  focus: CanvasFocus,
  shape: CanvasShape,
  automaticPools: ReadonlySet<AccountPoolKey>,
): CanvasNeighbourhood {
  const machines = new Set<EnvironmentId>();
  const pools = new Set<AccountPoolKey>();
  const accounts = new Set<AccountKey>();
  const edges = new Set<string>();
  const poolOf = new Map(
    shape.pools.flatMap((pool) => pool.accountKeys.map((accountKey) => [accountKey, pool.key])),
  );
  const addAccount = (accountKey: AccountKey) => {
    accounts.add(accountKey);
    const pool = poolOf.get(accountKey);
    if (pool !== undefined) pools.add(pool);
  };
  const addEdge = (edge: CanvasEdge) => {
    edges.add(edge.id);
    machines.add(edge.environmentId);
    addAccount(edge.accountKey);
  };
  switch (focus.kind) {
    case "rules":
      for (const pool of shape.pools) {
        if (!automaticPools.has(pool.key)) continue;
        pools.add(pool.key);
        for (const accountKey of pool.accountKeys) accounts.add(accountKey);
      }
      break;
    case "machine":
      machines.add(focus.environmentId);
      for (const edge of shape.edges) if (edge.environmentId === focus.environmentId) addEdge(edge);
      break;
    case "account":
      addAccount(focus.accountKey);
      for (const edge of shape.edges) if (edge.accountKey === focus.accountKey) addEdge(edge);
      break;
    case "pool": {
      pools.add(focus.poolKey);
      const members = new Set(shape.pools.find((pool) => pool.key === focus.poolKey)?.accountKeys);
      for (const accountKey of members) accounts.add(accountKey);
      for (const edge of shape.edges) if (members.has(edge.accountKey)) addEdge(edge);
      break;
    }
  }
  return { machines, pools, accounts, edges };
}

export type MeterTone = "error" | "warning" | null;

export interface FiveHourMeter {
  readonly leftPercent: number;
  readonly resetsAt: DateTime.Utc | null;
  readonly tone: MeterTone;
}

/** The 5-hour window as a canvas card's meter shows it; a reading from before its reset is full. */
export function fiveHourMeter(
  reading: UsageAccountReading | null,
  now: DateTime.Utc,
): FiveHourMeter | null {
  const window = reading?.windows.find((entry) => entry.kind === "session");
  if (window === undefined) return null;
  const reset =
    window.resetsAt !== null &&
    DateTime.toEpochMillis(window.resetsAt) <= DateTime.toEpochMillis(now);
  const leftPercent = reset
    ? 100
    : Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)));
  return {
    leftPercent,
    resetsAt: reset ? null : window.resetsAt,
    // The thread sidebar's limit tones, so a card and a thread agree on what is low.
    tone: leftPercent <= 10 ? "error" : leftPercent <= 20 ? "warning" : null,
  };
}
