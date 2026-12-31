import { accountMenuModel } from "@t3tools/client-runtime/state/accountMenu";
import type { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitEstimate, UsageLimitEstimateBucket } from "@t3tools/contracts/usage";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { resolveThreadPool, type PoolTurnInput } from "@t3tools/shared/accountPools";
import type * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { accountPoolCopy } from "../../state/accountPoolCopy";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";

const SEGMENT_ORDER = ["thisInitiative", "otherInitiatives", "everythingElse"] as const;

export interface UsageEstimateSegment {
  readonly kind: (typeof SEGMENT_ORDER)[number];
  readonly percent: number;
  readonly usd: number;
}

export interface UsageWindowSplit {
  readonly pricedUsd: number;
  readonly lastSampleAt: string;
  readonly segments: readonly UsageEstimateSegment[] | null;
}

function initiativeSegments(
  buckets: readonly UsageLimitEstimateBucket[],
  slug: string,
): readonly UsageEstimateSegment[] {
  const totals = {
    thisInitiative: { percent: 0, usd: 0 },
    otherInitiatives: { percent: 0, usd: 0 },
    everythingElse: { percent: 0, usd: 0 },
  };
  for (const { initiative, percent, usd } of buckets) {
    if (!Number.isFinite(usd) || usd <= 0 || !Number.isFinite(percent) || percent < 0) continue;
    const kind =
      initiative === slug
        ? "thisInitiative"
        : initiative === null
          ? "everythingElse"
          : "otherInitiatives";
    totals[kind].percent += percent;
    totals[kind].usd += usd;
  }
  return SEGMENT_ORDER.filter((kind) => totals[kind].usd > 0).map((kind) => ({
    kind,
    ...totals[kind],
  }));
}

export function usageEstimateSplit(
  estimate: UsageLimitEstimate | undefined,
  instanceId: ProviderInstanceId,
  initiativeSlug: string | null,
): ReadonlyMap<string, UsageWindowSplit> | null {
  const account = estimate?.accounts.find(({ instanceIds }) => instanceIds.includes(instanceId));
  if (account === undefined) return null;

  const splits = new Map<string, UsageWindowSplit>();
  for (const { windowId, pricedUsd, buckets } of account.windows) {
    if (!Number.isFinite(pricedUsd) || pricedUsd <= 0) continue;
    const segments = initiativeSlug === null ? null : initiativeSegments(buckets, initiativeSlug);
    if (segments?.length === 0) continue;
    splits.set(windowId, { pricedUsd, segments, lastSampleAt: account.lastSampleAt });
  }
  return splits;
}

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}

export function threadDetailsAccount(
  input: PoolTurnInput,
  machine: string,
  timeOf: (at: DateTime.Utc) => string,
  fallbackAccount: (key: AccountKey) => string,
  m: MessageResolver = mSource,
) {
  const model = accountMenuModel(input);
  const resolved = model._tag === "ready" ? model.details.pool : resolveThreadPool(input);
  const account = model._tag === "ready" ? model.details.account : input.currentAccountKey;
  const afterThat = model._tag === "ready" ? model.details.afterThat : null;
  const current =
    model._tag === "ready"
      ? model.sections
          .flatMap((section) => section.rows)
          .find((row) => row.accountKey === model.details.account)
      : undefined;
  const pinned = model._tag === "ready" && model.choice._tag === "pinned";
  if (account == null && resolved === null) return null;
  const copy = accountPoolCopy.threadDetails;
  const menu = accountPoolCopy.menu;
  const nameOf = (key: AccountKey) =>
    input.book.accounts.find((row) => row.key === key)?.settings.name ?? fallbackAccount(key);
  const afterName = afterThat && nameOf(afterThat.accountKey);
  let following = null;
  let afterThatNote = null;
  if (afterThat && afterName !== null) {
    switch (afterThat._tag) {
      case "backTo":
        following = afterThat.at
          ? m(menu.backTo(afterName, timeOf(afterThat.at)))
          : m(menu.next(afterName));
        break;
      case "onlySignedIn":
        following = m(menu.onlySignedIn(afterName));
        break;
      case "next":
        following = afterName;
        if (current?.keep._tag === "percent" && current.reason !== "keepReached")
          afterThatNote = m(copy.whenDownTo(nameOf(current.accountKey), current.keep.left));
        break;
      case "nextBack":
        following = m(menu.nextBack(afterName, timeOf(afterThat.at)));
        break;
      case "waitsAfterThis":
        // A pin already says it waits for that account.
        following = pinned ? null : m(copy.waitsUntilBack(afterName));
        break;
    }
  }
  const source = {
    thread: copy.threadPool,
    parent: copy.parentPool,
    project: copy.projectDefault,
    machine: copy.machineDefault(machine),
  };
  return {
    account: account === null || account === undefined ? null : nameOf(account),
    afterThat: following,
    afterThatNote,
    accountState: pinned ? m(msg("Pinned")) : null,
    pool: resolved && accountPoolLabel(input.book, resolved.poolId, input.provider),
    // The account's own pool is the ordinary case and needs no explanation.
    poolSource: resolved && resolved.from !== "account" ? m(source[resolved.from]) : null,
  };
}
