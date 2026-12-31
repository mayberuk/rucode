import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
} from "@t3tools/contracts/accountSwitching";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import {
  threadAccountChipData,
  type SwitchAnnouncement,
  type ThreadAccountChipData,
} from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";

import { useNowMinuteMs } from "../../lib/clock";
import { useAccountFleet, useAccountReadings } from "../../state/accounts";
import { useEnvironmentPresentation } from "../../state/presentation";

export type ComposerAccountThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "providerInstanceId" | "accountMode" | "latestRun"
>;

/** Null when the thread's instance is not bound to a registered Claude or Codex account. */
export function composerAccountChip(input: {
  readonly thread: ComposerAccountThread;
  readonly fleet: AccountFleet;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly settings: AccountSwitchingSettings;
  readonly now: DateTime.Utc;
}): ThreadAccountChipData | null {
  const { thread } = input;
  const completedAt = thread.latestRun?.completedAt ?? null;
  const chipInput = {
    environmentId: thread.environmentId,
    instanceId: thread.providerInstanceId,
    isDraft: false,
    mode: thread.accountMode,
    lastRunEndedAt: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
    fleet: input.fleet,
    readings: input.readings,
    settings: input.settings,
    now: input.now,
  };
  const chip = threadAccountChipData(chipInput);
  const announcement = chip?.announcement ?? null;
  if (chip === null || announcement === null) return chip;
  // Each option reports its own tighter window, which can differ from the window the announced
  // move is about. The banner's figures are the single source: the two accounts it names take
  // them, and every other option reads the announced window, so menu and banner never disagree.
  const inWindow = threadAccountChipData({
    ...chipInput,
    readings: input.readings.map((reading) => ({
      ...reading,
      windows: reading.windows.filter((window) => window.kind === announcement.windowKind),
    })),
  });
  return {
    ...chip,
    options: chip.options.map((option) => {
      const match = inWindow?.options.find((entry) => entry.accountKey === option.accountKey);
      const read =
        match === undefined || match.leftPercent === null
          ? option
          : { ...option, leftPercent: match.leftPercent, resetsAt: match.resetsAt };
      if (option.accountKey === announcement.fromAccountKey) {
        return { ...read, leftPercent: announcement.fromLeftPercent };
      }
      if (option.accountKey === announcement.toAccountKey && announcement.toLeftPercent !== null) {
        return { ...read, leftPercent: announcement.toLeftPercent };
      }
      return read;
    }),
  };
}

/** A dismissed banner stays hidden while this holds: the destination and whether the move is next. */
export function bannerDismissKey(announcement: SwitchAnnouncement): string {
  return `${announcement.toAccountKey}:${announcement.imminent ? "next" : "near"}`;
}

/** One machine's own switching settings; an older server sends none, which means the defaults. */
export function switchingSettingsOf(
  presentation: {
    readonly serverConfig: {
      readonly settings: { readonly accountSwitching?: AccountSwitchingSettings | undefined };
    } | null;
  } | null,
): AccountSwitchingSettings {
  return (
    presentation?.serverConfig?.settings.accountSwitching ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS
  );
}

export function useComposerAccountChip(
  thread: ComposerAccountThread | null,
): ThreadAccountChipData | null {
  const { fleet } = useAccountFleet();
  const { readings } = useAccountReadings();
  const { presentation } = useEnvironmentPresentation(thread?.environmentId ?? null);
  const nowMs = useNowMinuteMs();
  if (thread === null) return null;
  return composerAccountChip({
    thread,
    fleet,
    readings,
    settings: switchingSettingsOf(presentation),
    now: DateTime.makeUnsafe(nowMs),
  });
}
