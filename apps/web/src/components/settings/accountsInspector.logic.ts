import type {
  AccountKey,
  AccountSignInStatus,
  AccountSwitchingSettings,
  EnvironmentId,
  MachineAccountScope,
  ProviderInstanceId,
  ThreadAccountMode,
  ThreadId,
  UsageAccountReading,
  UsageActivityResult,
  UsageConsumerKind,
} from "@t3tools/contracts";
import {
  derivedPoolKey,
  poolScopeOf,
  type AccountAttentionItem,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import type { ExpectedPoolMove, PoolSwitchingState } from "@t3tools/shared/accountSwitching";
import { blockingWindows, tighterWindow, type PoolCoverage } from "@t3tools/shared/usageInsights";
import * as DateTime from "effect/DateTime";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { consumerName } from "../usage/usageAccounts.logic";
import {
  canvasDropVerdict,
  signInLineLabel,
  type CanvasDropVerdict,
  type CanvasFocus,
  type MeterTone,
} from "./accountsCanvas.logic";

const DAY_MS = 86_400_000;
const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);

/** What the inspector shows: a canvas node, or one sign-in line reached from a panel. */
export type InspectorSelection =
  | CanvasFocus
  | {
      readonly kind: "signIn";
      readonly accountKey: AccountKey;
      readonly environmentId: EnvironmentId;
      readonly instanceId: ProviderInstanceId;
    };

/** The canvas has no line selection, so a selected sign-in lights its account. */
export function canvasFocusOf(selection: InspectorSelection | null): CanvasFocus | null {
  if (selection?.kind === "signIn") return { kind: "account", accountKey: selection.accountKey };
  return selection;
}

export function attentionTarget(item: AccountAttentionItem): InspectorSelection {
  return {
    kind: "signIn",
    accountKey: item.accountKey,
    environmentId: item.environmentId,
    instanceId: item.instanceId,
  };
}

export interface WindowMeter {
  readonly kind: "session" | "weekly";
  readonly label: string;
  readonly leftPercent: number;
  readonly resetsAt: DateTime.Utc | null;
  readonly tone: MeterTone;
}

/** The account-wide 5-hour and weekly windows in % left; a reading from before a reset is full. */
export function accountWindowMeters(
  reading: UsageAccountReading | null,
  now: DateTime.Utc,
  resolve: MessageResolver = mSource,
): ReadonlyArray<WindowMeter> {
  if (reading === null) return [];
  const windows = blockingWindows(reading.windows);
  return (["session", "weekly"] as const).flatMap((kind): WindowMeter[] => {
    const window = windows.find((entry) => entry.kind === kind);
    if (window === undefined) return [];
    const reset = window.resetsAt !== null && millis(window.resetsAt) <= millis(now);
    const leftPercent = reset
      ? 100
      : Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)));
    return [
      {
        kind,
        label: kind === "session" ? resolve(msg("5-hour")) : resolve(msg("Weekly")),
        leftPercent,
        resetsAt: reset ? null : window.resetsAt,
        // The thread sidebar's limit tones, so the panel and a thread agree on what is low.
        tone: leftPercent <= 10 ? "error" : leftPercent <= 20 ? "warning" : null,
      },
    ];
  });
}

/** The reset of the window that triggers the hand-off: the tighter of the 5-hour and weekly windows. */
function handOffWindowReset(
  reading: UsageAccountReading | null,
  now: DateTime.Utc,
): DateTime.Utc | null {
  if (reading === null) return null;
  const driving = tighterWindow(
    blockingWindows(reading.windows)
      .filter((window) => window.kind === "session" || window.kind === "weekly")
      .map((window) =>
        window.resetsAt !== null && millis(window.resetsAt) <= millis(now)
          ? { ...window, usedPercent: 0 }
          : window,
      ),
  );
  const resetsAt = driving?.resetsAt ?? null;
  return resetsAt !== null && millis(resetsAt) > millis(now) ? resetsAt : null;
}

/** One sentence on what the account is doing: its agents, its hand-off and what it takes over. */
export function accountStatusSentence(
  input: {
    readonly accountKey: AccountKey;
    readonly reading: UsageAccountReading | null;
    readonly newThreadKey: AccountKey | null;
    readonly moves: ReadonlyArray<ExpectedPoolMove>;
    readonly coverage: PoolCoverage | null;
    readonly now: DateTime.Utc;
    readonly nameOf: (accountKey: AccountKey) => string;
    readonly when: (at: DateTime.Utc) => string;
  },
  resolve: MessageResolver = mSource,
): string | null {
  const { accountKey, nameOf, when } = input;
  const count = input.reading?.activeSessions ?? 0;
  const sentences: string[] = [];
  if (count > 0) {
    sentences.push(
      resolve(
        msg`${plural(
          { count },
          { one: part`In use · ${{ count }} agent.`, other: part`In use · ${{ count }} agents.` },
        )}`,
      ),
    );
  } else if (input.newThreadKey === accountKey) {
    sentences.push(resolve(msg("New threads start here.")));
  }
  const out = input.moves.find((move) => move.fromAccountKey === accountKey);
  const gap = input.coverage?.gap ?? null;
  if (out !== undefined) {
    const account = nameOf(out.toAccountKey);
    const percent = out.moveAtLeftPercent;
    sentences.push(
      out.at === null
        ? resolve(msg`Hands off to ${{ account }} at ${{ percent }}% left.`)
        : resolve(
            msg`Hands off to ${{ account }} at ${{ percent }}% left, about ${{ time: when(out.at) }}.`,
          ),
    );
    const refill = handOffWindowReset(input.reading, input.now);
    if (refill) sentences.push(resolve(msg`Refills ${{ time: when(refill) }}.`));
  } else if (gap !== null && input.coverage?.waiting.includes(accountKey)) {
    sentences.push(
      resolve(
        msg`Runs out about ${{ start: when(gap.start) }}. Gap until ${{ end: when(gap.end) }}.`,
      ),
    );
  }
  for (const move of input.moves) {
    if (move.toAccountKey !== accountKey) continue;
    const account = nameOf(move.fromAccountKey);
    sentences.push(
      move.at === null
        ? resolve(
            msg`Takes ${{ account }}'s agents at ${{ percent: move.moveAtLeftPercent }}% left.`,
          )
        : resolve(msg`Takes ${{ account }}'s agents about ${{ time: when(move.at) }}.`),
    );
  }
  return sentences.length === 0 ? null : sentences.join(" ");
}

/** A pool's switching state; a pool of one reads "One account" whatever its provider. */
export function poolStateText(
  state: PoolSwitchingState | null,
  accountCount: number,
  resolve: MessageResolver = mSource,
): string | null {
  if (state === null) return null;
  if (accountCount < 2) return resolve(msg("One account"));
  switch (state) {
    case "automatic":
      return resolve(msg("Automatic"));
    case "off":
      return resolve(msg("Switching off"));
    case "providerNotSwitchable":
      return resolve(msg("Manual"));
    case "oneAccount":
      return resolve(msg("One account"));
  }
}

export function machineScopeText(scope: MachineAccountScope, resolve: MessageResolver = mSource) {
  switch (scope) {
    case "personal":
      return resolve(msg("Personal accounts only"));
    case "work":
      return resolve(msg("Work accounts only"));
    case "any":
      return resolve(msg("Any account"));
  }
}

export function rulesSummary(rules: AccountSwitchingSettings, resolve: MessageResolver = mSource) {
  return rules.automatic
    ? resolve(
        msg`Move at ${{ percent: rules.moveAtFiveHourLeftPercent }}% left · compact over ${{ tokens: Math.round(rules.compactOverTokens / 1000) }}k`,
      )
    : resolve(msg("Automatic switching is off"));
}

export type SignInAction = "signOut" | "signInAgain" | "review" | "checkAgain";

export function signInAction(status: AccountSignInStatus): SignInAction {
  switch (status) {
    case "signedIn":
      return "signOut";
    case "expiring":
    case "expired":
    case "signedOut":
      return "signInAgain";
    case "mismatch":
      return "review";
    case "unknown":
      return "checkAgain";
  }
}

/** A sign-in's status with the time that goes with it, such as "Good for 23 days". */
export function signInStatusText(
  signIn: Pick<AccountFleetSignIn, "status" | "mismatchKind" | "loginExpiresAt">,
  now: DateTime.Utc,
  when: (at: DateTime.Utc) => string,
  resolve: MessageResolver = mSource,
): string {
  if (signIn.status === "signedIn") {
    const days =
      signIn.loginExpiresAt === null
        ? 0
        : Math.floor((millis(signIn.loginExpiresAt) - millis(now)) / DAY_MS);
    if (days < 1) return resolve(msg("Signed in"));
    return resolve(
      msg`${plural(
        { count: days },
        {
          one: part`Good for ${{ count: days }} day`,
          other: part`Good for ${{ count: days }} days`,
        },
      )}`,
    );
  }
  // The canvas line names the organization; here Review shows what differs.
  if (signIn.status === "mismatch") return resolve(msg("Different account"));
  if (signIn.status === "expired") {
    return signIn.loginExpiresAt === null
      ? resolve(msg("Expired"))
      : resolve(msg`Expired ${{ when: when(signIn.loginExpiresAt) }}`);
  }
  return signInLineLabel(signIn, now, resolve) ?? resolve(msg("Signed in"));
}

export interface LinkTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly verdict: CanvasDropVerdict;
  readonly text: string;
}

/** Each machine an account could link to, with what linking there means, as the canvas judges a drop. */
export function linkTargets(
  input: {
    readonly fleet: AccountFleet;
    readonly account: AccountFleetAccount;
    readonly machines: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
    }>;
    readonly manageable: ReadonlySet<EnvironmentId>;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<LinkTarget> {
  const personal = poolScopeOf(derivedPoolKey(input.account)) === "personal";
  return input.machines.map(({ environmentId, label }) => {
    const verdict = canvasDropVerdict({
      fleet: input.fleet,
      account: input.account,
      environmentId,
      manageable: input.manageable.has(environmentId),
    });
    const text =
      verdict.kind === "signIn"
        ? resolve(msg("Sign in here"))
        : verdict.kind === "signInAgain"
          ? resolve(msg("Signed in · sign in again"))
          : verdict.kind === "outsideBoundary"
            ? personal
              ? resolve(msg("Work machine · Sign in anyway…"))
              : resolve(msg("Personal machine · Sign in anyway…"))
            : resolve(msg("Can't sign in here"));
    return { environmentId, label, verdict, text };
  });
}

/** The threads pinned to this account, which keep it whatever the rules say. */
export function pinnedThreadIds(
  shells: ReadonlyArray<{
    readonly id: ThreadId;
    readonly accountMode?: ThreadAccountMode | undefined;
  }>,
  accountKey: AccountKey,
): ReadonlySet<ThreadId> {
  return new Set(
    shells
      .filter(
        (shell) =>
          shell.accountMode?._tag === "pinned" && shell.accountMode.accountKey === accountKey,
      )
      .map((shell) => shell.id),
  );
}

export interface RunningRow {
  readonly key: string;
  readonly kind: UsageConsumerKind;
  readonly name: string;
  readonly activeSessions: number;
  readonly pinned: boolean;
}

/** What runs on the account now, busiest first. */
export function runningRows(
  activity: UsageActivityResult,
  accountKey: AccountKey,
  pinned: ReadonlySet<ThreadId>,
  resolve: MessageResolver = mSource,
): ReadonlyArray<RunningRow> {
  return activity.rows
    .filter(
      (row) =>
        row.activeSessions > 0 &&
        row.accounts.some(
          (account) => account.accountKey === accountKey && account.costPerHourUsd > 0,
        ),
    )
    .map((row) => ({
      key: `${row.consumer.kind}:${row.consumer.key}`,
      kind: row.consumer.kind,
      name: consumerName(row.consumer, resolve),
      activeSessions: row.activeSessions,
      pinned: row.consumer.threadId !== null && pinned.has(row.consumer.threadId),
    }))
    .toSorted(
      (left, right) =>
        right.activeSessions - left.activeSessions || left.name.localeCompare(right.name),
    );
}

export function removeAccountConfirmText(
  account: string,
  runningAgents: number,
  resolve: MessageResolver = mSource,
): string {
  if (runningAgents === 0) {
    return resolve(
      msg`Remove ${{ account }} from RuCode? It signs out on every connected machine.`,
    );
  }
  return resolve(
    msg`${plural(
      { count: runningAgents },
      {
        one: part`Remove ${{ account }} from RuCode? It signs out on every connected machine and its ${{ count: runningAgents }} running agent stops.`,
        other: part`Remove ${{ account }} from RuCode? It signs out on every connected machine and its ${{ count: runningAgents }} running agents stop.`,
      },
    )}`,
  );
}

export function notSignedOutText(
  machines: ReadonlyArray<string>,
  locale: string,
  resolve: MessageResolver = mSource,
): string {
  const list = new Intl.ListFormat(locale, { type: "conjunction" }).format(machines);
  return resolve(msg`${{ machines: list }} did not sign out. Try again.`);
}

/** Machines the fleet read no sign-ins from: a removal cannot sign the account out there. */
export function unreachableMachines(
  machines: ReadonlyArray<{ readonly label: string; readonly load: { readonly kind: string } }>,
): ReadonlyArray<string> {
  return machines.filter((machine) => machine.load.kind !== "ready").map(({ label }) => label);
}

export function notConnectedText(
  machines: ReadonlyArray<string>,
  locale: string,
  resolve: MessageResolver = mSource,
): string | null {
  if (machines.length === 0) return null;
  const list = new Intl.ListFormat(locale, { type: "conjunction" }).format(machines);
  return resolve(
    msg`Couldn't reach ${{ machines: list }}. A sign-in there stays until you sign out on that machine.`,
  );
}
