import { poolMachineText } from "@t3tools/client-runtime/state/accountPoolText";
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
import { signInsOutsideScope } from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CheckIcon,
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
  providerName,
  reorder,
  type Display,
  type Member,
  type Pool,
} from "../page/presentation";
import { KeepAmount, SettingSwitch } from "./Controls";

function Forecast({ display, pool }: { display: Display; pool: Pool }) {
  const m = useMessages();
  const { model, machines } = display;
  const { facts } = model;
  if (!facts) return null;
  const end = DateTime.add(facts.now, { days: 2 });
  const pooled = machines.filter((machine) => !hasNoPools(machine));
  const followers = pooled.filter((machine) => machine.defaults.some((d) => d.poolId === pool.id));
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
  const groups = new Map<string, { labels: string[]; runs: Runs }>();
  for (const machine of concerned.length ? known : [null]) {
    // A thread only moves to an account signed in on its own machine.
    const signIns = facts.signIns.filter((s) => s.environmentId === machine?.environmentId);
    const turnedOff = signInsOutsideScope(facts.book, machine?.scope ?? "any", signIns);
    const forecast = poolForecast({ ...model, facts: { ...facts, signIns, turnedOff } }, pool.id);
    if (forecast._tag !== "ready") return null;
    const runs = forecast.runs.filter((run) => DateTime.isLessThan(run.from, end));
    const key = JSON.stringify(
      runs.map((run) => [run.accountKey, DateTime.toEpochMillis(run.from)]),
    );
    const group = groups.get(key) ?? { labels: [], runs };
    if (machine) group.labels.push(machine.label);
    groups.set(key, group);
  }
  return (
    <div className="grid gap-3">
      {[...groups].map(([key, { labels, runs }]) => (
        <div key={key}>
          {(groups.size > 1 || notUpdated.length > 0) && (
            <h4 dir="auto" className="mb-1 text-xs font-medium text-foreground/80">
              {labels.join(", ")}
            </h4>
          )}
          <ForecastBar
            display={display}
            pool={pool}
            runs={runs}
            now={DateTime.toEpochMillis(facts.now)}
            end={end}
          />
        </div>
      ))}
      {notUpdated.map((machine) => (
        <div key={machine.environmentId}>
          <h4 dir="auto" className="mb-1 text-xs font-medium text-foreground/80">
            {machine.label}
          </h4>
          <p>{poolMachineText(machine, m) ?? m(copy.page.signInUnknown)}</p>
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
  now,
  end,
}: {
  display: Display;
  pool: Pool;
  runs: Runs;
  now: number;
  end: DateTime.Utc;
}) {
  const m = useMessages();
  const { accountLabel, when } = display;
  const pieces = runs.map(({ accountKey, from }, index) => {
    const account = pool.rows.find((r) => r.accountKey === accountKey)!.account;
    const until = runs[index + 1]?.from ?? end;
    return { name: accountLabel(account), from, until, color: account.settings.color };
  });
  const first = pieces[0];
  if (!first)
    return (
      <p className="font-medium">
        {m(pool.rows.length ? copy.poolDetails.nothingForTwoDays : copy.poolDetails.noAccounts)}
      </p>
    );
  const waiting = DateTime.toEpochMillis(first.from) > now;
  const next = waiting ? first : pieces[1];
  const labels = pieces.map(({ name, from }) => m(copy.poolDetails.forecastFrom(name, when(from))));
  return (
    <details>
      <summary className="cursor-pointer list-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <span
          className="flex h-3 gap-px overflow-hidden rounded-sm bg-muted"
          role="img"
          aria-label={labels.join(", ")}
        >
          {waiting && <span style={{ flexGrow: DateTime.toEpochMillis(first.from) - now }} />}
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
  const rival = model.pools.some((p) => p.provider === pool.provider && p.id !== poolId);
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
      <section>
        <SettingSwitch
          label={m(copy.poolDetails.switchAutomatically)}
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
      {rival && (
        <section>
          <h4 className="mb-1 text-xs font-medium text-foreground/80">
            {m(copy.poolDetails.machines)}
          </h4>
          {machines
            .filter((machine) => !hasNoPools(machine))
            .map((machine) => {
              const chosen = machine.defaults.some((d) => d.poolId === poolId);
              return (
                <button
                  key={machine.environmentId}
                  type="button"
                  disabled={disabled || chosen || !machine.manageable}
                  aria-pressed={chosen}
                  className="flex min-h-11 w-full items-center gap-2 rounded-md text-start outline-none enabled:cursor-pointer enabled:hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-9"
                  onClick={() =>
                    onEdit({
                      _tag: "setMachineDefault",
                      poolId,
                      environmentId: machine.environmentId,
                      provider: pool.provider,
                    })
                  }
                >
                  <MonitorIcon aria-hidden className="size-4 shrink-0 text-foreground/80" />
                  <span dir="auto">{machine.label}</span>
                  {chosen && <CheckIcon aria-hidden className="ms-auto size-4 shrink-0" />}
                </button>
              );
            })}
        </section>
      )}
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
              copy.poolDetails.replaceFirst[
                owner === null ? "empty" : owner === "personal" ? "personal" : "company"
              ](providerName(pool.provider)),
            )}
          </p>
        )}
      </section>
    </>
  );
}
