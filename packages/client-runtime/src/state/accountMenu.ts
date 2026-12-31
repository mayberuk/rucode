import { DEFAULT_KEEP, type PoolBookAccount } from "@t3tools/contracts/accountPools";
import {
  threadAccountChoice,
  type CrossingAnswer,
  type CrossingTarget,
  type ThreadAccountChoice,
} from "@t3tools/contracts/accountSwitching";
import { AccountPoolKey, type AccountKey } from "@t3tools/contracts/accounts";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  crossingAccepted,
  orderPool,
  planPoolTurn,
  poolCandidates,
  resolveThreadPool,
  type AccountBlock,
  type PoolCandidate,
  type PoolThread,
  type PoolTurnInput,
  type PoolTurnPlan,
} from "@t3tools/shared/accountPools";
import { blockingWindows, tighterWindow } from "@t3tools/shared/usageInsights";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

export interface AccountViewInput {
  readonly state?: "loading" | "ready" | "failed" | "unknown";
  readonly currentAccountKey?: AccountKey | null;
  readonly thread?: PoolThread;
}

export function accountViewIssue(input: AccountViewInput) {
  const { state } = input;
  if (state === undefined || state === "ready") return null;
  const confirmed = {
    currentAccountKey: input.currentAccountKey ?? null,
    choice: threadAccountChoice(input.thread ?? {}),
  };
  switch (state) {
    case "loading":
      return { ...confirmed, _tag: state, reason: "readingsLoading", actions: [] } as const;
    case "failed":
      return { ...confirmed, _tag: state, reason: "readingsFailed", actions: ["retry"] } as const;
    case "unknown":
      return {
        ...confirmed,
        _tag: state,
        reason: "editOutcomeUnknown",
        actions: ["retry"],
      } as const;
  }
}

/** Only the server knows which pool a started thread with none recorded runs in next. */
export const poolUnrecorded = (input: { draft?: boolean; thread?: PoolThread }) =>
  input.draft === false && !input.thread?.accountPool;

// The candidate's percentage orders weeks. The amount we can spend can be lower in a session.
export function accountLeftPercent(input: PoolTurnInput, key: AccountKey) {
  const windows = input.readings.find((row) => row.accountKey === key)?.windows ?? [];
  const own = windows.filter(
    ({ windowId: id }) =>
      !windowLimitsModel({ id }, null) && windowLimitsModel({ id }, input.model),
  );
  const tightest = tighterWindow(
    [...blockingWindows(windows), ...own].filter(
      ({ resetsAt }) => resetsAt === null || DateTime.isGreaterThan(resetsAt, input.now),
    ),
  );
  return tightest ? Math.max(0, Math.min(100, 100 - tightest.usedPercent)) : null;
}

const fixes = {
  signedOut: "signIn",
  otherLogin: "signIn",
  checking: "retry",
  notAllowedHere: "settings",
  modelMissing: "chooseModel",
  limited: "wait",
  keepReached: "useLast",
  memoryUnavailable: "retry",
  kindUnsupported: null,
} as const satisfies Record<AccountBlock, string | null>;

function outsideCandidates(input: PoolTurnInput, accounts: readonly PoolBookAccount[]) {
  if (!accounts.length) return [];
  // Evaluate nonmembers with the planner's default keep, independent of their other memberships.
  const poolId = AccountPoolKey.make("outside");
  const stamp = { at: 0, by: input.environmentId };
  const existence = { removed: false, stamp };
  return poolCandidates({
    ...input,
    poolId,
    book: {
      ...input.book,
      accounts,
      pools: [
        {
          id: poolId,
          provider: input.provider,
          existence: { ...existence, replacedBy: null },
          settings: {
            name: null,
            owner: null,
            keep: DEFAULT_KEEP,
            switchAutomatically: true,
            stamp,
          },
        },
      ],
      memberships: accounts.map(({ key }) => ({
        poolId,
        accountKey: key,
        existence: { ...existence, crossingAcceptedAt: null },
        settings: { keep: null, backup: false, order: 0, stamp },
      })),
    },
  });
}

/** The planner's pick once `current` is used up, when it comes back before `current` does. */
function backBeforeCurrent(
  input: PoolTurnInput,
  members: readonly PoolCandidate[],
  current: PoolCandidate | undefined,
) {
  const until = current?.limit?.resetsAt;
  if (!current || !until) return null;
  const times = members
    .flatMap(({ accountKey, backAt }) =>
      backAt && accountKey !== current.accountKey && DateTime.isLessThan(backAt, until)
        ? [backAt]
        : [],
    )
    .sort(DateTime.Order);
  for (const at of times) {
    const plan = planPoolTurn({
      ...input,
      now: at,
      currentAccountKey: current.accountKey,
      thread: { ...input.thread, accountChoice: { _tag: "automatic" } },
      backgroundWork: false,
      midTurnLimit: { alreadyMoved: false, until },
    });
    if (plan._tag === "move") {
      return { _tag: "nextBack", accountKey: plan.to.accountKey, at } as const;
    }
  }
  return null;
}

function followingAccount(
  input: PoolTurnInput,
  members: readonly PoolCandidate[],
  outside: readonly PoolCandidate[],
  key: AccountKey | null,
  switches: boolean,
) {
  if (key === null) return null;
  if (switches) {
    const others = members.filter((row) => row.accountKey !== key);
    const next = others.find((row) => row.block === null);
    if (members.some((row) => row.accountKey === key && row.backup)) {
      const returning = others
        .filter((row) => !row.backup && row.backAt !== null)
        .sort((a, b) => DateTime.toEpochMillis(a.backAt!) - DateTime.toEpochMillis(b.backAt!))[0];
      if (returning && (!next || next.backup)) {
        return { _tag: "backTo", accountKey: returning.accountKey, at: returning.backAt } as const;
      }
      if (others.every((row) => row.block === "signedOut" || row.block === "otherLogin")) {
        return { _tag: "onlySignedIn", accountKey: key } as const;
      }
    }
    if (next) return { _tag: "next", accountKey: next.accountKey } as const;
    const current = [...members, ...outside].find((row) => row.accountKey === key);
    const returning = backBeforeCurrent(input, members, current);
    if (returning) return returning;
  }
  return { _tag: "waitsAfterThis", accountKey: key } as const;
}

type MenuInput = PoolTurnInput & AccountViewInput & { readonly draft?: boolean };

export function accountMenuModel(input: MenuInput & { readonly preview?: ThreadAccountChoice }) {
  const issue = accountViewIssue(input);
  if (issue) return issue;
  const { book, provider, thread, currentAccountKey, preview } = input;
  const accounts = book.accounts.filter(
    (row) => !row.existence.removed && row.provider === provider,
  );
  if (!accounts.length) return { _tag: "empty", actions: ["addAccount"] } as const;
  const byKey = new Map(accounts.map((row) => [row.key, row]));
  const pools = book.pools.filter((row) => !row.existence.removed && row.provider === provider);
  const unrecorded = poolUnrecorded(input);
  const resolved = unrecorded ? null : resolveThreadPool(input);
  const pool = pools.find((row) => row.id === resolved?.poolId);
  const members = unrecorded
    ? outsideCandidates(
        input,
        accounts.filter((row) => row.key === currentAccountKey),
      )
    : pool
      ? orderPool(poolCandidates({ ...input, poolId: pool.id }))
      : [];
  const keys = new Set(members.map((row) => row.accountKey));
  const outside = unrecorded
    ? []
    : outsideCandidates(
        input,
        accounts.filter((row) => !keys.has(row.key)),
      );

  // The server judges an unsent thread's pool against its default, not the pool picked before.
  const leaving = input.draft ? resolveThreadPool({ ...input, thread: {} }) : thread.accountPool;
  const crossing = (target: CrossingTarget, toOwner: string | null) => {
    const source =
      target._tag === "pool" && leaving
        ? (book.pools.find((row) => row.id === leaving.poolId) ?? pool)
        : pool;
    const fromOwner = source?.settings.owner;
    if (!source || !fromOwner || !toOwner || fromOwner === toOwner) return null;
    const accountPool = target._tag === "pool" && leaving ? leaving : (resolved ?? undefined);
    if (crossingAccepted(book, { ...thread, accountPool }, target)) return null;
    const answer: CrossingAnswer = { target, fromOwner, toOwner };
    return {
      warning: toOwner === "personal" ? "personalToCompany" : "companyInThread",
      poolId: source.id,
      accountKey: target._tag === "account" ? target.accountKey : null,
      answer,
      cancel: null,
    } as const;
  };

  const plan: PoolTurnPlan = unrecorded ? { _tag: "stay" } : planPoolTurn(input);
  const choice = plan.endsChoice ? ({ _tag: "automatic" } as const) : threadAccountChoice(thread);
  const explicit = choice._tag === "picked" || choice._tag === "pinned" ? choice : null;
  const nextAccountKey =
    plan._tag === "move" ? plan.to.accountKey : plan._tag === "stay" ? currentAccountKey : null;
  // An empty pool has no account for this thread, whatever it last ran on.
  const selected =
    plan._tag === "wait" && plan.wait.reason === "emptyPool"
      ? null
      : (nextAccountKey ?? explicit?.accountKey ?? currentAccountKey);
  const rowOf = ({ accountKey, instanceId, block, backAt, limit, keep }: PoolCandidate) => {
    const { settings, owner } = byKey.get(accountKey)!;
    return {
      accountKey,
      instanceId,
      name: settings.name,
      icon: settings.icon,
      color: settings.color,
      percent: accountLeftPercent(input, accountKey),
      keep,
      backAt,
      limit,
      mark:
        explicit?.accountKey === accountKey
          ? explicit._tag
          : !explicit && !unrecorded && accountKey === nextAccountKey
            ? "nextTurn"
            : null,
      reason: block,
      fix: block === null ? null : fixes[block],
      selectable: block === null || block === "keepReached",
      choice: {
        _tag: "picked",
        accountKey,
        ...(block === "keepReached" && { spendKept: true as const }),
      },
      crossing: crossing({ _tag: "account", accountKey }, owner),
    } as const;
  };
  const sections = [
    { _tag: "pool", rows: members.filter((row) => !row.backup).map(rowOf) },
    { _tag: "backup", rows: members.filter((row) => row.backup).map(rowOf) },
    { _tag: "outside", rows: outside.map(rowOf) },
  ] as const;
  const rows = sections.flatMap((section) => section.rows);
  const pinnedRow = rows.find((row) => row.mark === "pinned");
  const afterThat = followingAccount(
    input,
    members,
    outside,
    selected,
    choice._tag !== "pinned" && (pool?.settings.switchAutomatically ?? true),
  );
  const bottomLine = () => {
    const line = preview ?? choice;
    switch (line._tag) {
      case "automatic": {
        const automatic = preview
          ? planPoolTurn({ ...input, thread: { ...thread, accountChoice: line } })
          : plan;
        if (automatic._tag === "wait") return { _tag: "wait", wait: automatic.wait } as const;
        if (!preview && !plan.endsChoice) return afterThat;
        return {
          _tag: "runsNow",
          accountKey: automatic._tag === "move" ? automatic.to.accountKey : currentAccountKey,
        } as const;
      }
      case "returnAtReset":
        return { _tag: "backTo", accountKey: line.accountKey, at: line.at } as const;
      case "pinned":
        return { _tag: "pinned", accountKey: line.accountKey } as const;
      case "picked": {
        const { accountKey } = line;
        const row = rows.find((entry) => entry.accountKey === accountKey);
        if (!row || !row.selectable)
          return {
            _tag: "unavailable",
            accountKey,
            reason: row?.reason ?? "accountNotFound",
            limit: row?.limit ?? null,
            backAt: row?.backAt ?? null,
          } as const;
        if ((preview && row.reason === "keepReached") || line.spendKept) {
          return { _tag: "spendKept", accountKey, percent: row.percent } as const;
        }
        const keep = [row.keep, DEFAULT_KEEP].find((amount) => amount._tag === "percent");
        return { _tag: "picked", accountKey, percent: keep?.left ?? null } as const;
      }
    }
  };

  return {
    _tag: "ready",
    currentAccountKey,
    nextAccountKey,
    choice,
    showChip:
      (unrecorded && accounts.length > 1) ||
      pools.length > 1 ||
      choice._tag === "pinned" ||
      rows.filter((row) => row.selectable).length !== 1,
    automaticChecked: explicit === null,
    sections: sections.filter((section) => section.rows.length > 0),
    pools: (unrecorded ? [] : pools).map(({ id, settings }) => ({
      poolId: id,
      name: settings.name,
      selected: id === pool?.id,
      crossing: crossing({ _tag: "pool", poolId: id }, settings.owner),
    })),
    pin: explicit && {
      accountKey: explicit.accountKey,
      checked: explicit._tag === "pinned",
      choice:
        explicit._tag === "picked"
          ? ({ _tag: "pinned", accountKey: explicit.accountKey } as const)
          : (pinnedRow?.choice ?? ({ _tag: "picked", accountKey: explicit.accountKey } as const)),
    },
    bottomLine: unrecorded ? null : bottomLine(),
    details: {
      account: selected,
      afterThat,
      pool: resolved && { ...resolved, name: pool?.settings.name ?? null },
    },
  } as const;
}

export function modelAccountLine(given: MenuInput & { readonly instanceId?: ProviderInstanceId }) {
  // A row on another account is judged as the pick it would make, not against the pin it ends.
  const chosen = threadAccountChoice(given.thread)._tag;
  const row =
    given.instanceId && (chosen === "pinned" || chosen === "picked")
      ? modelPickRow(accountMenuModel(given), given, given.instanceId)
      : null;
  const input: MenuInput = row
    ? {
        ...given,
        thread: {
          ...given.thread,
          accountChoice: row.choice,
          ...(row.crossing && {
            acceptedCrossings: [
              ...(given.thread.acceptedCrossings ?? []),
              { ...row.crossing.answer, at: given.now },
            ],
          }),
        },
      }
    : given;
  const issue = accountViewIssue(input);
  if (issue) return issue;
  const plan: PoolTurnPlan = poolUnrecorded(input) ? { _tag: "stay" } : planPoolTurn(input);
  const nameOf = (key: AccountKey | null) =>
    input.book.accounts.find((row) => row.key === key)?.settings.name ?? null;
  if (plan._tag === "stay")
    return { _tag: "current", accountKey: input.currentAccountKey } as const;
  if (plan._tag === "move") {
    const { accountKey } = plan.to;
    return { _tag: "runsOn", accountKey, name: nameOf(accountKey) } as const;
  }
  const { wait } = plan;
  return {
    _tag: "unavailable",
    wait,
    pinned: threadAccountChoice(input.thread)._tag === "pinned",
    name: nameOf(wait.accountKey),
    model: input.model,
  } as const;
}

/**
 * The menu row a model-button pick on `instanceId` replaces a pin or an earlier pick with. Null
 * leaves the chat's choice alone: the same account, or one the menu would not offer.
 */
export function modelPickRow(
  menu: ReturnType<typeof accountMenuModel>,
  input: Pick<PoolTurnInput, "book" | "signIns" | "environmentId">,
  instanceId: ProviderInstanceId,
) {
  if (menu._tag !== "ready") return null;
  const { choice } = menu;
  if (choice._tag !== "pinned" && choice._tag !== "picked") return null;
  const shares = input.book.instances.find(
    (row) => row.environmentId === input.environmentId && row.instanceId === instanceId,
  )?.sharesLoginOf;
  const key = input.signIns.find((row) => row.instanceId === (shares ?? instanceId))?.accountKey;
  if (!key || key === choice.accountKey) return null;
  const rows = menu.sections.flatMap((section) => section.rows);
  return rows.find((row) => row.accountKey === key && row.selectable) ?? null;
}
