import { accountMoveMarker } from "@t3tools/client-runtime/state/accountNotices";
import type { AccountPoolBook, AccountSwitchRecord, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useMessages, useGT } from "gt-react";
import { ArrowRightIcon, ArrowRightLeftIcon } from "lucide-react";
import { createContext, type ReactNode } from "react";
import { usePrimarySettings } from "../../hooks/useSettings";
import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { useQuietThreadProjection } from "../../state/entities";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { PopoverTitle } from "../ui/popover";

import { ComposerAccountMenu, type ComposerAccount } from "./ComposerAccountMenu";
import { TimelineSystemDivider } from "./TimelineSystemDivider";

export const MoveAccountContext = createContext<ComposerAccount | null>(null);

const confirmLabel = copy.dialogs.useAccount;

type Props = {
  record: AccountSwitchRecord;
  book: AccountPoolBook;
  account: ComposerAccount | null;
  summary?: ReactNode;
};

export function AccountMoveMarker(props: Props) {
  const m = useMessages();
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  const { book, record } = props;
  const marker = accountMoveMarker({ book, record });
  if (marker._tag !== "ready") return null;
  const from = marker.from.name ?? m(copy.page.account);
  const to = marker.to.name ?? m(copy.page.account);
  const { markers } = copy;
  const trigger = record.trigger;
  const left = Math.round(trigger?.leftPercent ?? 0);
  const line = () => {
    switch (marker.line) {
      case "moved":
        return markers.moved(from, to);
      case "movedToCompany":
        return markers.movedToCompany(from, to);
      case "movedWithSummary":
        return markers.movedWithSummary(from, to);
      case "companyAccount":
        return markers.companyAccount(from, left, to);
      case "summary":
        return markers.summary(from, left, to);
      case "continued":
        return markers.continued(from, to);
      case "downTo":
        return markers.downTo(from, left, to);
      case "downToWithReset":
        return markers.downToWithReset(
          from,
          left,
          formatDateTimeTimestamp(DateTime.formatIso(trigger!.resetsAt!), format),
          to,
        );
    }
  };
  const label = m(line());
  return (
    <TimelineSystemDivider
      label={label}
      icon={ArrowRightLeftIcon}
      popover={{
        accessibleName: label + " · " + m(markers.why),
        content: <MoveDetails {...props} from={from} to={to} />,
      }}
    />
  );
}

export function AccountMoveSummary({
  threadRef,
  runId,
}: {
  threadRef: ScopedThreadRef;
  runId: AccountSwitchRecord["runId"];
}) {
  const projection = useQuietThreadProjection(threadRef);
  const handoff = projection?.projection.turnItems.find(
    (item) => item.type === "handoff" && item.runId === runId,
  );
  return handoff?.type === "handoff" ? handoff.summary : null;
}

function MoveDetails({ record, from, to, account, summary }: Props & { from: string; to: string }) {
  const m = useMessages();
  const gt = useGT();
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  const at = DateTime.formatIso(record.at);
  const cause = record.cause ?? record.reason;
  const reason =
    cause === "returnAtReset"
      ? "returnedAfterReset"
      : cause === "weeklyLow" ||
          cause === "fiveHourLow" ||
          cause === "idleLow" ||
          cause === "forecastLow"
        ? "keepReached"
        : cause;
  const menu = account?.menu;
  const rows = menu?._tag === "ready" ? menu.sections.flatMap((section) => section.rows) : [];
  return (
    <div className="max-h-[65dvh] space-y-2 overflow-y-auto py-1 text-sm wrap-anywhere">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <PopoverTitle>{m(copy.markers.why)}</PopoverTitle>
        <time dateTime={at} className="text-xs text-foreground/85 tabular-nums">
          {formatDateTimeTimestamp(at, format)}
        </time>
      </div>
      <div className="flex items-center gap-2 font-medium" dir="ltr">
        <span dir="auto">{from}</span>
        <ArrowRightIcon className="size-4 shrink-0" aria-hidden />
        <span dir="auto">{to}</span>
      </div>
      <p className="text-xs text-foreground/90">
        {m(reason === "cacheExpired" ? copy.markers.movedWhileIdle : copy.markers.causes[reason])}
      </p>
      {summary ? (
        <div className="border-t border-border pt-2 text-xs">
          <div className="font-medium">{gt`Summary`}</div>
          <p dir="auto" className="mt-1 whitespace-pre-wrap text-foreground/90">
            {summary}
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1 empty:hidden">
        {([record.fromAccountKey, record.toAccountKey] as const).map((key, index) => {
          const row = rows.find((entry) => entry.accountKey === key);
          const label = index === 0 ? from : to;
          return account && !account.disabled && row?.selectable && !row.crossing ? (
            <div key={key} className="flex max-w-full flex-col">
              <Button
                variant="ghost"
                size="xs-multiline"
                onClick={() =>
                  account.onChange({
                    choice: index === 0 ? row.choice : { _tag: "pinned", accountKey: key },
                  })
                }
              >
                <span dir="auto" className="min-w-0 wrap-anywhere">
                  {m(index === 0 ? confirmLabel(label) : copy.menu.pinTo(label))}
                </span>
              </Button>
            </div>
          ) : null;
        })}
        {account && !account.disabled ? <ComposerAccountMenu account={account} banner /> : null}
      </div>
    </div>
  );
}
