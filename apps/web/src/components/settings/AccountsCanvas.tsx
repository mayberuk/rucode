import { useAtomRefresh } from "@effect/atom-react";
import type {
  AccountKey,
  AccountSwitchingSettings,
  EnvironmentId,
  UsageAccountReading,
} from "@t3tools/contracts";
import {
  derivedPoolKey,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import {
  expectedPoolMoves,
  newThreadAccount,
  poolSwitchingState,
  type PoolSwitchingState,
} from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  CircleHelpIcon,
  ClockIcon,
  ExpandIcon,
  MaximizeIcon,
  MinusIcon,
  MonitorIcon,
  PlusIcon,
  ShrinkIcon,
  TriangleAlertIcon,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { accountEnvironment } from "../../state/accounts";
import { ClaudeAI, OpenAI } from "../Icons";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AccountSwatch } from "./AccountAppearancePicker";
import type { AddAccountMode } from "./addAccountDialog.logic";
import { accountDisplayLabel, planDisplayName } from "./addAccountDialog.logic";
import {
  CANVAS,
  SavedCanvasPositions,
  accountOffset,
  canvasBounds,
  canvasCurve,
  canvasDropVerdict,
  canvasEdges,
  canvasEscapeStep,
  canvasLayout,
  canvasLineEnds,
  canvasMachineId,
  canvasNeighbourhood,
  canvasPoolId,
  fitCanvasView,
  fiveHourMeter,
  machineSignInStatus,
  nudgeCanvasNode,
  poolFrameHeight,
  signInLineLabel,
  signInLineStyle,
  type CanvasDropVerdict,
  type CanvasFocus,
  type CanvasLineTone,
  type CanvasPoint,
  type CanvasShape,
} from "./accountsCanvas.logic";
import { accountRowStatus, type PoolGroup } from "./accountsSettings.logic";
import { zoomFleetView, type FleetViewTransform } from "@t3tools/client-runtime/environments-map";

export const CANVAS_POSITIONS_STORAGE_KEY = "rucode.accounts.canvas.v1";

export interface CanvasMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly runningThreads: number;
  readonly load:
    | { readonly kind: "ready" }
    | { readonly kind: "loading" }
    | { readonly kind: "disconnected" }
    | { readonly kind: "failed"; readonly reason: string };
}

type Confirm =
  | {
      readonly kind: "refused" | "override";
      readonly account: AccountFleetAccount;
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly kind: "again";
      readonly account: AccountFleetAccount;
      readonly environmentId: EnvironmentId;
      readonly signIn: AccountFleetSignIn;
    };

interface LinkDrag {
  readonly accountKey: AccountKey;
  readonly x: number;
  readonly y: number;
  readonly overId: EnvironmentId | null;
}

type Gesture =
  | {
      readonly kind: "pan";
      readonly pointerId: number;
      readonly startX: number;
      readonly startY: number;
      readonly origin: FleetViewTransform;
      moved: boolean;
    }
  | {
      readonly kind: "card";
      readonly pointerId: number;
      readonly startX: number;
      readonly startY: number;
      readonly id: string;
      readonly origin: CanvasPoint;
      readonly view: FleetViewTransform;
      moved: boolean;
    }
  | {
      readonly kind: "link";
      readonly pointerId: number;
      readonly startX: number;
      readonly startY: number;
      readonly accountKey: AccountKey;
      moved: boolean;
    };

const LINE_TONES: Record<CanvasLineTone, string> = {
  busy: "text-muted-foreground",
  idle: "text-muted-foreground/50",
  warning: "text-warning",
  unchecked: "text-muted-foreground/70",
};

const POOL_STATES = {
  automatic: msg("Automatic"),
  off: msg("Switching off"),
  providerNotSwitchable: msg("Manual"),
  oneAccount: msg("One account"),
} satisfies Record<PoolSwitchingState, string>;

const EMPTY_POSITIONS: SavedCanvasPositions = {};

const fade = (dimmed: boolean) =>
  cn(
    "transition-opacity duration-150 motion-reduce:transition-none",
    dimmed && "opacity-40 forced-colors:opacity-60",
  );
const fadeLine = (dimmed: boolean) =>
  cn(
    "transition-opacity duration-150 motion-reduce:transition-none",
    dimmed && "opacity-25 forced-colors:opacity-40",
  );

export function AccountsCanvas({
  fleet,
  groups,
  machines,
  manageable,
  readings,
  rules,
  now,
  when,
  selection,
  selectionIsLine = false,
  onSelect,
  rulesOpen,
  onOpenRules,
  onCloseRules,
  onOpenDialog,
  expanded,
  onExpandedChange,
  inspector,
}: {
  readonly fleet: AccountFleet;
  readonly groups: ReadonlyArray<PoolGroup>;
  readonly machines: ReadonlyArray<CanvasMachine>;
  readonly manageable: ReadonlySet<EnvironmentId>;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  /** Null until a machine has sent its settings. */
  readonly rules: AccountSwitchingSettings | null;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly selection: CanvasFocus | null;
  /** The selection is a sign-in line shown through its account; the account card is not selected. */
  readonly selectionIsLine?: boolean;
  readonly onSelect: (focus: CanvasFocus | null) => void;
  readonly rulesOpen: boolean;
  readonly onOpenRules: () => void;
  readonly onCloseRules: () => void;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly inspector: ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [saved, setSaved] = useLocalStorage(
    CANVAS_POSITIONS_STORAGE_KEY,
    EMPTY_POSITIONS,
    SavedCanvasPositions,
  );
  // Null follows the fit; a pan, zoom or moved card holds the view until Fit or Reset layout.
  const [manual, setManual] = useState<FleetViewTransform | null>(null);
  const [moving, setMoving] = useState<{ readonly id: string; readonly point: CanvasPoint } | null>(
    null,
  );
  const [panning, setPanning] = useState(false);
  const [link, setLink] = useState<LinkDrag | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [hover, setHover] = useState<CanvasFocus | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const swallowClick = useRef(false);

  const machineIds = new Set(machines.map((machine) => machine.environmentId));
  const shape: CanvasShape = {
    machines: machines.map((machine) => machine.environmentId),
    pools: groups.map((group) => ({
      key: group.key,
      accountKeys: group.accounts.map((account) => account.key),
    })),
    edges: canvasEdges(fleet, machineIds),
  };
  const positions = canvasLayout(shape, saved);
  if (moving !== null) positions.set(moving.id, moving.point);
  const fitted = size === null ? null : fitCanvasView(canvasBounds(shape, positions), size);
  const view = manual ?? fitted;

  const poolOf = (group: PoolGroup) => ({
    key: group.key,
    provider: group.provider,
    scope: group.scope,
    organizationId: null,
    name: null,
    nameUpdatedAt: null,
    accountKeys: group.accounts.map((account) => account.key),
  });
  const automaticPools = new Set(
    rules === null
      ? []
      : groups
          .filter((group) => poolSwitchingState(poolOf(group), fleet, rules) === "automatic")
          .map((group) => group.key),
  );
  const focus = link !== null ? null : (hover ?? selection ?? (rulesOpen ? RULES : null));
  const lit = focus === null ? null : canvasNeighbourhood(focus, shape, automaticPools);
  const readingOf = (accountKey: AccountKey) =>
    readings.find((reading) => reading.accountKey === accountKey) ?? null;
  const accountOf = (accountKey: AccountKey) =>
    fleet.accounts.find((account) => account.key === accountKey);
  const labelOfAccount = (account: AccountFleetAccount) =>
    accountDisplayLabel(account, fleet, resolve);
  const machineLabel = (environmentId: EnvironmentId) =>
    machines.find((machine) => machine.environmentId === environmentId)?.label ?? environmentId;
  const verdictOn = (accountKey: AccountKey, environmentId: EnvironmentId): CanvasDropVerdict => {
    const account = accountOf(accountKey);
    return account === undefined
      ? { kind: "unavailable" }
      : canvasDropVerdict({
          fleet,
          account,
          environmentId,
          manageable: manageable.has(environmentId),
        });
  };
  const isSelected = (target: CanvasFocus) =>
    !selectionIsLine && selection !== null && sameFocus(selection, target);

  const zoom = (factor: number, anchor?: CanvasPoint) => {
    if (view === null || size === null || fitted === null) return;
    setManual(
      zoomFleetView(
        view,
        factor,
        anchor ?? { x: size.width / 2, y: size.height / 2 },
        fitted.scale,
      ),
    );
  };
  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (view === null) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
      zoom(Math.exp(-event.deltaY * 0.01), {
        x: event.clientX - bounds.left,
        y: event.clientY - bounds.top,
      });
      return;
    }
    setManual({ ...view, x: view.x - event.deltaX, y: view.y - event.deltaY });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the canvas with ResizeObserver, and React's wheel listener is passive so it cannot stop the page scrolling
  useEffect(() => {
    if (canvas === null) return;
    const stop = observeResize(canvas, ([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stop();
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [canvas]);

  const fit = () => setManual(null);
  const resetLayout = () => {
    setSaved(EMPTY_POSITIONS);
    setManual(null);
    setHelpOpen(false);
  };
  const place = (id: string, point: CanvasPoint) =>
    setSaved((current) => ({ ...current, [id]: [Math.round(point.x), Math.round(point.y)] }));

  const toScene = (clientX: number, clientY: number): CanvasPoint | null => {
    if (canvas === null || view === null) return null;
    const bounds = canvas.getBoundingClientRect();
    return {
      x: (clientX - bounds.left - view.x) / view.scale,
      y: (clientY - bounds.top - view.y) / view.scale,
    };
  };
  const machineAt = (clientX: number, clientY: number) => {
    const id = document
      .elementFromPoint(clientX, clientY)
      ?.closest<HTMLElement>("[data-canvas-machine]")?.dataset.canvasMachine;
    return machines.find((machine) => machine.environmentId === id)?.environmentId ?? null;
  };

  const drop = (accountKey: AccountKey, environmentId: EnvironmentId) => {
    const account = accountOf(accountKey);
    if (account === undefined) return;
    const verdict = verdictOn(accountKey, environmentId);
    if (verdict.kind === "signIn") {
      onOpenDialog({ kind: "signInElsewhere", accountKey, environmentId });
    } else if (verdict.kind === "signInAgain") {
      setConfirm({ kind: "again", account, environmentId, signIn: verdict.signIn });
    } else if (verdict.kind === "outsideBoundary") {
      setConfirm({ kind: "refused", account, environmentId });
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || view === null || gesture.current !== null) return;
    const target = event.target as Element;
    // Portaled popups bubble React events through here although they sit outside the canvas.
    if (!event.currentTarget.contains(target) || target.closest("[data-canvas-ignore]")) return;
    const handle = target.closest<HTMLElement>("[data-canvas-handle]")?.dataset.canvasHandle;
    const card = target.closest<HTMLElement>("[data-canvas-card]")?.dataset.canvasCard;
    const start = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY };
    if (handle !== undefined) {
      const accountKey = accountOf(handle as AccountKey)?.key;
      if (accountKey === undefined) return;
      gesture.current = { kind: "link", ...start, accountKey, moved: false };
    } else if (card !== undefined) {
      const origin = positions.get(card);
      if (origin === undefined) return;
      gesture.current = { kind: "card", ...start, id: card, origin, view, moved: false };
    } else {
      gesture.current = { kind: "pan", ...start, origin: view, moved: false };
    }
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (current === null || current.pointerId !== event.pointerId) return;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (!current.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      // Captured only once it is a drag: a capture from the press retargets a card's click to the canvas.
      event.currentTarget.setPointerCapture(event.pointerId);
      current.moved = true;
    }
    if (current.kind === "pan") {
      setPanning(true);
      setManual({ ...current.origin, x: current.origin.x + dx, y: current.origin.y + dy });
    } else if (current.kind === "card") {
      // Holds the view, so moving a card never refits the scene under the pointer.
      setManual(current.view);
      setMoving({
        id: current.id,
        point: {
          x: current.origin.x + dx / current.view.scale,
          y: current.origin.y + dy / current.view.scale,
        },
      });
    } else {
      const point = toScene(event.clientX, event.clientY);
      if (point === null) return;
      setConfirm(null);
      setLink({
        accountKey: current.accountKey,
        ...point,
        overId: machineAt(event.clientX, event.clientY),
      });
    }
  };
  const endGesture = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const current = gesture.current;
    if (current === null || current.pointerId !== event.pointerId) return;
    gesture.current = null;
    setPanning(false);
    if (!current.moved) {
      if (!cancelled && current.kind === "pan") onSelect(null);
      return;
    }
    swallowClick.current = true;
    // The click that ends a drag fires in the same task as the release; a cancelled drag has none,
    // and the flag would otherwise eat the next real click.
    setTimeout(() => {
      swallowClick.current = false;
    }, 0);
    if (current.kind === "card") {
      const point = moving?.id === current.id ? moving.point : null;
      setMoving(null);
      if (!cancelled && point !== null) place(current.id, point);
    } else if (current.kind === "link") {
      setLink(null);
      const over = cancelled ? null : machineAt(event.clientX, event.clientY);
      if (over !== null) drop(current.accountKey, over);
    }
  };
  const cancelLink = () => {
    gesture.current = null;
    setLink(null);
  };

  const onCanvasKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    if (event.key === "+" || event.key === "=") zoom(1.25);
    else if (event.key === "-") zoom(0.8);
    else if (event.key === "0") fit();
    else return;
    event.preventDefault();
  };
  const onCardKeyDown = (event: KeyboardEvent<HTMLElement>, id: string) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const origin = positions.get(id);
    const next = origin === undefined ? null : nudgeCanvasNode(origin, event.key, event.shiftKey);
    if (next === null || view === null) return;
    event.preventDefault();
    event.stopPropagation();
    setManual(view);
    place(id, next);
  };

  const onEscape = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.key !== "Escape" || canvas === null || !(event.target instanceof Node)) return;
    // Focus can sit on the body or on a header control after Expand. Popups portal outside the
    // Settings dialog and close themselves first.
    const scope = canvas.closest('[role="dialog"]') ?? canvas;
    if (event.target !== document.body && !scope.contains(event.target)) return;
    const step = canvasEscapeStep({
      menu: helpOpen,
      confirm: confirm !== null,
      linking: link !== null,
      selection: selection !== null || rulesOpen,
      expanded,
    });
    if (step === null) return;
    event.preventDefault();
    // The modal closes on a document Escape listener.
    event.stopPropagation();
    if (step === "menu") setHelpOpen(false);
    else if (step === "confirm") setConfirm(null);
    else if (step === "linking") cancelLink();
    else if (step === "selection") {
      // A rules field saves on blur, and closing the panel would unmount it without one.
      if (event.target instanceof HTMLElement && event.target.matches("input")) {
        event.target.blur();
      }
      onSelect(null);
      onCloseRules();
    } else onExpandedChange(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape must be caught before the modal's own document listener, which runs wherever focus is
  useEffect(() => {
    document.addEventListener("keydown", onEscape, true);
    return () => document.removeEventListener("keydown", onEscape, true);
  }, []);

  const linkAccount = link === null ? undefined : accountOf(link.accountKey);
  const linkLabel = linkAccount === undefined ? "" : labelOfAccount(linkAccount);
  const handlePoint = (accountKey: AccountKey): CanvasPoint | null => {
    for (const group of groups) {
      const index = group.accounts.findIndex((account) => account.key === accountKey);
      const frame = positions.get(canvasPoolId(group.key));
      if (index < 0 || frame === undefined) continue;
      const offset = accountOffset(index);
      return { x: frame.x + offset.x, y: frame.y + offset.y + CANVAS.accountHeight / 2 };
    }
    return null;
  };
  const ghostFrom = link === null ? null : handlePoint(link.accountKey);
  const ends = canvasLineEnds(shape, positions);
  const busy = (accountKey: AccountKey) => (readingOf(accountKey)?.activeSessions ?? 0) > 0;
  const lineDimmed = (edgeId: string, accountKey: AccountKey) =>
    link !== null ? accountKey !== link.accountKey : lit !== null && !lit.edges.has(edgeId);

  const confirmAnchor = () =>
    confirm === null
      ? null
      : (canvas?.querySelector<HTMLElement>(
          `[data-canvas-machine="${CSS.escape(confirm.environmentId)}"]`,
        ) ?? null);

  const dragHint = (): string => {
    if (link === null) return "";
    if (link.overId === null)
      return gt`Drop on a machine to sign in to ${{ account: linkLabel }} there`;
    const machine = machineLabel(link.overId);
    const verdict = verdictOn(link.accountKey, link.overId);
    if (verdict.kind === "signIn")
      return gt`Sign in to ${{ account: linkLabel }} on ${{ machine }}`;
    if (verdict.kind === "signInAgain") {
      return gt`Sign in to ${{ account: linkLabel }} again on ${{ machine }}`;
    }
    if (verdict.kind === "outsideBoundary" && linkAccount !== undefined) {
      return refusalText(linkAccount, machine);
    }
    return gt`Can't sign in here`;
  };
  const refusalText = (account: AccountFleetAccount, machine: string) =>
    poolScopeOf(derivedPoolKey(account)) === "personal"
      ? gt`${{ machine }} is a work machine. Personal accounts aren't offered there.`
      : gt`${{ machine }} is a personal machine. Work accounts aren't offered there.`;
  const verdictText = (verdict: CanvasDropVerdict) => {
    switch (verdict.kind) {
      case "signIn":
        return gt`Drop to sign in`;
      case "signInAgain":
        return gt`Drop to sign in again`;
      case "outsideBoundary":
        return linkAccount !== undefined && poolScopeOf(derivedPoolKey(linkAccount)) === "personal"
          ? gt`Work accounts only`
          : gt`Personal accounts only`;
      case "unavailable":
        return gt`Can't sign in here`;
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1">
      <div
        ref={setCanvas}
        role="group"
        aria-label={gt`Canvas of machines and accounts`}
        aria-description={gt`Lines are sign-ins. Each pool lists its accounts. Arrow keys move the focused card, Shift moves it further. Plus and minus zoom, zero fits. Escape clears the selection.`}
        data-dragging={panning || moving !== null || undefined}
        className="relative min-w-0 flex-1 cursor-grab touch-none overflow-clip bg-background/50 select-none data-dragging:cursor-grabbing"
        style={
          view === null
            ? undefined
            : {
                backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
                backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
                backgroundPosition: `${view.x}px ${view.y}px`,
              }
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => endGesture(event, false)}
        onPointerCancel={(event) => endGesture(event, true)}
        onLostPointerCapture={(event) => endGesture(event, true)}
        onClickCapture={(event) => {
          if (!swallowClick.current) return;
          swallowClick.current = false;
          event.stopPropagation();
          event.preventDefault();
        }}
        onKeyDown={onCanvasKeyDown}
      >
        {view === null ? null : (
          <div
            data-canvas-scene
            className="absolute top-0 left-0 origin-top-left"
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          >
            <svg
              aria-hidden
              width={1}
              height={1}
              className="absolute top-0 left-0 overflow-visible"
              fill="none"
              strokeLinecap="round"
            >
              {shape.edges.map((edge) => {
                const line = ends.get(edge.id);
                if (line === undefined) return null;
                const style = signInLineStyle(edge.signIn.status, busy(edge.accountKey));
                return (
                  <path
                    key={edge.id}
                    data-canvas-line={edge.id}
                    data-status={edge.signIn.status}
                    d={canvasCurve(line.x1, line.y1, line.x2, line.y2)}
                    stroke="currentColor"
                    strokeWidth={style.width}
                    strokeDasharray={style.dash ?? undefined}
                    className={cn(
                      LINE_TONES[style.tone],
                      fadeLine(lineDimmed(edge.id, edge.accountKey)),
                    )}
                  />
                );
              })}
              {groups.flatMap((group) => {
                const frame = positions.get(canvasPoolId(group.key));
                if (frame === undefined || rules === null) return [];
                return expectedPoolMoves(poolOf(group), fleet, readings, rules, now).flatMap(
                  (move) => {
                    const path = flowPath(group, frame, move.fromAccountKey, move.toAccountKey);
                    return path === null
                      ? []
                      : [
                          <path
                            key={`${group.key}:${move.fromAccountKey}`}
                            d={path.d}
                            stroke="currentColor"
                            fill="currentColor"
                            strokeWidth={1.25}
                            className={cn(
                              "text-muted-foreground",
                              fadeLine(
                                link !== null || (lit !== null && !lit.pools.has(group.key)),
                              ),
                            )}
                          />,
                        ];
                  },
                );
              })}
              {link !== null && ghostFrom !== null ? (
                <path
                  d={canvasCurve(ghostFrom.x, ghostFrom.y, link.x, link.y)}
                  stroke="currentColor"
                  strokeWidth={1.75}
                  strokeDasharray="5 4"
                  className={
                    link.overId !== null && !droppable(verdictOn(link.accountKey, link.overId))
                      ? "text-muted-foreground/50"
                      : "text-primary"
                  }
                />
              ) : null}
            </svg>

            {groups.map((group) => {
              const frame = positions.get(canvasPoolId(group.key));
              if (frame === undefined) return null;
              const pool = poolOf(group);
              const state = rules === null ? null : poolSwitchingState(pool, fleet, rules);
              const newThreads =
                rules === null ? null : newThreadAccount(pool, fleet, readings, rules, null, now);
              const poolFocus: CanvasFocus = { kind: "pool", poolKey: group.key };
              const frameId = canvasPoolId(group.key);
              const ProviderIcon = group.provider === "codex" ? OpenAI : ClaudeAI;
              return (
                <div
                  key={group.key}
                  role="group"
                  aria-label={group.name}
                  data-canvas-pool={group.key}
                  className={cn(
                    "absolute rounded-xl border border-border/70 bg-foreground/3",
                    moving?.id === frameId && "z-10",
                    fade(link === null && lit !== null && !lit.pools.has(group.key)),
                  )}
                  style={{
                    left: frame.x,
                    top: frame.y,
                    width: CANVAS.frameWidth,
                    height: poolFrameHeight(group.accounts.length),
                  }}
                >
                  <button
                    type="button"
                    data-canvas-card={frameId}
                    aria-pressed={isSelected(poolFocus)}
                    className="relative flex h-8 w-full cursor-pointer touch-none items-center gap-1.5 rounded-t-xl px-2.5 text-left text-2xs font-medium text-foreground/80 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    onClick={() => onSelect(isSelected(poolFocus) ? null : poolFocus)}
                    onKeyDown={(event) => onCardKeyDown(event, frameId)}
                    onPointerEnter={() => setHover(poolFocus)}
                    onPointerLeave={() => setHover(null)}
                  >
                    <ProviderIcon aria-hidden className="size-3 shrink-0" />
                    <span className="truncate">{group.name}</span>
                    {state === null ? null : (
                      <span className="ms-auto shrink-0 font-normal text-muted-foreground">
                        {resolve(
                          group.accounts.length < 2 ? POOL_STATES.oneAccount : POOL_STATES[state],
                        )}
                      </span>
                    )}
                  </button>
                  {isSelected(poolFocus) ? (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-0 rounded-xl ring-2 ring-primary ring-inset"
                    />
                  ) : null}
                  {group.accounts.map((account, index) => (
                    <AccountCard
                      key={account.key}
                      account={account}
                      fleet={fleet}
                      frameId={frameId}
                      offset={accountOffset(index)}
                      reading={readingOf(account.key)}
                      now={now}
                      when={when}
                      newThreads={newThreads === account.key}
                      selected={isSelected({ kind: "account", accountKey: account.key })}
                      dimmed={
                        link !== null
                          ? link.accountKey !== account.key
                          : lit !== null &&
                            lit.pools.has(group.key) &&
                            !lit.accounts.has(account.key)
                      }
                      linking={link !== null}
                      onSelect={(target) => onSelect(isSelected(target) ? null : target)}
                      onHover={setHover}
                      onKeyDown={(event) => onCardKeyDown(event, frameId)}
                      onLink={() =>
                        onOpenDialog({ kind: "signInElsewhere", accountKey: account.key })
                      }
                    />
                  ))}
                  {rules === null
                    ? null
                    : expectedPoolMoves(pool, fleet, readings, rules, now).map((move) => {
                        const path = flowPath(
                          group,
                          { x: 0, y: 0 },
                          move.fromAccountKey,
                          move.toAccountKey,
                        );
                        const from = accountOf(move.fromAccountKey);
                        const to = accountOf(move.toAccountKey);
                        if (path === null || from === undefined || to === undefined) return null;
                        const percent = move.moveAtLeftPercent;
                        const text =
                          move.at === null
                            ? gt`At ${{ percent }}% left`
                            : gt`At ${{ percent }}% left · about ${{ time: when(move.at) }}`;
                        return (
                          <button
                            key={move.fromAccountKey}
                            type="button"
                            data-canvas-ignore=""
                            aria-label={gt`${{ from: labelOfAccount(from) }} moves to ${{ to: labelOfAccount(to) }}: ${{ when: text }}. Open switching rules`}
                            className="absolute flex h-4.5 -translate-y-1/2 cursor-pointer items-center rounded-full border border-foreground/20 bg-background px-1.5 text-2xs leading-none whitespace-nowrap text-muted-foreground outline-none hover:border-foreground/45 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                            style={{ left: path.pill.x, top: path.pill.y }}
                            onClick={onOpenRules}
                          >
                            {text}
                          </button>
                        );
                      })}
                </div>
              );
            })}

            {machines.map((machine) => {
              const point = positions.get(canvasMachineId(machine.environmentId));
              if (point === undefined) return null;
              const machineFocus: CanvasFocus = {
                kind: "machine",
                environmentId: machine.environmentId,
              };
              const id = canvasMachineId(machine.environmentId);
              const verdict =
                link === null ? null : verdictOn(link.accountKey, machine.environmentId);
              const worst =
                machine.load.kind === "ready"
                  ? machineSignInStatus(fleet, machine.environmentId)
                  : null;
              const attention = worst !== null && worst !== "signedIn" && worst !== "unknown";
              const problems = fleet.accounts.flatMap((account) =>
                account.signIns
                  .filter((signIn) => signIn.environmentId === machine.environmentId)
                  .flatMap((signIn) => {
                    const status = signInLineLabel(signIn, now, resolve);
                    return status === null
                      ? []
                      : [gt`${{ account: labelOfAccount(account) }}: ${{ status }}`];
                  }),
              );
              return (
                <div key={machine.environmentId}>
                  <button
                    type="button"
                    data-canvas-card={id}
                    data-canvas-machine={machine.environmentId}
                    aria-pressed={isSelected(machineFocus)}
                    aria-description={problems.length === 0 ? undefined : problems.join(", ")}
                    className={cn(
                      "absolute flex cursor-pointer touch-none items-center gap-2 rounded-lg border border-foreground/20 bg-card px-2.5 text-left text-card-foreground shadow-sm/5 outline-none hover:border-foreground/45 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-inset",
                      moving?.id === id && "z-10",
                      link?.overId === machine.environmentId &&
                        verdict !== null &&
                        droppable(verdict) &&
                        "ring-2 ring-primary ring-inset",
                      fade(
                        verdict !== null
                          ? !droppable(verdict)
                          : lit !== null && !lit.machines.has(machine.environmentId),
                      ),
                    )}
                    style={{
                      left: point.x,
                      top: point.y,
                      width: CANVAS.machineWidth,
                      height: CANVAS.machineHeight,
                    }}
                    onClick={() => onSelect(isSelected(machineFocus) ? null : machineFocus)}
                    onKeyDown={(event) => onCardKeyDown(event, id)}
                    onPointerEnter={() => setHover(machineFocus)}
                    onPointerLeave={() => setHover(null)}
                  >
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80 forced-colors:border">
                      <MonitorIcon aria-hidden className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1">
                        <span className="truncate text-xs leading-4 font-semibold">
                          {machine.label}
                        </span>
                        {attention ? (
                          worst === "expiring" ? (
                            <ClockIcon aria-hidden className="size-3 shrink-0 text-warning" />
                          ) : (
                            <TriangleAlertIcon
                              aria-hidden
                              className="size-3 shrink-0 text-warning"
                            />
                          )
                        ) : null}
                      </span>
                      <MachineSubline machine={machine} verdict={verdict && verdictText(verdict)} />
                    </span>
                  </button>
                  {machine.load.kind === "failed" ? (
                    <RetrySnapshot
                      environmentId={machine.environmentId}
                      label={machine.label}
                      reason={machine.load.reason}
                      point={{ x: point.x, y: point.y + CANVAS.machineHeight + 6 }}
                    />
                  ) : null}
                </div>
              );
            })}

            {shape.edges.map((edge) => {
              const line = ends.get(edge.id);
              const label = signInLineLabel(edge.signIn, now, resolve);
              if (line === undefined || label === null) return null;
              const warning = signInLineStyle(edge.signIn.status, false).tone === "warning";
              return (
                <span
                  key={edge.id}
                  aria-hidden
                  data-canvas-line-label={edge.id}
                  className={cn(
                    "pointer-events-none absolute flex h-4.5 -translate-x-1/2 -translate-y-1/2 items-center rounded-full border bg-background px-1.5 text-2xs leading-none whitespace-nowrap",
                    warning
                      ? "border-warning/60 text-warning-foreground"
                      : "border-foreground/20 text-muted-foreground",
                    fade(lineDimmed(edge.id, edge.accountKey)),
                  )}
                  style={{ left: (line.x1 + line.x2) / 2, top: (line.y1 + line.y2) / 2 }}
                >
                  {label}
                </span>
              );
            })}

            {link !== null ? (
              <p
                role="status"
                style={{ left: link.x + 14, top: link.y + 14 }}
                className="pointer-events-none absolute z-20 rounded-md border border-border bg-popover px-2 py-1 text-2xs whitespace-nowrap text-popover-foreground shadow-sm/5"
              >
                {dragHint()}
              </p>
            ) : null}
          </div>
        )}

        <div
          role="toolbar"
          aria-label={gt`Canvas controls`}
          data-canvas-ignore=""
          className="absolute bottom-3 left-3 z-30 flex items-center gap-1 rounded-lg border border-border/60 bg-popover/90 p-0.5 shadow-xs/5"
        >
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom out`}
            onClick={() => zoom(0.8)}
          >
            <MinusIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom in`}
            onClick={() => zoom(1.25)}
          >
            <PlusIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Fit to view`}
            disabled={manual === null}
            onClick={fit}
          >
            <MaximizeIcon />
          </Button>
          <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
          {/* One button for both states, so focus stays on it and Escape still reaches the page. */}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={expanded ? gt`Exit full window` : gt`Expand canvas`}
            onClick={() => onExpandedChange(!expanded)}
          >
            {expanded ? <ShrinkIcon /> : <ExpandIcon />}
          </Button>
          <Popover open={helpOpen} onOpenChange={setHelpOpen}>
            <PopoverTrigger
              render={
                <Button size="icon-xs" variant="ghost" aria-label={gt`How to use the canvas`}>
                  <CircleHelpIcon />
                </Button>
              }
            />
            <PopoverPopup side="top" align="start" width="sm" padding="compact">
              <ul className="list-disc space-y-1 ps-4 text-xs text-muted-foreground">
                <li>{gt`Lines are sign-ins. A line with a label needs a look.`}</li>
                <li>{gt`Tagged accounts take new threads. Arrows show the next expected move.`}</li>
                <li>{gt`Drag an account's plus onto a machine to sign in there.`}</li>
                <li>{gt`Drag a card, or focus it and use the arrow keys, to move it.`}</li>
                <li>{gt`Drag empty space or scroll to pan. Plus and minus zoom, zero fits.`}</li>
              </ul>
              <div className="mt-2 flex justify-end">
                <Button size="xs" variant="outline" onClick={resetLayout}>
                  <T>Reset layout</T>
                </Button>
              </div>
            </PopoverPopup>
          </Popover>
        </div>
      </div>
      {inspector}
      <Popover
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        {confirm === null ? null : (
          <PopoverPopup
            anchor={confirmAnchor}
            side="bottom"
            align="start"
            width="sm"
            padding="compact"
          >
            <LinkConfirm
              confirm={confirm}
              account={labelOfAccount(confirm.account)}
              machine={machineLabel(confirm.environmentId)}
              status={
                confirm.kind === "again" ? signInLineLabel(confirm.signIn, now, resolve) : null
              }
              refusal={refusalText(confirm.account, machineLabel(confirm.environmentId))}
              onClose={() => setConfirm(null)}
              onOverride={() => setConfirm({ ...confirm, kind: "override" })}
              onSignIn={() => {
                setConfirm(null);
                if (confirm.kind === "again") {
                  onOpenDialog({
                    kind: "signInAgain",
                    environmentId: confirm.environmentId,
                    instanceId: confirm.signIn.instanceId,
                    accountKey: confirm.account.key,
                  });
                } else {
                  onOpenDialog({
                    kind: "signInElsewhere",
                    accountKey: confirm.account.key,
                    environmentId: confirm.environmentId,
                    boundaryOverride: true,
                  });
                }
              }}
            />
          </PopoverPopup>
        )}
      </Popover>
    </div>
  );
}

const RULES: CanvasFocus = { kind: "rules" };

function sameFocus(left: CanvasFocus, right: CanvasFocus): boolean {
  switch (left.kind) {
    case "machine":
      return right.kind === "machine" && right.environmentId === left.environmentId;
    case "pool":
      return right.kind === "pool" && right.poolKey === left.poolKey;
    case "account":
      return right.kind === "account" && right.accountKey === left.accountKey;
    case "rules":
      return right.kind === "rules";
  }
}

const droppable = (verdict: CanvasDropVerdict) =>
  verdict.kind !== "unavailable" && verdict.kind !== "outsideBoundary";

/**
 * The expected move inside a frame: an arrow down the column under the account icons, painted
 * behind the cards so it shows in the gaps, with its pill in the gap it leaves by.
 */
function flowPath(
  group: PoolGroup,
  frame: CanvasPoint,
  fromKey: AccountKey,
  toKey: AccountKey,
): { readonly d: string; readonly pill: CanvasPoint } | null {
  const from = group.accounts.findIndex((account) => account.key === fromKey);
  const to = group.accounts.findIndex((account) => account.key === toKey);
  if (from < 0 || to < 0 || from === to) return null;
  const down = to > from ? 1 : -1;
  const x = frame.x + CANVAS.framePad + 20;
  const fromTop = frame.y + accountOffset(from).y;
  const toTop = frame.y + accountOffset(to).y;
  const y1 = down > 0 ? fromTop + CANVAS.accountHeight + 3 : fromTop - 3;
  const y2 = down > 0 ? toTop - 3 : toTop + CANVAS.accountHeight + 3;
  const gapTop = down > 0 ? fromTop + CANVAS.accountHeight : fromTop - CANVAS.accountGap;
  return {
    d: `M${x} ${y1}V${y2 - down * 4}M${x - 3.5} ${y2 - down * 5}L${x} ${y2}L${x + 3.5} ${y2 - down * 5}Z`,
    pill: { x: x + 9, y: gapTop + CANVAS.accountGap / 2 },
  };
}

function MachineSubline({
  machine,
  verdict,
}: {
  readonly machine: CanvasMachine;
  readonly verdict: string | null;
}) {
  const gt = useGT();
  const count = machine.runningThreads;
  const { load } = machine;
  if (verdict !== null) {
    return (
      <span className="block truncate text-2xs leading-4 text-muted-foreground">{verdict}</span>
    );
  }
  return (
    <span
      className={cn(
        "block truncate text-2xs leading-4",
        load.kind === "failed" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {load.kind === "failed"
        ? gt`Couldn't load accounts`
        : load.kind === "loading"
          ? gt`Loading accounts…`
          : load.kind === "disconnected"
            ? gt`Not connected`
            : gt`${plural(
                { count },
                {
                  "=0": "No agents",
                  one: part`${{ count }} agent`,
                  other: part`${{ count }} agents`,
                },
              )}`}
    </span>
  );
}

function RetrySnapshot({
  environmentId,
  label,
  reason,
  point,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: string;
  readonly point: CanvasPoint;
}) {
  const gt = useGT();
  const refresh = useAtomRefresh(accountEnvironment.snapshot(environmentId));
  return (
    <span data-canvas-ignore="" className="absolute" style={{ left: point.x, top: point.y }}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Load accounts on ${{ machine: label }} again`}
              aria-description={reason}
              onClick={refresh}
            />
          }
        >
          <T>Retry</T>
        </TooltipTrigger>
        <TooltipPopup side="bottom">{reason}</TooltipPopup>
      </Tooltip>
    </span>
  );
}

function AccountCard({
  account,
  fleet,
  frameId,
  offset,
  reading,
  now,
  when,
  newThreads,
  selected,
  dimmed,
  linking,
  onSelect,
  onHover,
  onKeyDown,
  onLink,
}: {
  readonly account: AccountFleetAccount;
  readonly fleet: AccountFleet;
  readonly frameId: string;
  readonly offset: CanvasPoint;
  readonly reading: UsageAccountReading | null;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly newThreads: boolean;
  readonly selected: boolean;
  readonly dimmed: boolean;
  readonly linking: boolean;
  readonly onSelect: (focus: CanvasFocus) => void;
  readonly onHover: (focus: CanvasFocus | null) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  readonly onLink: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const label = accountDisplayLabel(account, fleet, resolve);
  const meter = fiveHourMeter(reading, now);
  const status = accountRowStatus(account, now, resolve);
  const focus: CanvasFocus = { kind: "account", accountKey: account.key };
  const detail =
    meter === null
      ? null
      : meter.resetsAt === null
        ? gt`5-hour: ${{ percent: meter.leftPercent }}% left`
        : gt`5-hour: ${{ percent: meter.leftPercent }}% left · resets ${{ time: when(meter.resetsAt) }}`;
  const card = (
    <button
      type="button"
      data-canvas-card={frameId}
      data-canvas-account={account.key}
      aria-pressed={selected}
      aria-description={[detail, status?.attention ? status.text : null]
        .filter((part) => part !== null)
        .join(". ")}
      className="absolute inset-0 flex cursor-pointer touch-none items-center gap-2 rounded-lg border border-foreground/20 bg-card px-2.5 text-left text-card-foreground shadow-sm/5 outline-none hover:border-foreground/45 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-inset"
      onClick={() => onSelect(focus)}
      onKeyDown={onKeyDown}
      onPointerEnter={() => onHover(focus)}
      onPointerLeave={() => onHover(null)}
    >
      <AccountSwatch icon={account.icon} color={account.color} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-4 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-xs leading-4 font-semibold">{label}</span>
          {status?.attention ? (
            <TriangleAlertIcon aria-hidden className="size-3 shrink-0 text-warning" />
          ) : null}
          {newThreads ? (
            <span className="shrink-0 text-2xs leading-4 text-muted-foreground">
              <T>New threads</T>
            </span>
          ) : null}
        </span>
        {meter === null ? (
          <span className="block h-4 truncate text-2xs leading-4 text-muted-foreground">
            {planDisplayName(account.provider, account.plan)}
          </span>
        ) : (
          <span className="flex h-4 items-center gap-1.5">
            <span className="relative h-[3px] min-w-0 flex-1 rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
              {meter.leftPercent > 0 ? (
                <span
                  className={cn(
                    "absolute inset-y-0 left-0 rounded-full",
                    meter.tone === "error"
                      ? "bg-error"
                      : meter.tone === "warning"
                        ? "bg-warning"
                        : "bg-foreground/80",
                  )}
                  style={{ width: `max(${meter.leftPercent}%, 6px)` }}
                />
              ) : null}
            </span>
            <span
              className={cn(
                "w-7 text-end text-2xs leading-4 font-medium tabular-nums",
                meter.tone === "error"
                  ? "text-error-foreground"
                  : meter.tone === "warning"
                    ? "text-warning-foreground"
                    : "text-foreground/80",
              )}
            >
              {meter.leftPercent}%
            </span>
          </span>
        )}
      </span>
    </button>
  );
  return (
    <div
      className={cn("group absolute", fade(dimmed))}
      style={{
        left: offset.x,
        top: offset.y,
        width: CANVAS.accountWidth,
        height: CANVAS.accountHeight,
      }}
    >
      {detail === null ? (
        card
      ) : (
        <Tooltip>
          <TooltipTrigger render={card} />
          <TooltipPopup side="right">{detail}</TooltipPopup>
        </Tooltip>
      )}
      <button
        type="button"
        data-canvas-handle={account.key}
        aria-label={gt`Sign in to ${{ account: label }} on another machine`}
        className={cn(
          "absolute flex size-4.5 cursor-crosshair touch-none items-center justify-center rounded-full bg-primary text-primary-foreground outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-inset forced-colors:border",
          selected || linking ? "opacity-100" : "opacity-0",
        )}
        style={{ left: -9, top: CANVAS.accountHeight / 2 - 9 }}
        onClick={onLink}
      >
        <PlusIcon aria-hidden className="size-3" strokeWidth={2.5} />
      </button>
    </div>
  );
}

function LinkConfirm({
  confirm,
  account,
  machine,
  status,
  refusal,
  onClose,
  onOverride,
  onSignIn,
}: {
  readonly confirm: Confirm;
  readonly account: string;
  readonly machine: string;
  readonly status: string | null;
  readonly refusal: string;
  readonly onClose: () => void;
  readonly onOverride: () => void;
  readonly onSignIn: () => void;
}) {
  const gt = useGT();
  const personal = poolScopeOf(derivedPoolKey(confirm.account)) === "personal";
  const title =
    confirm.kind === "refused"
      ? gt`${{ account }} can't sign in on ${{ machine }}`
      : confirm.kind === "override"
        ? gt`Sign in to ${{ account }} on ${{ machine }} anyway?`
        : gt`Sign in to ${{ account }} again on ${{ machine }}?`;
  const body =
    confirm.kind === "refused"
      ? refusal
      : confirm.kind === "override"
        ? personal
          ? gt`Its login would sit on a work machine, where work tools can read it. Work threads still never use ${{ account }}.`
          : gt`Its login would sit on a personal machine. Personal threads still never use ${{ account }}.`
        : status;
  return (
    <div role="group" aria-label={title} className="grid gap-1 text-xs">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {body === null ? null : <p className="text-pretty text-muted-foreground">{body}</p>}
      <div className="mt-2 flex justify-end gap-2">
        {confirm.kind === "refused" ? (
          <>
            <Button size="xs" variant="ghost" onClick={onOverride}>
              <T>Sign in anyway…</T>
            </Button>
            <Button size="xs" variant="outline" onClick={onClose}>
              <T>Close</T>
            </Button>
          </>
        ) : (
          <>
            <Button size="xs" variant="ghost" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              variant={confirm.kind === "override" ? "warning-outline" : "outline"}
              onClick={onSignIn}
            >
              {confirm.kind === "override" ? <T>Sign in anyway</T> : <T>Sign in again</T>}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
