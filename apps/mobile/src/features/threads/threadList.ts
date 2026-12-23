import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListRowItem as SharedThreadListRowItem,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  resolveSnoozePresets,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  isLeftToCoordinator,
  type CoordinatedThreadFields,
} from "@t3tools/client-runtime/state/threads";
import type { RunStatusKind } from "@t3tools/client-runtime/runs/presentation";
import type { EnvironmentId, PluginRun, ThreadId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { mSource, msg, part as gtPart, plural } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";

export type ThreadListRowItem = SharedThreadListRowItem<PendingNewTask>;

export function isThreadListRowItem(value: { readonly type: string }): value is ThreadListRowItem {
  return (
    value.type === "list-thread" ||
    value.type === "list-group" ||
    value.type === "list-pending" ||
    value.type === "list-project-folder" ||
    value.type === "list-project-folder-more" ||
    value.type === "list-working-shelf" ||
    value.type === "list-snoozed-shelf" ||
    value.type === "list-settled-shelf"
  );
}

export function resolveThreadListSnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, settings ? { presets: settings } : {}, resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

export function threadListShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListRowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListVariant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = mSource,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  // Leaves out empty parts, such as a ready row's time label while its Done is hidden.
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * A run's role threads share one row, so a run with several supervisor incarnations is not
 * listed once per incarnation. A thread left to a coordinator has no row to share, so it stands
 * for the run only when every role thread is. Returns `threads` itself when nothing folds, to keep
 * the list's identity for memoised layout.
 */
export function foldRunThreads<
  T extends CoordinatedThreadFields & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly updatedAt: string;
  },
>(
  threads: ReadonlyArray<T>,
  runsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<PluginRun>>,
): ReadonlyArray<T> {
  const presentByEnvironment = new Map<EnvironmentId, Map<ThreadId, T>>();
  for (const thread of threads) {
    if ((runsByEnvironment.get(thread.environmentId)?.length ?? 0) === 0) continue;
    const present = presentByEnvironment.get(thread.environmentId) ?? new Map<ThreadId, T>();
    present.set(thread.id, thread);
    presentByEnvironment.set(thread.environmentId, present);
  }

  const folded = new Map<EnvironmentId, Set<ThreadId>>();
  const representatives = new Map<EnvironmentId, Set<ThreadId>>();
  for (const [environmentId, present] of presentByEnvironment) {
    const dropped = new Set<ThreadId>();
    const kept = new Set<ThreadId>();
    for (const { roles } of runsByEnvironment.get(environmentId) ?? []) {
      const { driver, supervisor } = roles;
      const roleThreads = new Set([...driver.threadIds, ...supervisor.threadIds]);
      for (const current of [supervisor.threadId, driver.threadId]) {
        if (current !== null) roleThreads.add(current);
      }
      const listed = [...roleThreads].filter((threadId) => {
        const thread = present.get(threadId);
        return thread !== undefined && !isLeftToCoordinator(thread);
      });
      const candidates = listed.length > 0 ? new Set(listed) : roleThreads;
      let representative =
        [supervisor.threadId, driver.threadId].find(
          (current) => current !== null && present.has(current) && candidates.has(current),
        ) ?? null;
      if (representative === null) {
        let newestAt = -1;
        for (const threadId of candidates) {
          const thread = present.get(threadId);
          if (thread === undefined) continue;
          const timestamp = Date.parse(thread.updatedAt);
          const updatedAt = Number.isNaN(timestamp) ? 0 : timestamp;
          if (updatedAt > newestAt) {
            newestAt = updatedAt;
            representative = threadId;
          }
        }
      }
      if (representative === null) continue;
      kept.add(representative);
      for (const threadId of roleThreads) {
        if (threadId !== representative && present.has(threadId)) dropped.add(threadId);
      }
    }
    folded.set(environmentId, dropped);
    representatives.set(environmentId, kept);
  }

  const result = threads.filter((thread) => {
    const dropped = folded.get(thread.environmentId);
    return (
      dropped === undefined ||
      !dropped.has(thread.id) ||
      representatives.get(thread.environmentId)?.has(thread.id) === true
    );
  });
  return result.length === threads.length ? threads : result;
}

/** Run states the thread list colours like a thread that needs attention. */
export function runRowNeedsAttention(kind: RunStatusKind): boolean {
  return kind === "needs-you" || kind === "degraded" || kind === "rate-limited";
}
