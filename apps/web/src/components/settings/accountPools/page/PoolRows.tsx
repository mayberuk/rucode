import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import { msg, useMessages } from "gt-react";
import { ChevronRightIcon, MonitorIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { ClaudeAI, OpenAI } from "~/components/Icons";
import { cn } from "~/lib/utils";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountSwatch } from "../../AccountAppearancePicker";
import type { Display, Machine, Member, Pool, Selection } from "./presentation";

const rowStyle =
  "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-primary";

export function Meter({ percent }: { percent: number }) {
  return (
    <span
      aria-hidden
      className="h-1 min-w-8 flex-1 overflow-hidden rounded-full bg-muted-foreground/20"
    >
      <span
        className="block h-full rounded-full bg-foreground/70"
        style={{ width: `${percent}%` }}
      />
    </span>
  );
}

type RowProps = {
  display: Display;
  canvas?: boolean;
  onHover?: (selection: Selection) => void;
} & ComponentProps<"button">;
function interactions(
  display: Display,
  target: Selection,
  selected: boolean,
  onHover: RowProps["onHover"],
) {
  return {
    "aria-pressed": selected,
    onClick: () => display.onSelect(selected ? null : target),
    onPointerEnter: () => onHover?.(target),
    onPointerLeave: () => onHover?.(null),
    onFocus: () => onHover?.(target),
    onBlur: () => onHover?.(null),
  };
}

export function MachineRow({
  machine,
  display,
  canvas,
  onHover,
  ...props
}: RowProps & { machine: Machine }) {
  const m = useMessages();
  const { selection } = display;
  const { label, environmentId, snapshot } = machine;
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(rowStyle, canvas ? "h-full" : "min-h-12")}
      {...interactions(
        display,
        { _tag: "machine", environmentId },
        selection?._tag === "machine" && selection.environmentId === environmentId,
        onHover,
      )}
      {...props}
    >
      <MonitorIcon aria-hidden className="size-4 shrink-0 text-foreground/85" />
      <span
        className={cn(
          "min-w-0 flex-1",
          !canvas && "flex flex-wrap items-center justify-between gap-1",
        )}
      >
        <span dir="auto" className={cn("block font-medium", canvas ? "truncate" : "wrap-anywhere")}>
          {label}
        </span>
        <span className="block text-xs text-foreground/85">
          {typeof snapshot === "string"
            ? m(copy.page.notUpdatedYet)
            : m(
                hasNoPools(machine)
                  ? copy.withoutPools.notInPools
                  : copy.machineDetails.threads(machine.threads),
              )}
        </span>
      </span>
      {!canvas && <ChevronRightIcon aria-hidden className="size-4 text-foreground/85" />}
    </button>
  );
}

export function PoolRow({ pool, display, canvas, onHover, ...props }: RowProps & { pool: Pool }) {
  const m = useMessages();
  const { selection, machines, model, poolLabel } = display;
  const Provider = pool.provider === "codex" ? OpenAI : ClaudeAI;
  const labels = machines
    .filter((machine) => machine.defaults.some((d) => d.poolId === pool.id))
    .map((machine) => machine.label);
  const rival = model.pools.some((p) => p.provider === pool.provider && p.id !== pool.id);
  return (
    <button
      type="button"
      aria-label={poolLabel(pool)}
      className={cn(rowStyle, canvas ? "h-10" : "min-h-12")}
      {...interactions(
        display,
        { _tag: "pool", poolId: pool.id },
        selection?._tag === "pool" && selection.poolId === pool.id,
        onHover,
      )}
      {...props}
    >
      <Provider aria-hidden className="size-4 shrink-0" />
      <span
        dir="auto"
        className={cn("min-w-0 font-medium", canvas ? "truncate" : "wrap-anywhere py-1")}
      >
        {poolLabel(pool)}
      </span>
      <span
        dir="auto"
        className={cn(
          "ms-auto max-w-1/2 text-xs text-foreground/85",
          canvas ? "truncate" : "shrink-0 wrap-anywhere text-end py-1",
        )}
      >
        {!rival && labels.length === machines.length
          ? m(copy.page.allMachines)
          : canvas && rival
            ? ""
            : labels.join(", ")}
      </span>
      {!canvas && <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-foreground/85" />}
    </button>
  );
}

export function MemberRow({
  pool,
  row,
  display,
  canvas,
  onHover,
  className,
  ...props
}: RowProps & { pool: Pool; row: Member }) {
  const m = useMessages();
  const { selection, machines, model, accountLabel, poolLabel, when } = display;
  const { accountKey, account, backAt, resetsAt } = row;
  const current = machines.some((machine) =>
    machine.defaults.some((d) => d.poolId === pool.id && d.accountKey === accountKey),
  );
  const percent =
    model.state._tag === "failed" || model.state._tag === "unknown" || row.leftPercent === null
      ? null
      : Math.round(row.leftPercent);
  const selected =
    selection?._tag === "account" &&
    selection.poolId === pool.id &&
    selection.accountKey === accountKey;
  const problem = row.block === "signedOut" || row.block === "otherLogin";
  return (
    <button
      type="button"
      data-member={accountKey}
      aria-current={current || undefined}
      aria-label={m(copy.page.accountInPool(accountLabel(account), poolLabel(pool)))}
      className={cn(
        rowStyle,
        "aria-current:bg-foreground/7 aria-current:hover:bg-accent",
        canvas ? "h-12 touch-none cursor-grab" : "min-h-14 py-1.5 sm:min-h-12",
        className,
      )}
      {...interactions(
        display,
        { _tag: "account", poolId: pool.id, accountKey },
        selected,
        onHover,
      )}
      {...props}
    >
      <AccountSwatch {...account.settings} />
      <span className="min-w-0 flex-1">
        <span
          dir="auto"
          className={cn("block", canvas ? "truncate" : "wrap-anywhere", current && "font-medium")}
        >
          {accountLabel(account)}
        </span>
        {current && !problem && !row.signInUnknown && (
          <span className="block text-xs text-foreground/85">{m(copy.menu.nextTurn)}</span>
        )}
        {row.signInUnknown && (
          <span className="block text-xs text-foreground/85">{m(copy.page.notUpdatedYet)}</span>
        )}
        {problem && (
          <span className="block text-xs text-warning-foreground">
            {m(
              row.block === "otherLogin"
                ? msg("Different account")
                : copy.accountDetails.notSignedIn,
            )}
          </span>
        )}
      </span>
      <span
        className={cn(
          "flex flex-col items-end gap-0.5 text-xs tabular-nums",
          canvas ? "w-44" : "w-1/2 sm:w-3/5 sm:flex-row sm:items-center sm:gap-4",
        )}
      >
        <span className="flex w-full items-center gap-2">
          {percent !== null && <Meter percent={percent} />}
          <span
            className={
              model.state._tag === "failed" || model.state._tag === "unknown"
                ? "sr-only"
                : "ms-auto shrink-0"
            }
          >
            {percent === null ? m(msg("Unknown")) : m(copy.accountDetails.left(percent))}
          </span>
        </span>
        {percent !== null && (backAt || resetsAt) ? (
          <span className="shrink-0 text-end text-foreground/85">
            {m(
              backAt
                ? copy.accountDetails.back(when(backAt))
                : copy.accountDetails.weekResets(when(resetsAt!)),
            )}
          </span>
        ) : null}
      </span>
      {!canvas && <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-foreground/85" />}
    </button>
  );
}

export function PoolsList({ display }: { display: Display }) {
  const m = useMessages();
  return (
    <div
      className="scrollbar-gutter-both min-w-0 flex-1 overflow-y-auto pb-safe overscroll-contain"
      data-settings-page-scroll
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-5 px-2 pt-2 pb-4 sm:px-5">
        {display.model.pools.map((pool) => (
          <section role="group" aria-label={display.poolLabel(pool)} key={pool.id}>
            <PoolRow pool={pool} display={display} />
            {pool.rows.length === 0 && (
              <p className="px-3 py-2 text-sm text-foreground/85">
                {m(copy.poolDetails.noAccounts)}
              </p>
            )}
            {pool.rows.map((row, index) => (
              <div key={row.accountKey}>
                {row.backup && !pool.rows[index - 1]?.backup && (
                  <h4 className="px-3 pt-2 text-xs font-medium text-foreground/85">
                    {m(copy.poolDetails.backup)}
                  </h4>
                )}
                <MemberRow display={display} row={row} pool={pool} />
              </div>
            ))}
          </section>
        ))}
        <section>
          <h4 className="px-3 text-xs font-medium text-foreground/85">
            {m(copy.poolDetails.machines)}
          </h4>
          {display.machines.map((machine) => (
            <MachineRow key={machine.environmentId} machine={machine} display={display} />
          ))}
        </section>
      </div>
    </div>
  );
}
