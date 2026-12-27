import { accountLimitText, poolMachineText } from "@t3tools/client-runtime/state/accountPoolText";
import { msg, useMessages } from "gt-react";
import { ChevronRightIcon, MonitorIcon, PlusIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { ClaudeAI, OpenAI } from "~/components/Icons";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountSwatch } from "../../AccountAppearancePicker";
import { SettingsGroup } from "../../SettingsGroup";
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
  const { label, environmentId } = machine;
  const state = poolMachineText(machine, m);
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(rowStyle, "min-h-12 py-1.5")}
      {...interactions(
        display,
        { _tag: "machine", environmentId },
        selection?._tag === "machine" && selection.environmentId === environmentId,
        onHover,
      )}
      {...props}
    >
      <MonitorIcon aria-hidden className="size-4 shrink-0 text-foreground/85" />
      <span className="min-w-0 flex-1">
        <span dir="auto" className="line-clamp-2 font-medium wrap-break-word">
          {label}
        </span>
        <span className={cn("block text-xs", state ? "font-medium" : "text-foreground/85")}>
          {state ?? m(copy.machineDetails.threads(machine.threads))}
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
      className={cn(rowStyle, "py-1.5", canvas ? "min-h-10" : "min-h-12")}
      {...interactions(
        display,
        { _tag: "pool", poolId: pool.id },
        selection?._tag === "pool" && selection.poolId === pool.id,
        onHover,
      )}
      {...props}
    >
      <Provider aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        <span dir="auto" className="line-clamp-2 font-medium wrap-break-word">
          {poolLabel(pool)}
        </span>
        {!canvas && labels.length > 0 && (
          <span dir="auto" className="block text-xs text-foreground/85 wrap-break-word">
            {!rival && labels.length === machines.length
              ? m(copy.page.allMachines)
              : labels.join(", ")}
          </span>
        )}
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
  const { accountKey, account } = row;
  const current = machines.some(
    (machine) =>
      poolMachineText(machine) === null &&
      machine.defaults.some((d) => d.poolId === pool.id && d.accountKey === accountKey),
  );
  const unread = model.state._tag === "failed" || model.state._tag === "unknown";
  const limit = unread ? null : row.limit;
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
        "min-h-12 py-1.5 aria-current:bg-foreground/7 aria-current:hover:bg-accent",
        canvas && "touch-none cursor-grab",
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
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span dir="auto" className={cn("line-clamp-2 wrap-break-word", current && "font-medium")}>
          {accountLabel(account)}
        </span>
        {problem && (
          <span className="text-xs text-warning-foreground">
            {m(
              row.block === "otherLogin"
                ? msg("Different account")
                : copy.accountDetails.notSignedIn,
            )}
          </span>
        )}
        <span className="flex items-center gap-2 text-xs tabular-nums">
          {limit && (
            <span className="flex w-16 shrink-0">
              <Meter percent={limit.leftPercent} />
            </span>
          )}
          <span className={cn("min-w-0", limit && limit.state !== "open" && "font-medium")}>
            {limit === null && model.state._tag === "loading"
              ? m(copy.page.loadingShort)
              : accountLimitText({ limit, backAt: row.backAt }, when, m)}
            {limit?.state === "open" && limit.resetsAt && (
              <span className="text-foreground/85">
                {" · "}
                {m(copy.accountDetails.resets(when(limit.resetsAt)))}
              </span>
            )}
          </span>
        </span>
        {row.signInUnknown && (
          <span className="text-xs text-foreground/85">{m(copy.page.signInUnknown)}</span>
        )}
        {current && !problem && !row.signInUnknown && (
          <span className="text-xs text-foreground/85">{m(copy.page.startsHere)}</span>
        )}
      </span>
      {!canvas && <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-foreground/85" />}
    </button>
  );
}

export function EmptyPool({ pool, display }: { pool: Pool; display: Display }) {
  const m = useMessages();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
      {m(copy.poolDetails.noAccounts)}
      <Button
        size="sm-touch"
        variant="outline"
        disabled={display.disabled}
        onClick={() => display.onAddAccount({ poolId: pool.id })}
      >
        <PlusIcon />
        {m(copy.poolDetails.addAccount)}
      </Button>
    </div>
  );
}

export function PoolsList({ display }: { display: Display }) {
  const m = useMessages();
  return (
    <div className="grid gap-4">
      <SettingsGroup>
        {display.machines.map((machine) => (
          <MachineRow key={machine.environmentId} machine={machine} display={display} />
        ))}
      </SettingsGroup>
      {display.model.pools.map((pool) => (
        <SettingsGroup role="group" aria-label={display.poolLabel(pool)} key={pool.id}>
          <PoolRow pool={pool} display={display} />
          {pool.rows.length === 0 && <EmptyPool pool={pool} display={display} />}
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
        </SettingsGroup>
      ))}
    </div>
  );
}
