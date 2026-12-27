import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { zoomFleetView, type FleetViewTransform } from "@t3tools/client-runtime/environments-map";
import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import type {
  AccountKey,
  AccountPoolKey,
  AccountProvider,
  EnvironmentId,
} from "@t3tools/contracts";
import { crossesOwner } from "@t3tools/shared/accountPools";
import { useMessages } from "gt-react";
import { MaximizeIcon, MinusIcon, PlusIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { CANVAS, canvasCurve, fitCanvasView } from "../../accountsCanvas.logic";
import { MachineRow, MemberRow, PoolRow } from "./PoolRows";
import {
  reorder,
  type Display,
  type Machine,
  type Member,
  type Pool,
  type Selection,
} from "./presentation";

const head = 40;
const rowHeight = 48;
const backupHeight = 24;
const width = CANVAS.poolX + 344;
const machineHeight = 60;
const heightOf = (pool: Pool) => head + Math.max(1, pool.rows.length) * rowHeight + backupHeight;
type Target = { poolId: AccountPoolKey; backup: boolean; accountKey?: AccountKey };
type Source =
  | { environmentId: EnvironmentId; provider: AccountProvider; label: string }
  | { poolId: AccountPoolKey; accountKey: AccountKey; label: string };
type Hover = (target: Selection) => void;

function drop(display: Display, { active, over }: DragEndEvent) {
  const source = active.data.current as Source | undefined;
  const target = over?.data.current as Target | undefined;
  const { model, onEdit, disabled } = display;
  if (disabled || !source || !target || !model.facts) return;
  const pool = model.pools.find((p) => p.id === target.poolId);
  if (!pool) return;
  const poolId = pool.id;
  if ("environmentId" in source) {
    const { environmentId, provider } = source;
    const machine = display.machines.find((m) => m.environmentId === environmentId);
    if (
      !machine?.manageable ||
      provider !== pool.provider ||
      machine.defaults.some((d) => d.poolId === poolId)
    )
      return;
    onEdit({ _tag: "setMachineDefault", environmentId, provider, poolId });
    return;
  }
  const { accountKey } = source;
  const row = model.pools
    .find((p) => p.id === source.poolId)
    ?.rows.find((r) => r.accountKey === accountKey);
  if (!row || row.account.provider !== pool.provider) return;
  if (source.poolId !== poolId) {
    if (pool.rows.some((r) => r.accountKey === accountKey)) return;
    if (crossesOwner(model.facts.book, accountKey, poolId))
      display.openDialog({ kind: "add", accountKey, poolId, backup: target.backup });
    else
      onEdit({
        _tag: "addMember",
        poolId,
        accountKey,
        backup: target.backup || row.account.kind === "apiCredit",
      });
  } else if (row.backup !== target.backup) {
    if (row.account.kind !== "apiCredit")
      onEdit({ _tag: "setMemberBackup", poolId, accountKey, backup: target.backup });
  } else if (row.backup && target.accountKey) {
    const backups = pool.rows.filter((r) => r.backup);
    reorder(
      pool,
      backups.findIndex((r) => r.accountKey === accountKey),
      backups.findIndex((r) => r.accountKey === target.accountKey),
      onEdit,
    );
  }
}

function DropZone({ target, children }: { target: Target; children: ReactNode }) {
  const { setNodeRef, isOver, active } = useDroppable({ id: JSON.stringify(target), data: target });
  const source = active?.data.current as Source | undefined;
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "rounded-lg",
        isOver &&
          source &&
          "poolId" in source &&
          target.poolId === source.poolId &&
          "ring-2 ring-primary ring-inset",
      )}
    >
      {children}
    </div>
  );
}

function DraggableRow({
  display,
  pool,
  row,
  onHover,
}: {
  display: Display;
  pool: Pool;
  row: Member;
  onHover: Hover;
}) {
  const data: Source = {
    poolId: pool.id,
    accountKey: row.accountKey,
    label: display.accountLabel(row.account),
  };
  const { setNodeRef, listeners, isDragging } = useDraggable({
    id: JSON.stringify([pool.id, row.accountKey]),
    data,
    disabled: display.disabled,
  });
  return (
    <DropZone target={{ poolId: pool.id, backup: row.backup, accountKey: row.accountKey }}>
      <MemberRow
        ref={setNodeRef}
        canvas
        display={display}
        row={row}
        pool={pool}
        onHover={onHover}
        className={isDragging ? "opacity-50" : undefined}
        {...listeners}
      />
    </DropZone>
  );
}

function MachineLink({
  machine,
  provider,
  display,
  multiple,
  port,
  start,
  end,
  row,
  lit,
  dim,
  origin,
  scale,
}: {
  machine: Machine;
  provider: AccountProvider;
  display: Display;
  multiple: boolean;
  port: boolean;
  start: number;
  end: number | null;
  row: Member | undefined;
  lit: boolean;
  dim: boolean;
  origin: { x: number; y: number } | null;
  scale: number;
}) {
  const m = useMessages();
  const { environmentId, label } = machine;
  const data: Source = { environmentId, provider, label };
  const { setNodeRef, listeners, transform } = useDraggable({
    id: JSON.stringify(["port", environmentId, provider]),
    data,
    disabled: !port || display.disabled || !machine.manageable,
  });
  const dragging = transform && origin;
  const path =
    transform && origin
      ? canvasCurve(
          CANVAS.machineWidth,
          start,
          origin.x + transform.x / scale,
          origin.y + transform.y / scale,
        )
      : end !== null && (port || lit)
        ? canvasCurve(CANVAS.machineWidth, start, CANVAS.poolX, end)
        : null;
  return (
    <>
      {path && (
        <svg
          aria-hidden
          width={1}
          height={1}
          className="pointer-events-none absolute overflow-visible"
          fill="none"
        >
          <path
            data-machine={environmentId}
            data-provider={provider}
            data-account={row?.accountKey}
            d={path}
            stroke={row?.account.settings.color ?? "currentColor"}
            strokeWidth={2}
            strokeLinecap="round"
            className={cn(
              !dragging &&
                "transition-[d,stroke,opacity] duration-150 motion-reduce:transition-none",
              dim && !dragging && "opacity-30",
            )}
          />
          {listeners && !dragging && (
            <path
              d={path}
              stroke="transparent"
              strokeWidth={16}
              className="pointer-events-auto cursor-grab touch-none"
              {...listeners}
            />
          )}
        </svg>
      )}
      {port && (
        <button
          type="button"
          ref={setNodeRef}
          {...listeners}
          aria-label={
            multiple
              ? m(
                  provider === "codex"
                    ? copy.projectSettings.codexPool
                    : copy.projectSettings.claudePool,
                )
              : m(copy.machineDetails.choosePool(label))
          }
          aria-description={m(copy.machineDetails.dragToPool)}
          style={{ top: start, left: CANVAS.machineWidth }}
          className="absolute grid size-6 -translate-x-1/2 -translate-y-1/2 cursor-crosshair touch-none place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => display.onSelect({ _tag: "machine", environmentId })}
        >
          <span className="size-3 rounded-full border-2 border-muted-foreground bg-background hover:border-primary" />
        </button>
      )}
    </>
  );
}

function sceneLayout({ model, machines }: Display, viewportHeight: number) {
  const poolHeight =
    model.pools.reduce((sum, p) => sum + heightOf(p) + CANVAS.poolGap, 0) - CANVAS.poolGap;
  const spacing = machineHeight + CANVAS.machineGap;
  const height = Math.max(poolHeight, spacing * machines.length - CANVAS.machineGap);
  let top = (height - poolHeight) / 2;
  const pools = model.pools.map((pool) => {
    const y = top;
    top += heightOf(pool) + CANVAS.poolGap;
    return {
      pool,
      y,
      rival: model.pools.some((p) => p.id !== pool.id && p.provider === pool.provider),
    };
  });
  const span = Math.max(spacing * machines.length, Math.min(height, viewportHeight));
  const ports = [...new Set(pools.filter((p) => p.rival).map((p) => p.pool.provider))];
  const nodes = machines.map((machine, index) => {
    const y = ((index + 0.5) * span) / machines.length - machineHeight / 2;
    return { machine, y, ports: hasNoPools(machine) ? [] : ports };
  });
  return { height, pools, nodes };
}

export function PoolCanvas({ display }: { display: Display }) {
  const m = useMessages();
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [manual, setManual] = useState<FleetViewTransform | null>(null);
  const [hover, setHover] = useState<Selection>(null);
  const [drag, setDrag] = useState<{ source: Source; origin: { x: number; y: number } } | null>(
    null,
  );
  const pan = useRef<{ id: number; x: number; y: number; view: FleetViewTransform } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const { nodes, pools, height } = sceneLayout(display, size.height);
  const fitted = fitCanvasView({ x: 0, y: 0, width, height }, size);
  const view = manual ?? { ...fitted, y: Math.max(CANVAS.poolGap, fitted.y) };
  const zoom = (factor: number, anchor?: { x: number; y: number }) =>
    setManual(
      zoomFleetView(
        view,
        factor,
        anchor ?? { x: size.width / 2, y: size.height / 2 },
        fitted.scale,
      ),
    );
  const wheel = useEffectEvent((e: WheelEvent) => {
    if (!canvas) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const box = canvas.getBoundingClientRect();
      zoom(Math.exp(-e.deltaY * 0.01), { x: e.clientX - box.left, y: e.clientY - box.top });
    } else setManual({ ...view, x: view.x - e.deltaX, y: view.y - e.deltaY });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ResizeObserver measures the viewport and wheel needs a non-passive listener.
  useEffect(() => {
    if (!canvas) return;
    const stop = observeResize(canvas, ([entry]) => {
      if (entry) setSize(entry.contentRect);
    });
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => {
      stop();
      canvas.removeEventListener("wheel", wheel);
    };
  }, [canvas]);
  const focus = hover ?? display.selection;
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      autoScroll={false}
      onDragStart={({ active, activatorEvent }) => {
        if (!canvas || !(activatorEvent instanceof PointerEvent)) return;
        const bounds = canvas.getBoundingClientRect();
        setDrag({
          source: active.data.current as Source,
          origin: {
            x: (activatorEvent.clientX - bounds.x - view.x) / view.scale,
            y: (activatorEvent.clientY - bounds.y - view.y) / view.scale,
          },
        });
      }}
      onDragCancel={() => setDrag(null)}
      onDragEnd={(e) => {
        setDrag(null);
        drop(display, e);
      }}
    >
      <div
        ref={setCanvas}
        role="group"
        aria-label={m(copy.page.canvas)}
        onFocusCapture={(event) => {
          if (!event.target.matches(":focus-visible") || !event.target.closest("[data-scene]"))
            return;
          const rect = event.target.getBoundingClientRect();
          const bounds = event.currentTarget.getBoundingClientRect();
          const dx = Math.max(0, bounds.left - rect.left) - Math.max(0, rect.right - bounds.right);
          const dy = Math.max(0, bounds.top - rect.top) - Math.max(0, rect.bottom - bounds.bottom);
          if (dx || dy) setManual({ ...view, x: view.x + dx, y: view.y + dy });
        }}
        className="relative min-w-0 flex-1 cursor-grab touch-none overflow-clip select-none active:cursor-grabbing"
        style={{
          backgroundImage:
            "radial-gradient(circle, color-mix(in oklab, var(--border) 65%, transparent) 1px, transparent 1.5px)",
          backgroundPosition: `${view.x}px ${view.y}px`,
          backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || e.target !== e.currentTarget) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          pan.current = { id: e.pointerId, x: e.clientX, y: e.clientY, view };
        }}
        onPointerMove={(e) => {
          const start = pan.current;
          if (start?.id !== e.pointerId) return;
          setManual({
            ...start.view,
            x: start.view.x + e.clientX - start.x,
            y: start.view.y + e.clientY - start.y,
          });
        }}
        onLostPointerCapture={() => {
          pan.current = null;
        }}
        onPointerUp={(e) => {
          const start = pan.current;
          if (start && Math.hypot(start.x - e.clientX, start.y - e.clientY) < 4)
            display.onSelect(null);
          pan.current = null;
        }}
        onKeyDown={(e) => {
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === "+" || e.key === "=") zoom(1.25);
          else if (e.key === "-") zoom(0.8);
          else if (e.key === "0") setManual(null);
          else return;
          e.preventDefault();
        }}
      >
        {size.width > 0 && (
          <div
            data-scene=""
            className="absolute top-0 left-0 origin-top-left"
            style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}
          >
            {nodes.map(({ machine, y }) => (
              <div
                key={machine.environmentId}
                className="absolute rounded-lg bg-card ring-1 ring-foreground/15"
                style={{ top: y, width: CANVAS.machineWidth, height: machineHeight }}
              >
                <MachineRow canvas machine={machine} display={display} onHover={setHover} />
              </div>
            ))}
            {nodes.flatMap(({ machine, y, ports }) =>
              [...new Set([...ports, ...machine.defaults.map((d) => d.provider)])].map(
                (provider) => {
                  const choice = machine.defaults.find((d) => d.provider === provider);
                  const frame = pools.find((p) => p.pool.id === choice?.poolId);
                  const index =
                    frame?.pool.rows.findIndex((r) => r.accountKey === choice?.accountKey) ?? -1;
                  const row = frame?.pool.rows[index];
                  const lit =
                    focus?._tag === "machine"
                      ? focus.environmentId === machine.environmentId
                      : !!focus &&
                        focus.poolId === choice?.poolId &&
                        (focus._tag === "pool" || focus.accountKey === choice.accountKey);
                  const port = ports.includes(provider);
                  const start =
                    y +
                    machineHeight / 2 +
                    (ports.length === 2 && port ? (ports.indexOf(provider) === 0 ? -12 : 12) : 0);
                  const end =
                    frame && row
                      ? frame.y + head + (index + 0.5) * rowHeight + (row.backup ? backupHeight : 0)
                      : null;
                  return (
                    <MachineLink
                      key={JSON.stringify([machine.environmentId, provider])}
                      machine={machine}
                      provider={provider}
                      display={display}
                      multiple={ports.length > 1}
                      port={port}
                      start={start}
                      end={end}
                      row={row}
                      lit={lit}
                      dim={!!focus && !lit}
                      origin={drag?.origin ?? null}
                      scale={view.scale}
                    />
                  );
                },
              ),
            )}
            {pools.map(({ pool, y }) => {
              const backups = pool.rows.filter((row) => row.backup);
              const member = (row: Member) => (
                <DraggableRow
                  key={row.accountKey}
                  pool={pool}
                  row={row}
                  display={display}
                  onHover={setHover}
                />
              );
              return (
                <section
                  key={pool.id}
                  role="group"
                  aria-label={display.poolLabel(pool)}
                  className="absolute rounded-xl bg-card ring-1 ring-foreground/15"
                  style={{ left: CANVAS.poolX, top: y, width: width - CANVAS.poolX }}
                >
                  <DropZone target={{ poolId: pool.id, backup: false }}>
                    <PoolRow canvas pool={pool} display={display} onHover={setHover} />
                    {!pool.rows.length && (
                      <p className="h-12 px-3 text-sm text-muted-foreground">
                        {m(copy.poolDetails.noAccounts)}
                      </p>
                    )}
                  </DropZone>
                  {pool.rows.filter((row) => !row.backup).map(member)}
                  {(backups.length > 0 ||
                    (drag && "poolId" in drag.source && drag.source.poolId === pool.id)) && (
                    <DropZone target={{ poolId: pool.id, backup: true }}>
                      <div className="flex h-6 items-center px-3 text-xs font-medium text-muted-foreground">
                        {m(copy.poolDetails.backup)}
                      </div>
                    </DropZone>
                  )}
                  {backups.map(member)}
                </section>
              );
            })}
          </div>
        )}
        <div className="absolute bottom-3 left-3 flex gap-1 rounded-lg border bg-card p-0.5">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={m(copy.page.zoomOut)}
            onClick={() => zoom(0.8)}
          >
            <MinusIcon className="text-foreground" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={m(copy.page.zoomIn)}
            onClick={() => zoom(1.25)}
          >
            <PlusIcon className="text-foreground" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={m(copy.page.fit)}
            onClick={() => setManual(null)}
          >
            <MaximizeIcon className="text-foreground" />
          </Button>
        </div>
      </div>
      <DragOverlay dropAnimation={null} style={{ pointerEvents: "none" }}>
        {drag && "poolId" in drag.source && (
          <span
            dir="auto"
            className="inline-block max-w-48 truncate rounded-lg border bg-popover px-3 py-2 text-sm"
          >
            {drag.source.label}
          </span>
        )}
      </DragOverlay>
    </DndContext>
  );
}
