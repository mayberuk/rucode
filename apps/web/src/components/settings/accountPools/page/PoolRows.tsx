import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { useMessages } from "gt-react";
import { ChevronRightIcon, MonitorIcon, PlusIcon } from "lucide-react";
import { useId, type ComponentProps, type ReactNode } from "react";
import { AccountStateText } from "~/components/AccountStateText";
import { ClaudeAI, OpenAI } from "~/components/Icons";
import { cn } from "~/lib/utils";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountSwatch } from "../../AccountAppearancePicker";
import { SettingsGroup } from "../../SettingsGroup";
import {
  machineProviders,
  machinesUsing,
  machineStatus,
  machineUse,
  memberState,
  type Display,
  type Machine,
  type Member,
  type Pool,
  type Selection,
} from "./presentation";

const rowStyle =
  "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-primary";

export function Meter({
  leftPercent,
  color,
  words,
}: {
  leftPercent: number;
  color?: string;
  words: Display["words"];
}) {
  return (
    <span
      aria-hidden
      className="block h-1 w-full min-w-8 overflow-hidden rounded-full bg-muted-foreground/20"
    >
      <span
        className="block h-full rounded-full bg-foreground/70"
        style={{
          width: `${usageLimitDisplayPercent(leftPercent, words.showUsed ?? false)}%`,
          backgroundColor: color,
        }}
      />
    </span>
  );
}

function IconSlot({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden className="grid w-8 shrink-0 place-items-center">
      {children}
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
  const id = useId();
  const { selection } = display;
  const { label, environmentId } = machine;
  const state = machineStatus(display, machine);
  const uses = canvas
    ? []
    : machineProviders(display, machine).map((provider) => ({
        provider,
        ...machineUse(display, machine, provider),
      }));
  return (
    <button
      type="button"
      aria-label={label}
      aria-describedby={[
        ...(state ? [`${id}-state`] : []),
        ...uses.map(({ provider }) => `${id}-${provider}`),
      ].join(" ")}
      className={cn(rowStyle, "min-h-12 py-1.5")}
      {...interactions(
        display,
        { _tag: "machine", environmentId },
        selection?._tag === "machine" && selection.environmentId === environmentId,
        onHover,
      )}
      {...props}
    >
      <IconSlot>
        <MonitorIcon className="size-4 text-foreground/85" />
      </IconSlot>
      <span className="min-w-0 flex-1">
        <span dir="auto" className="line-clamp-2 font-medium wrap-break-word">
          {label}
        </span>
        {state && (
          <AccountStateText
            id={`${id}-state`}
            text={state}
            className="block text-xs text-muted-foreground"
          />
        )}
        {uses.length > 0 && (
          <span className="flex flex-wrap gap-x-4 text-xs text-muted-foreground">
            {uses.map(({ provider, line, text }) => {
              const Provider = provider === "codex" ? OpenAI : ClaudeAI;
              return (
                <span key={provider} className="flex min-w-0 items-center gap-1.5">
                  <Provider aria-hidden className="size-3 shrink-0" />
                  <AccountStateText
                    id={`${id}-${provider}`}
                    text={text}
                    className={cn(
                      "min-w-0 wrap-break-word",
                      line === "stuck" && "text-warning-foreground",
                    )}
                  />
                </span>
              );
            })}
          </span>
        )}
      </span>
      {!canvas && <ChevronRightIcon aria-hidden className="size-4 text-foreground/85" />}
    </button>
  );
}

export function PoolRow({ pool, display, canvas, onHover, ...props }: RowProps & { pool: Pool }) {
  const m = useMessages();
  const { selection, machines, poolLabel } = display;
  const Provider = pool.provider === "codex" ? OpenAI : ClaudeAI;
  const labels = machinesUsing(machines, pool.id).map((machine) => machine.label);
  const usedBy =
    labels.length > 1 && labels.length === machines.length
      ? m(copy.page.allMachines)
      : canvas || labels.length === 0
        ? null
        : m(copy.page.usedBy(labels.join(", ")));
  return (
    <button
      type="button"
      aria-label={poolLabel(pool)}
      aria-description={usedBy ?? undefined}
      className={cn(rowStyle, "py-1.5", canvas ? "min-h-10" : "min-h-12")}
      {...interactions(
        display,
        { _tag: "pool", poolId: pool.id },
        selection?._tag === "pool" && selection.poolId === pool.id,
        onHover,
      )}
      {...props}
    >
      <IconSlot>
        <Provider className="size-4" />
      </IconSlot>
      <span className="@container min-w-0 flex-1">
        <span
          className={cn(
            "flex",
            canvas ? "items-center gap-2.5" : "flex-col @xl:flex-row @xl:items-center @xl:gap-2.5",
          )}
        >
          <span
            dir="auto"
            className={cn("min-w-0 flex-1 font-medium wrap-break-word", canvas && "line-clamp-2")}
          >
            {poolLabel(pool)}
          </span>
          {usedBy && (
            <span
              dir="auto"
              className={cn(
                "text-xs text-muted-foreground wrap-break-word",
                canvas ? "max-w-1/2 shrink-0 text-end" : "@xl:max-w-1/2 @xl:shrink-0 @xl:text-end",
              )}
            >
              {usedBy}
            </span>
          )}
        </span>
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
  const id = useId();
  const { selection, machines, accountLabel, poolLabel, words } = display;
  const { accountKey, account, limit } = row;
  const current = machines.some((machine) => {
    const use = machineUse(display, machine, pool.provider);
    return use.line === "use" && use.pool?.id === pool.id && use.row?.accountKey === accountKey;
  });
  const selected =
    selection?._tag === "account" &&
    selection.poolId === pool.id &&
    selection.accountKey === accountKey;
  const { problem, usage } = memberState(display, row);
  return (
    <button
      type="button"
      data-member={accountKey}
      aria-current={current || undefined}
      aria-label={m(copy.page.accountInPool(accountLabel(account), poolLabel(pool)))}
      aria-describedby={[
        ...(problem ? [`${id}-problem`] : []),
        ...(usage ? [`${id}-usage`] : []),
        ...(current ? [`${id}-starts`] : []),
      ].join(" ")}
      className={cn(rowStyle, "min-h-12 py-1.5", canvas && "touch-none cursor-grab", className)}
      {...interactions(
        display,
        { _tag: "account", poolId: pool.id, accountKey },
        selected,
        onHover,
      )}
      {...props}
    >
      <AccountSwatch {...account.settings} size="lg" />
      <span className="@container min-w-0 flex-1">
        <span
          className={cn(
            "grid items-center gap-x-3 gap-y-0.5 @xl:grid-cols-[minmax(0,1fr)_8rem_8.5rem_9rem]",
            canvas ? "grid-cols-[minmax(0,1fr)_auto]" : "@sm:grid-cols-[minmax(0,1fr)_auto]",
          )}
        >
          <span
            dir="auto"
            className={cn("min-w-0 wrap-break-word @xl:order-1", canvas && "line-clamp-2")}
          >
            {accountLabel(account)}
          </span>
          <span
            className={cn(
              "whitespace-nowrap tabular-nums @xl:order-3 @xl:text-start",
              canvas ? "text-end" : "@sm:text-end",
            )}
          >
            {usage && <AccountStateText id={`${id}-usage`} text={usage} />}
          </span>
          <span className="flex min-w-0 items-center text-xs @xl:order-2">
            {problem ? (
              <AccountStateText
                id={`${id}-problem`}
                text={problem}
                className={cn(
                  "min-w-0 wrap-break-word",
                  problem.next.length > 0 ? "text-warning-foreground" : "text-muted-foreground",
                )}
              />
            ) : (
              limit && (
                <Meter
                  leftPercent={limit.leftPercent}
                  color={account.settings.color}
                  words={words}
                />
              )
            )}
          </span>
          <span
            aria-hidden
            className={cn(
              "text-xs whitespace-nowrap text-muted-foreground tabular-nums @xl:order-4 @xl:text-end",
              canvas ? "text-end" : "@sm:text-end",
            )}
          >
            {usage?.when}
          </span>
          {current && (
            <span
              id={`${id}-starts`}
              className="col-span-full text-xs text-muted-foreground @xl:order-5"
            >
              {m(copy.page.startsHere)}
            </span>
          )}
        </span>
      </span>
      {!canvas && <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-foreground/85" />}
    </button>
  );
}

export function EmptyPool({ pool, display }: { pool: Pool; display: Display }) {
  const m = useMessages();
  return (
    <>
      <p className="px-3 py-1.5 ps-13.5 text-xs text-muted-foreground">
        {m(copy.poolDetails.noAccounts)}
      </p>
      <button
        type="button"
        className={cn(rowStyle, "min-h-11 disabled:cursor-default disabled:text-muted-foreground")}
        disabled={display.disabled}
        onClick={() => display.onAddAccount({ poolId: pool.id })}
      >
        <IconSlot>
          <PlusIcon className="size-4" />
        </IconSlot>
        {m(copy.poolDetails.addAccount)}
      </button>
    </>
  );
}

function ListHeading({ children }: { children: ReactNode }) {
  return <h3 className="px-3 text-xs font-medium text-muted-foreground">{children}</h3>;
}

export function PoolsList({ display }: { display: Display }) {
  const m = useMessages();
  return (
    <div className="grid gap-6">
      <div className="grid gap-2">
        <ListHeading>{m(copy.poolDetails.machines)}</ListHeading>
        <SettingsGroup>
          {display.machines.map((machine) => (
            <MachineRow key={machine.environmentId} machine={machine} display={display} />
          ))}
        </SettingsGroup>
      </div>
      <div className="grid gap-2">
        <ListHeading>{m(copy.page.pools)}</ListHeading>
        {display.model.pools.map((pool) => (
          <SettingsGroup role="group" aria-label={display.poolLabel(pool)} key={pool.id}>
            <PoolRow pool={pool} display={display} />
            {pool.rows.length === 0 && <EmptyPool pool={pool} display={display} />}
            {pool.rows.map((row, index) => (
              <div key={row.accountKey}>
                {row.backup && !pool.rows[index - 1]?.backup && (
                  <h4 className="px-3 pt-2 text-xs font-medium text-muted-foreground">
                    {m(copy.poolDetails.backup)}
                  </h4>
                )}
                <MemberRow display={display} row={row} pool={pool} />
              </div>
            ))}
          </SettingsGroup>
        ))}
      </div>
    </div>
  );
}
