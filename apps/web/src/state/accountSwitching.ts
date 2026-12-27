import { accountMenuModel } from "@t3tools/client-runtime/state/accountMenu";
import { environmentPoolBook } from "@t3tools/client-runtime/state/accountPools";
import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import {
  choiceAfterPoolChange,
  signInsOutsideScope,
  type PoolTurnInput,
} from "@t3tools/shared/accountPools";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ComposerAccount } from "../components/chat/ComposerAccountMenu";
import type { ProviderInstanceEntry } from "../providerInstances";
import {
  draftLaunchAccount,
  useComposerDraftStore,
  type DraftId,
  type DraftSessionState,
  type DraftAccount,
} from "../composerDraftStore";
import { accountPoolCopy as copy } from "./accountPoolCopy";
import { accountPools } from "./accountPools";
import { useOrchestrationCommand } from "./use-orchestration-command";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/models";
import {
  AuthDiagnosticsReadScope,
  EnvironmentId,
  isJarvisThread,
  type AccountSignIn,
  type AccountSwitchingSettings,
  type AccountPoolBook,
  type AccountPoolKey,
  type AccountProvider,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerSettings,
  type ThreadAccountMode,
} from "@t3tools/contracts";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useMessages, mSource } from "gt-react";
import { use, useEffect, useRef, useState } from "react";

import {
  accountChipView,
  typicalTurnMinutes,
  type AccountChip,
} from "../components/chat/composerAccountChip.logic";
import { poolDisplayName } from "../components/settings/accountPools/add/addToAccountsDialog.logic";
import { accountDisplayLabel } from "../components/settings/addAccountDialog.logic";
import { useUpdateEveryEnvironmentSettings } from "../components/settings/useScopedSettings";
import { useNowMinute } from "../hooks/useNowMinute";
import { usePrimarySettings } from "../hooks/useSettings";
import type { DraftAccountMode } from "../composerDraftStore";
import type { MessageResolver } from "../i18n/messages";
import { useAccountFleet } from "./accounts";
import { useQuietThreadShell } from "./entities";
import { serverEnvironment } from "./server";
import { useEnvironmentsWithScope } from "./session";
import { environmentThreadDetails, threadEnvironment } from "./threads";
import { refreshUsageRead, useUsageAccounts } from "./usageInsights";

/** @public */
export function useAccountSwitchingSettings(): AccountSwitchingSettings {
  return usePrimarySettings((settings) => settings.accountSwitching);
}

/**
 * A shared setting, so the write reaches every connected environment.
 * @public
 */
export function useUpdateAccountSwitchingSettings(): (next: AccountSwitchingSettings) => void {
  const update = useUpdateEveryEnvironmentSettings();
  return (next) => update({ accountSwitching: next });
}

/**
 * The merged fleet and every readable environment's account readings; readings are empty until read.
 * @public
 */
export function useAccountFleetWithReadings() {
  const { connected, fleet, load, labelOf } = useAccountFleet();
  // usage.read needs diagnostics:read; asking without it fails instead of reading.
  const readable = useEnvironmentsWithScope(connected, AuthDiagnosticsReadScope);
  const environmentIds = connected
    .map((environment) => environment.environmentId)
    .filter((environmentId) => readable.has(environmentId));
  const accounts = useUsageAccounts(environmentIds);
  const settledEnvironmentIds = connected
    .map((environment) => environment.environmentId)
    .filter(
      (environmentId) =>
        !load.loading.includes(environmentId) && !load.failed.includes(environmentId),
    );
  return {
    fleet,
    load,
    labelOf,
    usage: accounts,
    readings: accounts.value ?? [],
    pending: accounts.pending,
    environmentIds,
    settledEnvironmentIds,
  };
}

// Well past the 30 s a live read stays fresh: each read asks every machine, and a chat can stay open
// all day.
const READINGS_REFRESH_INTERVAL_MS = 2 * 60_000;

/**
 * Reads the accounts again while `enabled`: when a run ends and on an interval that pauses while
 * the page is hidden. The banner decides from these percentages, so a one-shot read goes stale
 * under a chat that stays open.
 */
// Effects key on the joined ids: a fresh array each render would restart the interval before it fires.
const idsOfKey = (key: string) => key.split("\n").map((id) => EnvironmentId.make(id));

function useAccountReadingsRefresh(
  environmentIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
  lastRunEndedAt: string | null,
) {
  const environmentKey = environmentIds.join("\n");
  const ended = useRef(lastRunEndedAt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks machines again when a run ends, which only the server knows
  useEffect(() => {
    const changed = ended.current !== lastRunEndedAt;
    ended.current = lastRunEndedAt;
    if (changed && enabled && lastRunEndedAt !== null && environmentKey !== "") {
      refreshUsageRead(idsOfKey(environmentKey), { _tag: "accounts" });
    }
  }, [enabled, environmentKey, lastRunEndedAt]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer against machines that change without telling this client
  useEffect(() => {
    if (!enabled || environmentKey === "") return;
    const timer = setInterval(() => {
      if (!document.hidden) refreshUsageRead(idsOfKey(environmentKey), { _tag: "accounts" });
    }, READINGS_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, environmentKey]);
}

export type AccountChipTarget =
  | { readonly kind: "thread"; readonly threadRef: ScopedThreadRef }
  | {
      readonly kind: "draft";
      readonly environmentId: EnvironmentId;
      /** The instance the draft's model selection runs on. */
      readonly instanceId: ProviderInstanceId | null;
      readonly accountMode: ThreadAccountMode | undefined;
    };

const NO_SETTINGS = Atom.make<ServerSettings | null>(null);
const NO_TURN_MINUTES = Atom.make<number | null>(null);

// The shell holds only the latest run and no message, so it cannot leave compaction out. Selecting
// the number keeps a reader from re-rendering on every thread event.
const turnMinutesAtom = Atom.family((thread: Atom.Atom<EnvironmentThreadStructure | null>) =>
  Atom.map(thread, (value) => (value === null ? null : typicalTurnMinutes(value.projection))),
);

function withDisplayLabels(
  chip: AccountChip,
  fleet: AccountFleet,
  resolve: MessageResolver,
): AccountChip {
  const labelOf = (accountKey: string, label: string | null) => {
    if (label !== null) return label;
    const account = fleet.accounts.find((entry) => entry.key === accountKey);
    return account ? accountDisplayLabel(account, fleet, resolve) : null;
  };
  return {
    ...chip,
    label: labelOf(chip.accountKey, chip.label),
    options: chip.options.map((option) => ({
      ...option,
      label: labelOf(option.accountKey, option.label),
    })),
  };
}

/**
 * What the account chip and its banner show for a thread or a new-thread draft, or null when its
 * instance is not bound to a registered Claude or Codex account. Unnamed accounts get their
 * translated default label.
 */
export function useThreadAccountChip(target: AccountChipTarget | null): AccountChip | null {
  const messages = useMessages();
  const shell = useQuietThreadShell(target?.kind === "thread" ? target.threadRef : null);
  const turnMinutes = useAtomValue(
    target?.kind === "thread"
      ? turnMinutesAtom(environmentThreadDetails.quietThreadAtom(target.threadRef))
      : NO_TURN_MINUTES,
  );
  const environmentId =
    target === null
      ? null
      : target.kind === "thread"
        ? target.threadRef.environmentId
        : target.environmentId;
  const { fleet, readings, environmentIds, settledEnvironmentIds } = useAccountFleetWithReadings();
  // Each machine applies its own copy of the shared rules to its own threads.
  const environmentSettings = useAtomValue(
    environmentId === null ? NO_SETTINGS : serverEnvironment.settingsValueAtom(environmentId),
  );
  const primarySettings = useAccountSwitchingSettings();
  const minute = useNowMinute();
  const subject =
    target === null
      ? null
      : target.kind === "thread"
        ? // A Jarvis thread's composer renders no account chip, so it has no banner either.
          shell !== null && !isJarvisThread(shell.source)
          ? {
              instanceId: shell.providerInstanceId,
              mode: shell.accountMode,
              lastRunEndedAt: shell.latestRun?.completedAt ?? null,
            }
          : null
        : { instanceId: target.instanceId, mode: target.accountMode, lastRunEndedAt: null };
  const chip =
    target === null || environmentId === null || !subject
      ? null
      : settledChip(
          {
            environmentId,
            instanceId: subject.instanceId,
            isDraft: target.kind === "draft",
            mode: subject.mode,
            lastRunEndedAt:
              subject.lastRunEndedAt === null ? null : DateTime.makeUnsafe(subject.lastRunEndedAt),
            fleet,
            readings,
            settings: environmentSettings?.accountSwitching ?? primarySettings,
            now: DateTime.makeUnsafe(`${minute}:00.000Z`),
            expectedTurnMinutes: turnMinutes,
          },
          messages,
        );
  // A draft's current account follows its pin, so a chip kept for one pin must not stand in for another.
  const keptKey =
    target === null || subject === null
      ? null
      : `${environmentId}:${subject.instanceId}:${target.kind}:${
          target.kind === "draft" && subject.mode?._tag === "pinned" ? subject.mode.accountKey : ""
        }`;
  const settled = environmentId !== null && settledEnvironmentIds.includes(environmentId);
  // While the machine is not connected, or its accounts are being read again, its sign-ins leave
  // the fleet. The thread's own mode still arrives from the shell, so only the pool is carried over.
  const kept = keptKey === null || settled ? undefined : keptChips.get(keptKey);
  const shown =
    chip ??
    (subject === null || kept === undefined
      ? null
      : { ...kept, mode: subject.mode ?? AUTOMATIC_MODE, announcement: null });
  if (keptKey !== null) rememberChip(keptKey, settled ? chip : (chip ?? kept ?? null));
  useAccountReadingsRefresh(environmentIds, shown !== null, subject?.lastRunEndedAt ?? null);
  return shown;
}

const AUTOMATIC_MODE: ThreadAccountMode = { _tag: "automatic" };

const KEPT_CHIP_LIMIT = 50;

// Module-level so a composer that mounts again, or another thread opened meanwhile, still finds the
// last chip a disconnected machine confirmed. Keyed without the thread id: the pool, labels and
// colours depend on the instance alone (and, for a draft, its pin), and the thread's own mode comes from its shell. Insertion
// order is recency.
const keptChips = new Map<string, AccountChip>();

function rememberChip(key: string, chip: AccountChip | null) {
  keptChips.delete(key);
  if (chip === null) return;
  keptChips.set(key, chip);
  if (keptChips.size > KEPT_CHIP_LIMIT) {
    const oldest = keptChips.keys().next();
    if (!oldest.done) keptChips.delete(oldest.value);
  }
}

function settledChip(
  input: Parameters<typeof accountChipView>[0],
  resolve: MessageResolver,
): AccountChip | null {
  const chip = accountChipView(input);
  if (chip === null) return null;
  const pinnedKey = chip.mode._tag === "automatic" ? null : chip.mode.accountKey;
  // A draft pinned before its model moved to another pool is automatic in the new one.
  const strayDraftPin =
    input.isDraft &&
    pinnedKey !== null &&
    !chip.options.some((option) => option.accountKey === pinnedKey);
  const settled = strayDraftPin ? accountChipView({ ...input, mode: undefined }) : chip;
  return settled === null ? null : withDisplayLabels(settled, input.fleet, resolve);
}

/**
 * The pin a draft launches with. A pin its machine cannot run still goes, so the server refuses it
 * where the chip's banner has already said so, rather than starting on another account unannounced.
 * With no chip because this machine's accounts are loading or could not be read, the stored pin goes as it is;
 * `unverifiedPin` is set whenever the read failed, also under a kept chip, because the banner must say it.
 */
export function useDraftLaunchAccountMode(
  chip: AccountChip | null,
  environmentId: EnvironmentId,
  storedMode: DraftAccountMode | undefined,
): {
  readonly mode: ThreadAccountMode | undefined;
  readonly unverifiedPin: DraftAccountMode | undefined;
} {
  const { load } = useAccountFleet();
  const unreadable = load.failed.includes(environmentId);
  if (chip !== null) {
    return {
      mode: chip.mode._tag === "pinned" ? chip.mode : undefined,
      unverifiedPin: unreadable ? storedMode : undefined,
    };
  }
  return {
    mode: unreadable || load.loading.includes(environmentId) ? storedMode : undefined,
    unverifiedPin: unreadable ? storedMode : undefined,
  };
}

export function missingModelInstances(
  entries: readonly ProviderInstanceEntry[],
  model: string | null,
) {
  return new Set(
    entries
      .filter(
        (entry) =>
          model &&
          model !== "default" &&
          entry.models.length &&
          !entry.snapshot.modelsIncomplete &&
          !entry.models.some((row) => row.slug === model || row.aliases?.includes(model)),
      )
      .map((entry) => entry.instanceId),
  );
}

/** The server words this refusal in English only. */
export function pinRefusal(
  { book, thread }: Pick<PoolTurnInput, "book" | "thread">,
  { choice, poolId }: DraftAccount,
  m: MessageResolver = mSource,
) {
  const pin = thread.accountChoice;
  const pool = book.pools.find((row) => row.id === poolId);
  if (choice || !pool || pin?._tag !== "pinned") return null;
  const from = thread.accountPool?.poolId;
  if (!choiceAfterPoolChange({ book, choice: pin, from, to: pool.id }).refused) return null;
  const account = book.accounts.find((row) => row.key === pin.accountKey)?.settings.name;
  const name = poolDisplayName(pool, m);
  return m(account ? copy.errors.unpinFirst(account, name) : copy.errors.unpinUnknownFirst(name));
}

export async function saveThreadAccountChoice(
  { environmentId, threadId }: ScopedThreadRef,
  update: DraftAccount,
  command: (request: {
    environmentId: EnvironmentId;
    input: DraftAccount & Pick<ScopedThreadRef, "threadId">;
  }) => Promise<AtomCommandResult<unknown, unknown>>,
  m: MessageResolver = mSource,
  refusal: string | null = null,
) {
  const result = await command({ environmentId, input: { threadId, ...update } });
  if (result._tag !== "Failure") return null;
  return isAtomCommandOutcomeUnknown(result)
    ? m(copy.errors.editOutcomeUnknown)
    : (refusal ??
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(copy.errors.editFailed));
}

/** A draft keeps what was chosen under another provider, for switching back, but never sends it. */
function draftAccountFor(draft: DraftAccount, book: AccountPoolBook, provider: string) {
  const accountFits = (key: string) =>
    (book.accounts.find((row) => row.key === key)?.provider ?? provider) === provider;
  const poolFits = (id: string) =>
    (book.pools.find((row) => row.id === id)?.provider ?? provider) === provider;
  const { choice, poolId, crossings = [] } = draft;
  const answers = crossings.filter(({ target }) =>
    target._tag === "pool" ? poolFits(target.poolId) : accountFits(target.accountKey),
  );
  return {
    ...(choice && (choice._tag === "automatic" || accountFits(choice.accountKey)) && { choice }),
    ...(poolId && poolFits(poolId) && { poolId }),
    ...(answers.length > 0 && { crossings: answers }),
  };
}

export function useComposerAccounts(options: {
  ref: ScopedThreadRef;
  threadKey: string;
  draftId: DraftId | null;
  draft: DraftSessionState | null;
  shell: EnvironmentThreadShell | null;
  provider: string | null | undefined;
  entries: readonly ProviderInstanceEntry[];
  model: string | null;
  projectPools: Partial<Record<AccountProvider, AccountPoolKey>> | undefined;
  canOperate: boolean;
  onManage: ComposerAccount["onManage"];
  onSettings: () => void;
  onChooseModel: () => void;
}): (ComposerAccount & { draftAccount: DraftAccount }) | null {
  const { environmentId } = options.ref;
  const { provider, threadKey, entries, model } = options;
  const { shell } = options;
  const m = useMessages();
  const minute = useNowMinute();
  const now = DateTime.makeUnsafe(minute + ":00.000Z");
  const registry = use(RegistryContext);
  const pools = useAtomValue(accountPools.fleetAtom);
  const { load, labelOf, readings, usage, environmentIds, fleet } = useAccountFleetWithReadings();
  const snapshot = pools.machines.find(
    (machine) => machine.environmentId === environmentId,
  )?.snapshot;
  const local = load.snapshots.find((row) => row.environmentId === environmentId);
  const source = environmentPoolBook(pools, environmentId);
  const offline =
    snapshot === "offline" ||
    (snapshot === "loading" && !!shell && !local && !load.loading.includes(environmentId));
  const active =
    (provider === "codex" || provider === "claudeAgent") &&
    (shell ? !isJarvisThread(shell.source) : !!options.draft);
  const ended = shell?.latestRun?.completedAt ?? null;
  useAccountReadingsRefresh(environmentIds, active && !!source, ended);
  const command = useOrchestrationCommand(threadEnvironment.setAccountChoice, {
    reportFailure: false,
  });
  const changeDraft = useComposerDraftStore((state) => state.setDraftAccountChoice);
  const [save, setSave] = useState<{
    threadKey: string;
    pending: boolean;
    error: string | null;
  } | null>(null);
  if (
    !active ||
    snapshot === "olderVersion" ||
    snapshot === "incompatible" ||
    (typeof snapshot === "object" &&
      (snapshot.state === "undone" || snapshot.state === "notConverted"))
  )
    return null;
  const state =
    snapshot === "failed" ||
    load.failed.includes(environmentId) ||
    usage.failedEnvironments.includes(environmentId)
      ? "failed"
      : !source ||
          (!offline &&
            (!local ||
              typeof snapshot !== "object" ||
              snapshot.state === "converting" ||
              (usage.pending && !usage.value)))
        ? "loading"
        : "ready";
  const raw = source ?? emptyPoolBook();
  const book = {
    ...raw,
    accounts: raw.accounts.map((row) => {
      if (row.settings.name) return row;
      const known = fleet.accounts.find((entry) => entry.key === row.key);
      return known
        ? { ...row, settings: { ...row.settings, name: accountDisplayLabel(known, fleet, m) } }
        : row;
    }),
  };
  const instance = book.instances.find(
    (row) => row.environmentId === environmentId && row.instanceId === shell?.providerInstanceId,
  );
  const key =
    local?.signIns.find(
      (row) => row.instanceId === (instance?.sharesLoginOf ?? shell?.providerInstanceId),
    )?.accountKey ??
    instance?.accountKey ??
    null;
  // Nobody can say who is signed in on an offline machine, so it goes by the accounts it last listed.
  const signIns: ReadonlyArray<AccountSignIn> = !offline
    ? (local?.signIns ?? [])
    : book.instances.flatMap(({ environmentId: machine, instanceId, accountKey }) =>
        machine === environmentId && accountKey
          ? {
              instanceId,
              accountKey,
              observedAccountKey: accountKey,
              origin: "addAccount",
              status: "signedIn",
              mismatchKind: null,
              loginExpiresAt: null,
              boundaryOverride: false,
              eligibleForAutomatic: true,
              checkedAt: null,
            }
          : [],
      );
  const draft = draftAccountFor(draftLaunchAccount(options.draft), book, provider);
  const thread = shell ?? {
    accountChoice: draft.choice,
    accountPool: draft.poolId ? { poolId: draft.poolId, from: "thread" as const } : undefined,
    acceptedCrossings: draft.crossings?.map((answer) => ({ ...answer, at: now })),
  };
  const turnedOff = signInsOutsideScope(book, local?.machineScope ?? "any", local?.signIns ?? []);
  for (const entry of entries) if (!entry.enabled) turnedOff.add(entry.instanceId);
  const facts: PoolTurnInput = {
    environmentId,
    provider,
    book,
    model,
    thread,
    currentAccountKey: shell ? key : null,
    signIns,
    readings: offline ? [] : readings,
    turnedOff,
    withoutModel: missingModelInstances(entries, model),
    withoutMemory: new Set(),
    now,
    lastRunEndedAt: ended ? DateTime.makeUnsafe(ended) : null,
    projectPoolId: options.projectPools?.[provider] ?? null,
    parentPoolId: null,
    backgroundWork: backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? []),
    midTurnLimit: null,
    choiceMadeAt: shell ? (shell.accountChoiceAt ?? null) : now,
  };
  const input: ComposerAccount["input"] = { ...facts, state, draft: !shell };
  const onChange = async (update: DraftAccount) => {
    if (offline || !options.canOperate) return;
    const refusal = pinRefusal(facts, update, m);
    if (!shell) {
      setSave(refusal ? { threadKey, pending: false, error: refusal } : null);
      if (refusal) return;
      const { poolId: to, choice } = update;
      const from = draft.poolId;
      changeDraft(
        options.draftId ?? options.ref,
        to && !choice && draft.choice
          ? { ...update, choice: choiceAfterPoolChange({ choice: draft.choice, from, to }).choice }
          : update,
      );
      return;
    }
    setSave({ threadKey, pending: true, error: null });
    const error = await saveThreadAccountChoice(options.ref, update, command, m, refusal);
    setSave({ threadKey, pending: false, error });
  };
  const current = fleet.accounts.find((row) => row.key === key);
  return {
    input,
    draftAccount: draft,
    currentName: current ? accountDisplayLabel(current, fleet, m) : undefined,
    menu: accountMenuModel(input),
    machine: labelOf(environmentId),
    offline,
    disabled:
      offline ||
      !options.canOperate ||
      snapshot === "failed" ||
      (save?.threadKey === threadKey && save.pending),
    error: save?.threadKey === threadKey ? save.error : null,
    onChange,
    onManage: options.onManage,
    onSettings: options.onSettings,
    onChooseModel: options.onChooseModel,
    onRetry: () => {
      setSave(null);
      accountPools.refresh(registry);
      refreshUsageRead(environmentIds, { _tag: "accounts" });
    },
  };
}
