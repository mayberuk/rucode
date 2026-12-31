import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import { ArrowRightLeftIcon, PinIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { useAccountFleet } from "../../state/accounts";
import { useThreadAccountChip } from "../../state/accountSwitching";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { formatDateTimeTimestamp, formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { PopoverClose, PopoverTitle } from "../ui/popover";
import {
  accountSwitchActions,
  accountSwitchLabeler,
  accountSwitchPill,
  accountSwitchRows,
  accountSwitchThreadState,
  switchTimeFormatter,
  type AccountLabelOf,
} from "./accountSwitchDivider.logic";
import { TimelineSystemDivider } from "./TimelineSystemDivider";

type AccountSwitchItem = Extract<OrchestrationV2TurnItem, { type: "account_switch" }>;

function useSwitchTimes() {
  const messages = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const minute = useNowMinute();
  const now = DateTime.makeUnsafe(Date.parse(`${minute}:00.000Z`));
  const formatTime = switchTimeFormatter({
    now,
    clock: (at) =>
      formatDayAwareTimestamp(
        DateTime.formatIso(at),
        timestampFormat,
        DateTime.toEpochMillis(at),
        undefined,
        messages,
      ),
    dated: (at) => formatDateTimeTimestamp(DateTime.formatIso(at), timestampFormat),
  });
  return { formatAt: formatTime, formatReset: formatTime, now };
}

/** The durable record of a move between accounts; its popover says why and what happens next. */
export function AccountSwitchDivider(props: {
  readonly environmentId: EnvironmentId;
  readonly item: AccountSwitchItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const messages = useMessages();
  const { fleet } = useAccountFleet();
  const record = props.item.switch;
  const labelOf = accountSwitchLabeler(fleet, record.poolKey, messages, [
    record.fromAccountKey,
    record.toAccountKey,
  ]);
  const { formatAt } = useSwitchTimes();
  const pill = accountSwitchPill(record, labelOf, formatAt, messages);
  return (
    <TimelineSystemDivider
      label={pill.label}
      detail={pill.detail ? `·\u00a0${pill.detail}` : null}
      icon={ArrowRightLeftIcon}
      popover={{
        accessibleName: pill.accessibleName,
        content: (
          <AccountSwitchDetails
            environmentId={props.environmentId}
            item={props.item}
            visibility={props.visibility}
            title={pill.title}
            labelOf={labelOf}
          />
        ),
      }}
    />
  );
}

// Mounted only while the popover is open, so a long thread's dividers do not each read the
// thread's accounts.
function AccountSwitchDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly item: AccountSwitchItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly title: string;
  readonly labelOf: AccountLabelOf;
}) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { environmentId, item, labelOf, visibility } = props;
  const record: AccountSwitchRecord = item.switch;
  // An inherited switch moved the source thread, not the one on screen: it keeps its recorded
  // facts and offers nothing that would change or describe the viewed thread.
  const chip = useThreadAccountChip(
    visibility === "local"
      ? { kind: "thread", threadRef: scopeThreadRef(environmentId, item.threadId) }
      : null,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { formatReset, now } = useSwitchTimes();
  const setAccountMode = useOrchestrationCommand(
    threadEnvironment.setAccountMode,
    "account mode update",
  );
  const thread = accountSwitchThreadState(chip, record);
  const rows = accountSwitchRows(
    {
      record,
      thread,
      visibility,
      labelOf,
      formatReset,
      formatTokens: (tokens) => formatContextWindowTokens(tokens, locale),
    },
    messages,
  );
  const actions = canOperate
    ? accountSwitchActions({ record, thread, now, labelOf, formatReset }, messages)
    : [];
  return (
    <div className="py-1 text-xs">
      <div className="flex items-center gap-2">
        <ArrowRightLeftIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <PopoverTitle>{props.title}</PopoverTitle>
      </div>
      <dl className="mt-2.5 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        {rows.map((row) => (
          <div key={row.key} data-account-switch-row={row.key} className="contents">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="text-foreground/80 tabular-nums">{row.value}</dd>
          </div>
        ))}
      </dl>
      {actions.length === 0 ? null : (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
          {actions.map((action) => (
            <PopoverClose
              key={action.kind}
              render={
                <Button
                  size="xs"
                  variant={action.kind === "pin" ? "outline" : "ghost"}
                  onClick={() =>
                    void setAccountMode({
                      environmentId,
                      input: { threadId: item.threadId, accountMode: action.mode },
                    })
                  }
                />
              }
            >
              {action.kind === "pin" ? <PinIcon aria-hidden /> : null}
              {action.label}
            </PopoverClose>
          ))}
        </div>
      )}
    </div>
  );
}
