import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  AuthDiagnosticsReadScope,
  EnvironmentId,
  isJarvisThread,
  type AccountSwitchingSettings,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerSettings,
  type ThreadAccountMode,
} from "@t3tools/contracts";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useEffect, useRef } from "react";

import {
  accountChipView,
  typicalTurnMinutes,
  type AccountChip,
} from "../components/chat/composerAccountChip.logic";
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
import { environmentThreadDetails } from "./threads";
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
  const { connected, fleet, load } = useAccountFleet();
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
