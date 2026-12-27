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
import {
  fitFleetLayout,
  fleetCanvasHeight,
  zoomFleetView,
  type FleetViewTransform,
} from "@t3tools/client-runtime/environments-map";
import { poolMachineText } from "@t3tools/client-runtime/state/accountPoolText";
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
import { ClaudeAI, OpenAI } from "~/components/Icons";
import { Button } from "~/components/ui/button";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { canvasCurve } from "../../accountsCanvas.logic";
import { EmptyPool, MachineRow, MemberRow, PoolRow } from "./PoolRows";
import {
  hasUnknownSignIns,
  providerName,
  reorder,
  type Display,
  type Machine,
  type Member,
  type Pool,
  type Selection,
} from "./presentation";

const machineWidth = 232;
const poolX = 320;
const width = 700;
const poolAnchor = (poolId: AccountPoolKey, accountKey: AccountKey | null) =>
  JSON.stringify([poolId, accountKey]);
const portAnchor = (environmentId: EnvironmentId, provider: AccountProvider) =>
  JSON.stringify(["port", environmentId, provider]);
type LineState = "use" | "stuck" | "unknown";
const LINES: Record<LineState, { dash?: string; className?: string }> = {
  use: {},
  stuck: { dash: "5 5", className: "text-warning" },
  unknown: { dash: "1 5", className: "text-muted-foreground" },
};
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
  anchors,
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
  anchors: Readonly<Record<string, number>>;
  lit: boolean;
  dim: boolean;
  origin: { x: number; y: number } | null;
  scale: number;
}) {
  const m = useMessages();
  const { environmentId, label } = machine;
  const choice = machine.defaults.find((d) => d.provider === provider);
  const row = display.model.pools
    .find((p) => p.id === choice?.poolId)
    ?.rows.find((r) => r.accountKey === choice?.accountKey);
  const known = poolMachineText(machine) === null && !hasUnknownSignIns(machine);
  const state: LineState = !known ? "unknown" : row ? "use" : "stuck";
  const data: Source = { environmentId, provider, label };
  const id = portAnchor(environmentId, provider);
  const { setNodeRef, listeners, transform } = useDraggable({
    id,
    data,
    disabled: !port || display.disabled || !machine.manageable,
  });
  const start = anchors[id];
  const end = choice && anchors[poolAnchor(choice.poolId, row?.accountKey ?? null)];
  const dragging = transform && origin;
  const path =
    start === undefined
      ? null
      : transform && origin
        ? canvasCurve(
            0,
            0,
            origin.x - machineWidth + transform.x / scale,
            origin.y - start + transform.y / scale,
          )
        : end === undefined
          ? null
          : canvasCurve(0, 0, poolX - machineWidth, end - start);
  const Provider = provider === "codex" ? OpenAI : ClaudeAI;
  return (
    <div
      data-anchor={id}
      className="relative flex min-h-7 items-center gap-2.5 border-t px-3 py-1 pe-5 text-xs"
    >
      <Provider aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block">{providerName(provider)}</span>
        {!choice && known && (
          <span className="block font-medium">{m(copy.machineDetails.noPool)}</span>
        )}
        {choice && state === "stuck" && (
          <span className="block font-medium text-warning-foreground">
            {m(copy.machineDetails.nothingRuns)}
          </span>
        )}
      </span>
      {path && (
        <svg
          aria-hidden
          width={1}
          height={1}
          className={cn(
            "pointer-events-none absolute top-1/2 left-full overflow-visible",
            LINES[state].className,
          )}
          fill="none"
        >
          <path
            data-machine={environmentId}
            data-provider={provider}
            data-account={row?.accountKey}
            data-state={state}
            d={path}
            stroke={(state === "use" && row?.account.settings.color) || "currentColor"}
            strokeWidth={lit ? 3 : 2}
            strokeDasharray={LINES[state].dash}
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
          className="absolute top-1/2 left-full grid size-6 -translate-x-1/2 -translate-y-1/2 cursor-crosshair touch-none place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => display.onSelect({ _tag: "machine", environmentId })}
        >
          <span className="size-3 rounded-full border-2 border-muted-foreground bg-background hover:border-primary" />
        </button>
      )}
    </div>
  );
}

function Legend() {
  const m = useMessages();
  return (
    <ul className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
      {(
        [
          ["use", copy.page.inUse],
          ["stuck", copy.machineDetails.nothingRuns],
          ["unknown", copy.addAccount.offline],
        ] as const
      ).map(([state, label]) => (
        <li key={state} className="flex items-center gap-1.5">
          <svg aria-hidden viewBox="0 0 18 4" className={cn("h-1 w-4.5", LINES[state].className)}>
            <path
              d="M1 2H17"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray={LINES[state].dash}
            />
          </svg>
          {m(label)}
        </li>
      ))}
    </ul>
  );
}

export function PoolCanvas({ display }: { display: Display }) {
  const m = useMessages();
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [available, setAvailable] = useState(0);
  const [scene, setScene] = useState<HTMLDivElement | null>(null);
  const [placed, setPlaced] = useState<{ height: number; anchors: Record<string, number> }>({
    height: 0,
    anchors: {},
  });
  const [manual, setManual] = useState<FleetViewTransform | null>(null);
  const [hover, setHover] = useState<Selection>(null);
  const [drag, setDrag] = useState<{ source: Source; origin: { x: number; y: number } } | null>(
    null,
  );
  const pan = useRef<{ id: number; x: number; y: number; view: FleetViewTransform } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const { pools } = display.model;
  const rivalled = (provider: AccountProvider) =>
    pools.filter((pool) => pool.provider === provider).length > 1;
  const layout = { width, height: placed.height };
  const size = {
    width: available,
    height: fleetCanvasHeight(layout, available, { min: 180, max: Number.POSITIVE_INFINITY }),
  };
  const fitted = fitFleetLayout(layout, size);
  const view = manual ?? fitted;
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
    // Plain scrolling stays the page's, as on the Environments map.
    if (!canvas || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const box = canvas.getBoundingClientRect();
    zoom(Math.exp(-e.deltaY * 0.01), { x: e.clientX - box.left, y: e.clientY - box.top });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ResizeObserver measures the viewport and wheel needs a non-passive listener.
  useEffect(() => {
    if (!canvas) return;
    const stop = observeResize(canvas, ([entry]) => {
      if (entry) setAvailable(entry.contentRect.width);
    });
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => {
      stop();
      canvas.removeEventListener("wheel", wheel);
    };
  }, [canvas]);
  const place = useEffectEvent(() => {
    if (!scene) return;
    const box = scene.getBoundingClientRect();
    const scale = box.width / width;
    const anchors = Object.fromEntries(
      [...scene.querySelectorAll<HTMLElement>("[data-anchor]")].map((element) => {
        const rect = element.getBoundingClientRect();
        return [element.dataset.anchor!, Math.round((rect.y + rect.height / 2 - box.y) / scale)];
      }),
    );
    const next = { height: scene.offsetHeight, anchors };
    setPlaced((last) => (JSON.stringify(last) === JSON.stringify(next) ? last : next));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lines end at measured rows, which move when text wraps or rows trade places.
  useEffect(() => {
    if (!scene) return;
    const stop = observeResize(scene, () => place());
    const moved = new MutationObserver(() => place());
    moved.observe(scene, { childList: true, characterData: true, subtree: true });
    return () => {
      stop();
      moved.disconnect();
    };
  }, [scene]);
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
        aria-label={m(copy.page.map)}
        onFocusCapture={(event) => {
          if (!event.target.matches(":focus-visible") || !event.target.closest("[data-scene]"))
            return;
          const rect = event.target.getBoundingClientRect();
          const bounds = event.currentTarget.getBoundingClientRect();
          const dx = Math.max(0, bounds.left - rect.left) - Math.max(0, rect.right - bounds.right);
          const dy = Math.max(0, bounds.top - rect.top) - Math.max(0, rect.bottom - bounds.bottom);
          if (dx || dy) setManual({ ...view, x: view.x + dx, y: view.y + dy });
        }}
        className="relative min-h-45 cursor-grab touch-none overflow-clip rounded-t-xl bg-background/50 select-none active:cursor-grabbing"
        style={{
          height: size.height,
          backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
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
        {available > 0 && (
          <div
            ref={setScene}
            data-scene=""
            className="pointer-events-none absolute top-0 left-0 flex origin-top-left items-start justify-between"
            style={{ width, transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}
          >
            <div className="grid gap-3.5" style={{ width: machineWidth }}>
              <p className="text-2xs font-medium text-muted-foreground">
                {m(copy.poolDetails.machines)}
              </p>
              {display.machines.map((machine) => {
                const ports = hasNoPools(machine)
                  ? []
                  : (["claudeAgent", "codex"] as const).filter(rivalled);
                const providers = hasNoPools(machine)
                  ? []
                  : (["claudeAgent", "codex"] as const).filter((provider) =>
                      pools.some((pool) => pool.provider === provider),
                    );
                return (
                  <div
                    key={machine.environmentId}
                    className="pointer-events-auto rounded-lg border bg-card"
                  >
                    <MachineRow canvas machine={machine} display={display} onHover={setHover} />
                    {providers.map((provider) => {
                      const choice = machine.defaults.find((d) => d.provider === provider);
                      const lit =
                        focus?._tag === "machine"
                          ? focus.environmentId === machine.environmentId
                          : !!focus &&
                            focus.poolId === choice?.poolId &&
                            (focus._tag === "pool" || focus.accountKey === choice.accountKey);
                      return (
                        <MachineLink
                          key={provider}
                          machine={machine}
                          provider={provider}
                          display={display}
                          multiple={ports.length > 1}
                          port={ports.includes(provider)}
                          anchors={placed.anchors}
                          lit={lit}
                          dim={!!focus && !lit}
                          origin={drag?.origin ?? null}
                          scale={view.scale}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
            <div className="grid gap-3.5" style={{ width: width - poolX }}>
              <p className="text-2xs font-medium text-muted-foreground">{m(copy.page.pools)}</p>
              {pools.map((pool) => {
                const backups = pool.rows.filter((row) => row.backup);
                const member = (row: Member) => (
                  <div key={row.accountKey} data-anchor={poolAnchor(pool.id, row.accountKey)}>
                    <DraggableRow pool={pool} row={row} display={display} onHover={setHover} />
                  </div>
                );
                return (
                  <section
                    key={pool.id}
                    role="group"
                    aria-label={display.poolLabel(pool)}
                    className="pointer-events-auto rounded-lg border bg-card"
                  >
                    <DropZone target={{ poolId: pool.id, backup: false }}>
                      <div data-anchor={poolAnchor(pool.id, null)}>
                        <PoolRow canvas pool={pool} display={display} onHover={setHover} />
                      </div>
                      {!pool.rows.length && <EmptyPool pool={pool} display={display} />}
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
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-3 border-t px-3 py-1.5">
        <Legend />
        <div className="flex shrink-0 gap-1">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(copy.page.zoomOut)}
            onClick={() => zoom(0.8)}
          >
            <MinusIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(copy.page.zoomIn)}
            onClick={() => zoom(1.25)}
          >
            <PlusIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(copy.page.fit)}
            onClick={() => setManual(null)}
          >
            <MaximizeIcon />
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
