import {
  accountStateText,
  noRunForTwoDaysText,
  poolStateText,
  type AccountPoolStateText,
} from "@t3tools/client-runtime/state/accountPoolText";
import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import {
  DndContext,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { poolForecast } from "@t3tools/client-runtime/state/accountPoolPage";
import { poolCandidates, signInsOutsideScope } from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  GripVerticalIcon,
  MonitorIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountSwatch } from "../../AccountAppearancePicker";
import {
  hasUnknownSignIns,
  machinesUsing,
  machineStatus,
  providerName,
  reorder,
  type Display,
  type Member,
  type Pool,
} from "../page/presentation";
import { KeepAmount, SettingSwitch } from "./Controls";

function Forecast({ display, pool }: { display: Display; pool: Pool }) {
  const m = useMessages();
  const { model, machines, words } = display;
  const { facts } = model;
  if (!facts) return null;
  const end = DateTime.add(facts.now, { days: 2 });
  const pooled = machines.filter((machine) => !hasNoPools(machine));
  const followers = machinesUsing(pooled, pool.id);
  const concerned = followers.length
    ? followers
    : pooled.filter(
        (machine) =>
          hasUnknownSignIns(machine) ||
          facts.signIns.some(
            (s) =>
              s.environmentId === machine.environmentId &&
              (s.status === "signedIn" || s.status === "expiring") &&
              pool.rows.some((row) => row.accountKey === s.accountKey),
          ),
      );
  const notUpdated = concerned.filter(hasUnknownSignIns);
  const known = concerned.filter((machine) => !hasUnknownSignIns(machine));
  const groups = new Map<string, { labels: string[]; state: AccountPoolStateText; runs: Runs }>();
  for (const machine of concerned.length ? known : [null]) {
    // A thread only moves to an account signed in on its own machine.
    const signIns = facts.signIns.filter((s) => s.environmentId === machine?.environmentId);
    const turnedOff = signInsOutsideScope(facts.book, machine?.scope ?? "any", signIns);
    const candidates = poolCandidates({ ...facts, signIns, turnedOff, poolId: pool.id });
    const running = poolStateText(
      pool.settings.switchAutomatically ? candidates : candidates.filter((row) => !row.backup),
      {
        pool: display.poolLabel(pool),
        machine: machine?.label ?? null,
        accountName: (accountKey) =>
          display.accountLabel(pool.rows.find((row) => row.accountKey === accountKey)!.account),
        loading: model.state._tag === "loading",
      },
      words,
    );
    const forecast = poolForecast({ ...model, facts: { ...facts, signIns, turnedOff } }, pool.id);
    const ahead =
      forecast._tag === "ready"
        ? forecast.runs.filter((run) => DateTime.isLessThan(run.from, end))
        : null;
    const waits = running.next.includes("wait") || running.next.includes("useLast");
    const state = waits && ahead?.length === 0 ? noRunForTwoDaysText(words.resolve) : running;
    const runs = state.short === null ? (ahead ?? []) : [];
    const key = JSON.stringify([
      state.long,
      runs.map((run) => [run.accountKey, DateTime.toEpochMillis(run.from)]),
    ]);
    const group = groups.get(key) ?? { labels: [], state, runs };
    if (machine) group.labels.push(machine.label);
    groups.set(key, group);
  }
  return (
    <div className="grid gap-3">
      {[...groups].map(([key, { labels, state, runs }]) => (
        <div key={key}>
          {(groups.size > 1 || notUpdated.length > 0) && (
            <h4 dir="auto" className="mb-1 text-xs font-medium text-foreground/80">
              {labels.join(", ")}
            </h4>
          )}
          <p dir="auto">{state.long}</p>
          {state.next.includes("retry") && (
            <Button size="sm-touch" variant="outline" onClick={() => display.onRetry()}>
              {m(copy.page.retry)}
            </Button>
          )}
          <ForecastBar display={display} pool={pool} runs={runs} end={end} />
        </div>
      ))}
      {notUpdated.map((machine) => (
        <div key={machine.environmentId}>
          <h4 dir="auto" className="mb-1 text-xs font-medium text-foreground/80">
            {machine.label}
          </h4>
          <p dir="auto">
            {
              (
                machineStatus(display, machine) ??
                accountStateText(
                  "signInUnknown",
                  { account: display.poolLabel(pool), machine: machine.label },
                  words,
                )
              ).long
            }
          </p>
        </div>
      ))}
    </div>
  );
}

type Runs = Extract<ReturnType<typeof poolForecast>, { _tag: "ready" }>["runs"];

function ForecastBar({
  display,
  pool,
  runs,
  end,
}: {
  display: Display;
  pool: Pool;
  runs: Runs;
  end: DateTime.Utc;
}) {
  const m = useMessages();
  const { accountLabel } = display;
  const when = display.words.time;
  const pieces = runs.map(({ accountKey, from }, index) => {
    const account = pool.rows.find((r) => r.accountKey === accountKey)!.account;
    const until = runs[index + 1]?.from ?? end;
    return { name: accountLabel(account), from, until, color: account.settings.color };
  });
  const first = pieces[0];
  if (!first) return null;
  const next = pieces[1];
  const labels = pieces.map(({ name, from }) => m(copy.poolDetails.forecastFrom(name, when(from))));
  return (
    <details className="mt-2">
      <summary className="cursor-pointer list-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <span
          className="flex h-3 gap-px overflow-hidden rounded-sm bg-muted"
          role="img"
          aria-label={labels.join(", ")}
        >
          {pieces.map(({ from, until, color }) => (
            <span
              key={DateTime.toEpochMillis(from)}
              style={{
                backgroundColor: color,
                flexGrow: DateTime.toEpochMillis(until) - DateTime.toEpochMillis(from),
              }}
            />
          ))}
        </span>
        <span className="mt-1 flex justify-between text-xs text-foreground/80">
          <span>{m(copy.poolDetails.now)}</span>
          <span>{when(end)}</span>
        </span>
        <span className="mt-2 flex items-center justify-between gap-1">
          <span dir="auto">
            {m(
              next
                ? copy.poolDetails.nextAround(next.name, when(next.from))
                : copy.poolDetails.forTwoDays(first.name),
            )}
          </span>
          <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
        </span>
      </summary>
      {labels.map((label, index) => (
        <p
          dir="auto"
          className="pt-1 text-xs text-foreground/80"
          key={DateTime.toEpochMillis(pieces[index]!.from)}
        >
          {label}
        </p>
      ))}
    </details>
  );
}

function BackupRow({
  display,
  row,
  index,
  length,
  move,
}: {
  display: Display;
  row: Member;
  index: number;
  length: number;
  move: (from: number, to: number) => void;
}) {
  const m = useMessages();
  const { disabled } = display;
  const { setNodeRef, isOver } = useDroppable({ id: row.accountKey });
  const { setNodeRef: setHandleRef, listeners } = useDraggable({ id: row.accountKey, disabled });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex min-h-12 items-center gap-1 rounded-md sm:min-h-10",
        isOver && "bg-accent",
      )}
    >
      {length > 1 && (
        <span
          ref={setHandleRef}
          {...listeners}
          className="flex h-9 cursor-grab touch-none items-center text-foreground/80"
        >
          <GripVerticalIcon aria-hidden className="size-4" />
        </span>
      )}
      <AccountSwatch {...row.account.settings} />
      <span className="ms-1 flex min-w-0 flex-1 flex-col">
        <span dir="auto">{display.accountLabel(row.account)}</span>
        {row.keep._tag === "percent" && (
          <span className="text-xs text-foreground/80">
            {m(copy.poolDetails.keeps(row.keep.left))}
          </span>
        )}
      </span>
      {length > 1 && (
        <>
          <Button
            size="icon"
            variant="ghost"
            aria-label={m(copy.poolDetails.moveUp)}
            disabled={disabled || index === 0}
            onClick={() => move(index, index - 1)}
          >
            <ChevronUpIcon />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={m(copy.poolDetails.moveDown)}
            disabled={disabled || index === length - 1}
            onClick={() => move(index, index + 1)}
          >
            <ChevronDownIcon />
          </Button>
        </>
      )}
    </div>
  );
}

export function PoolSettings({ display, pool }: { display: Display; pool: Pool }) {
  const m = useMessages();
  const { machines, model, disabled, onEdit } = display;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const backups = pool.rows.filter((row) => row.backup);
  const move = (from: number, to: number) => reorder(pool, from, to, onEdit);
  const poolId = pool.id;
  const { owner } = pool.settings;
  const provider = providerName(pool.provider);
  const colleague = pool.rows[0];
  const users = machinesUsing(machines, poolId);
  const heir = model.pools.some(
    (p) => p.provider === pool.provider && p.id !== poolId && p.settings.owner === owner,
  );
  const available = model.accounts.filter(
    (a) => a.provider === pool.provider && !pool.rows.some((row) => row.accountKey === a.key),
  );
  return (
    <>
      <section>
        <Forecast display={display} pool={pool} />
        {pool.rows.length > 1 && pool.settings.switchAutomatically && (
          <p className="mt-2 text-xs text-foreground/80">{m(copy.poolDetails.order)}</p>
        )}
      </section>
      <section className="grid gap-3">
        <SettingSwitch
          label={m(copy.poolDetails.switchAutomatically)}
          description={m(copy.poolDetails.switchMeans)}
          checked={pool.settings.switchAutomatically}
          disabled={disabled}
          onChange={(switchAutomatically) =>
            onEdit({ _tag: "setPoolSwitch", poolId, switchAutomatically })
          }
        />
        <KeepAmount
          keep={pool.settings.keep}
          disabled={disabled}
          onChange={(keep) => onEdit({ _tag: "setPoolKeep", poolId, keep })}
        />
      </section>
      {backups.length > 0 && (
        <section>
          <h4 className="mb-1 text-xs font-medium text-foreground/80">
            {m(backups.length > 1 ? copy.poolDetails.backupInOrder : copy.poolDetails.backup)}
          </h4>
          <DndContext
            sensors={sensors}
            collisionDetection={pointerWithin}
            onDragEnd={({ active, over }) => {
              if (over && !disabled)
                move(
                  backups.findIndex((row) => row.accountKey === active.id),
                  backups.findIndex((row) => row.accountKey === over.id),
                );
            }}
          >
            {backups.map((row, index) => (
              <BackupRow
                key={row.accountKey}
                display={display}
                row={row}
                index={index}
                length={backups.length}
                move={move}
              />
            ))}
          </DndContext>
        </section>
      )}
      <section>
        <h4 className="mb-1 text-xs font-medium text-foreground/80">
          {m(copy.poolDetails.machines)}
        </h4>
        {users.length === 0 && <p>{m(copy.poolDetails.noMachine)}</p>}
        {users.map((machine) => (
          <p key={machine.environmentId} className="flex min-h-9 items-center gap-2">
            <MonitorIcon aria-hidden className="size-4 shrink-0 text-foreground/80" />
            <span dir="auto" className="min-w-0 wrap-break-word">
              {machine.label}
            </span>
          </p>
        ))}
      </section>
      <section className="flex flex-wrap items-center justify-between gap-2">
        <Menu>
          <MenuTrigger render={<Button size="sm-touch" variant="outline" disabled={disabled} />}>
            <PlusIcon />
            {m(copy.poolDetails.addAccount)}
          </MenuTrigger>
          <MenuPopup align="start">
            {available.map((account) => (
              <MenuItem
                key={account.key}
                onClick={() => display.openDialog({ kind: "add", accountKey: account.key, poolId })}
              >
                <AccountSwatch {...account.settings} />
                <span dir="auto">{display.accountLabel(account)}</span>
              </MenuItem>
            ))}
            <MenuItem onClick={() => display.onAddAccount({ poolId })}>
              <PlusIcon />
              {m(copy.poolDetails.addAccount)}
            </MenuItem>
          </MenuPopup>
        </Menu>
        <Button
          size="sm-touch"
          variant="outline"
          disabled={disabled || !heir}
          onClick={() => display.openDialog({ kind: "delete", poolId })}
        >
          <Trash2Icon />
          {m(copy.poolDetails.deletePool)}
        </Button>
        {!heir && (
          <p className="w-full text-xs">
            {m(
              owner === null
                ? copy.poolDetails.replaceFirst.empty(provider)
                : owner === "personal"
                  ? copy.poolDetails.replaceFirst.personal(provider)
                  : colleague
                    ? copy.poolDetails.replaceFirst.company(
                        provider,
                        display.accountLabel(colleague.account),
                      )
                    : copy.poolDetails.replaceFirst.companyUnnamed(provider),
            )}
          </p>
        )}
      </section>
    </>
  );
}
