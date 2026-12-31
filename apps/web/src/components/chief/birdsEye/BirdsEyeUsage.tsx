import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { profileForEnvironment } from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { ConciergeBellIcon, GaugeIcon } from "lucide-react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { useClientSettings } from "../../../hooks/useSettings";
import { useFormattingLocale } from "../../../i18n/I18nProvider";
import { cn } from "../../../lib/utils";
import { useAccountFleetWithReadings } from "../../../state/accountSwitching";
import { useThreadShell } from "../../../state/entities";
import { environmentPresentations } from "../../../state/presentation";
import { ClaudeAI, OpenAI } from "../../Icons";
import { accountDisplayLabel } from "../../settings/addAccountDialog.logic";
import { PROFILE_ICONS } from "../../sidebar/profiles/profileLook";
import { sidebarProfilesAtom } from "../../sidebar/profiles/useSidebarProfiles";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { signInKey, timeOrDay } from "../usageLimits.logic";
import { useRefreshedReadings } from "../UsageLimits";
import { type UsageBarLine, usageLines } from "./birdsEye.logic";
import { BirdsEyeSection } from "./BirdsEyeSection";

/** Beside the chat and on a phone a name has its own line, with its bars under it. */
const COLUMNS =
  "grid grid-cols-2 items-center gap-x-3 px-2.5 @sm/birds-eye:grid-cols-[minmax(0,1fr)_6rem_6rem]";
const NAME = "col-span-2 @sm/birds-eye:col-span-1";

function Bar({ line, label }: { line: UsageBarLine | null; label: string }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const format = useClientSettings((client) => client.timestampFormat);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  if (line === null) {
    return <span className="text-muted-foreground">–</span>;
  }
  const left = Math.round(line.left);
  const readAt =
    line.staleAt === null
      ? undefined
      : gt`at ${{ time: timeOrDay(line.staleAt, now, format, locale) }}`;
  const bar = (
    <>
      <span aria-hidden className="relative h-1.5 min-w-0 flex-1 rounded-full bg-foreground/10">
        <span
          className={cn(
            "absolute inset-y-0 start-0 rounded-full",
            line.low ? "bg-warning" : "bg-foreground/80",
          )}
          style={{ width: `${Math.max(0, Math.min(100, line.left))}%` }}
        />
        {line.mark === null ? null : (
          <span
            data-slot="birds-eye-mark"
            className="absolute -inset-y-1 w-0.5 rounded-full bg-foreground"
            style={{ insetInlineStart: `clamp(1px, ${line.mark}%, calc(100% - 3px))` }}
          />
        )}
      </span>
      <span
        className={cn("w-9 shrink-0 text-end tabular-nums", left === 0 && "font-semibold")}
        aria-label={`${label} ${left}%`}
      >
        {left}%
      </span>
    </>
  );
  const className = "flex min-w-0 items-center gap-2";
  return readAt === undefined ? (
    <span className={className}>{bar}</span>
  ) : (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            role="group"
            aria-description={readAt}
            className={cn(
              className,
              "rounded-sm opacity-60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          />
        }
      >
        {bar}
      </TooltipTrigger>
      <TooltipPopup>{readAt}</TooltipPopup>
    </Tooltip>
  );
}

/** What is left per account: a table, or on a phone a fold that names the lowest one. */
export function BirdsEyeUsage({
  environmentId,
  threadId,
  lost,
  fold,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  lost: ReadonlyMap<EnvironmentId, number | null>;
  fold?: { readonly open: boolean; readonly onToggle: () => void };
}) {
  const gt = useGT();
  const m = useMessages();
  const { fleet, readings, usage, environmentIds } = useAccountFleetWithReadings();
  useRefreshedReadings(environmentIds);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const profiles = useAtomValue(sidebarProfilesAtom);
  const chat = useThreadShell(scopeThreadRef(environmentId, threadId));
  const now = Date.parse(`${useNowMinute()}:00Z`);

  const unread = new Set([
    ...usage.failedEnvironments,
    ...usage.unavailable.map((entry) => entry.environmentId),
  ]);
  const lines = usageLines({
    accounts: fleet.accounts,
    readings,
    reachable: new Set(environmentIds.filter((id) => !lost.has(id) && !unread.has(id))),
    disabled: new Set(
      [...presentations].flatMap(([id, { serverConfig }]) =>
        (serverConfig?.providers ?? [])
          .filter((provider) => !provider.enabled)
          .map((provider) => signInKey(id, provider.instanceId)),
      ),
    ),
    now,
  });
  if (lines.length === 0) return null;

  const source = chat?.source;
  const choice = source?.accountChoice;
  const chiefAccount =
    choice?._tag === "picked" || choice?._tag === "pinned"
      ? choice.accountKey
      : source && source.accountPool === undefined
        ? fleet.accounts.find(({ signIns }) =>
            signIns.some(
              (signIn) =>
                signIn.environmentId === environmentId &&
                signIn.instanceId === source.modelSelection.instanceId,
            ),
          )?.key
        : undefined;

  const workspaceOrder = (environment: EnvironmentId) =>
    profiles.length === 0 ? 0 : profiles.indexOf(profileForEnvironment(environment, profiles));
  const rows = lines
    .toSorted(
      (a, b) =>
        workspaceOrder(a.environmentIds[0]!) - workspaceOrder(b.environmentIds[0]!) ||
        a.account.provider.localeCompare(b.account.provider),
    )
    .map((line) => {
      const profile =
        profiles.length === 0
          ? undefined
          : profileForEnvironment(line.environmentIds[0]!, profiles);
      return {
        ...line,
        name: accountDisplayLabel(line.account, fleet, m),
        brand: profile === undefined,
        Icon: profile
          ? PROFILE_ICONS[profile.icon]
          : line.account.provider === "codex"
            ? OpenAI
            : ClaudeAI,
      };
    });
  const lowest = rows
    .flatMap(({ name, week, month }) =>
      [week, month].flatMap((bar) => (bar === null ? [] : { name, left: bar.left })),
    )
    .toSorted((a, b) => a.left - b.left)[0];
  const week = gt({ context: "usage limit window of seven days" })`Week`;
  const month = gt`Month`;

  const table = (
    <div role="table" aria-label={gt`Usage left`} className="flex flex-col gap-1 text-xs">
      <div role="row" className={cn(COLUMNS, "font-medium text-muted-foreground")}>
        <span role="columnheader" className={NAME}>
          {fold ? null : gt`Usage left`}
        </span>
        <span role="columnheader">{week}</span>
        <span role="columnheader">{month}</span>
      </div>
      {rows.map(({ account, name, brand, Icon, week: weekBar, month: monthBar }) => (
        <div
          role="row"
          key={account.key}
          className={cn(COLUMNS, "min-h-6 pb-1.5 @sm/birds-eye:pb-0")}
        >
          <span
            role="rowheader"
            className={cn(NAME, "flex min-w-0 items-center gap-2 text-foreground/90")}
          >
            <Icon
              aria-hidden
              className={cn("size-3.5 shrink-0 text-icon-muted", brand && "fill-current")}
            />
            <span className="min-w-0 wrap-anywhere">{name}</span>
            {account.key === chiefAccount ? (
              <ConciergeBellIcon
                role="img"
                aria-label={gt`Chief runs on this account`}
                className="size-3 shrink-0 text-icon-muted"
              />
            ) : null}
          </span>
          <span role="cell">
            <Bar line={weekBar} label={week} />
          </span>
          <span role="cell">
            <Bar line={monthBar} label={month} />
          </span>
        </div>
      ))}
    </div>
  );

  return fold ? (
    <BirdsEyeSection
      icon={GaugeIcon}
      title={gt`Usage left`}
      summary={lowest ? `${Math.round(lowest.left)}% · ${lowest.name}` : null}
      open={fold.open}
      onToggle={fold.onToggle}
    >
      {table}
    </BirdsEyeSection>
  ) : (
    <div className="mt-1 border-t border-border/65 pt-3 pb-1.5">{table}</div>
  );
}
