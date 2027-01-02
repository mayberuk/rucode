import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginBoardCard,
  PluginBoardLane,
  PluginBoardMoveInput,
  PluginBoardState,
  PluginInitiativeBoard,
  PluginInitiativePart,
  PluginInitiativeWave,
  PluginLiveInitiative,
  PluginLiveState,
} from "@t3tools/contracts/pluginCards";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createContext } from "react";
import { vi } from "vite-plus/test";
import { ToastProvider } from "~/components/ui/toast";
import { pluginCardsAtoms } from "~/rpc/pluginCards";
import * as environments from "~/state/environments";
import { BoardPage } from "../src/pluginCards/live/BoardPage";
import { InitiativeDetailsSection } from "../src/pluginCards/live/InitiativeDetailsSection";
import { boardSearchFromUrl } from "../src/pluginCards/live/boardSearch";
import type { BoardEnvironmentLive, InitiativeBoardView } from "../src/pluginCards/live/liveAtoms";
import type { InitiativeNeedsYouItem } from "../src/pluginCards/live/liveStateIndex";

export const environmentId = EnvironmentId.make("env-a");

export const secondEnvironmentId = EnvironmentId.make("env-b");

export const now = "2026-11-21T09:05:00Z";

export const asOf = "2026-11-21T09:04:00Z";

export const BoardEnvironments = createContext<ReadonlyArray<BoardEnvironmentLive>>([]);

export const ConnectedEnvironments = createContext<ReadonlyArray<EnvironmentId>>([]);

export function part(
  id: string,
  overrides: Partial<PluginInitiativePart> = {},
): PluginInitiativePart {
  return {
    id,
    title: id,
    wave: 1,
    status: "planned",
    phases: [],
    gate: null,
    branch: null,
    mergeRequest: null,
    cost: { usd: null, state: "unknown" },
    startedAt: null,
    lastEventAt: null,
    ...overrides,
  };
}

export function wave(
  number: number,
  name: string,
  state: PluginInitiativeWave["state"],
  parts: ReadonlyArray<PluginInitiativePart>,
  overrides: Partial<PluginInitiativeWave> = {},
): PluginInitiativeWave {
  return {
    number,
    name,
    state,
    moreParts: 0,
    partsSettled: 0,
    partsTotal: parts.length,
    parts,
    ...overrides,
  };
}

export function board(
  overrides: Partial<PluginInitiativeBoard> = {},
  status: InitiativeBoardView["status"] = "ready",
): InitiativeBoardView {
  return {
    status,
    board: {
      slug: "alpha",
      title: "Alpha",
      closed: false,
      startedAt: "2026-11-21T09:00:00Z",
      asOf,
      headline: { kind: "waiting", nextPart: null },
      parts: { settled: 1, total: 3 },
      spend: { usd: 8, state: "exact", ceilingUsd: null },
      currentWave: 2,
      waves: [
        wave(1, "Account access", "done", [part("part-a", { status: "merged" })], {
          partsSettled: 1,
        }),
        wave(2, "Payment retries", "active", [part("part-b", { wave: 2, status: "running" })], {
          moreParts: 2,
        }),
        wave(3, "Receipt history", "waiting", [part("part-c", { wave: 3 })]),
      ],
      needsYou: [],
      ...overrides,
    },
    needsYou: [],
  };
}

export function liveInitiative(slug: string, title: string | null): PluginLiveInitiative {
  return {
    slug,
    title,
    closed: false,
    wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 2 },
    settled: { count: 7, total: 8 },
    running: 0,
    openDecisions: 0,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf,
    parts: [
      { id: "part-a", title: "part-a", wave: 1, status: "merged", threadIds: [] },
      { id: "part-b", title: "part-b", wave: 2, status: "planned", threadIds: [] },
    ],
  };
}

export function loadingEnvironment(id: EnvironmentId): BoardEnvironmentLive {
  return { environmentId: id, status: "loading", state: null, memberActivity: new Map() };
}

export function placement(
  slug: string,
  lane: PluginBoardLane,
  index: number,
  overrides: Partial<PluginBoardCard> = {},
): PluginBoardCard {
  return {
    slug,
    lane,
    index,
    movedAt: asOf,
    movedItselfFrom: null,
    returnTo: null,
    closedAt: null,
    outcome: null,
    ...overrides,
  };
}

export function boardState(
  cards: ReadonlyArray<PluginBoardCard>,
  overrides: Partial<PluginBoardState> = {},
): PluginBoardState {
  return { revision: 3, placements: [], cards, quietAfterDays: 7, ...overrides };
}

/** Every open initiative starts in Next, in the order given, unless `board` is overridden. */
export function readyEnvironment(
  id: EnvironmentId,
  initiatives: ReadonlyArray<PluginLiveInitiative>,
  overrides: Partial<PluginLiveState> = {},
): BoardEnvironmentLive {
  return {
    environmentId: id,
    status: "ready",
    state: {
      asOf,
      children: [],
      decisions: [],
      waitingThreadIds: [],
      initiatives,
      board: boardState(
        initiatives
          .filter(({ closed }) => !closed)
          .map(({ slug }, index) => placement(slug, "next", index)),
      ),
      readAt: asOf,
      readFailure: null,
      ...overrides,
    },
    memberActivity: new Map(),
  };
}

export function boardRouter(initialPath: string, withToasts = false) {
  const root = createRootRoute(
    withToasts
      ? {
          component: () => (
            <ToastProvider>
              <Outlet />
            </ToastProvider>
          ),
        }
      : {},
  );
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const boardRoute = createRoute({
    getParentRoute: () => chat,
    path: "/board",
    validateSearch: boardSearchFromUrl,
    component: BoardPage,
  });
  const detailsRoute = createRoute({
    getParentRoute: () => chat,
    path: "/details",
    component: () => (
      <InitiativeDetailsSection
        environmentId={secondEnvironmentId}
        threadId={ThreadId.make("thread-a")}
      />
    ),
  });
  const threadRoute = createRoute({
    getParentRoute: () => chat,
    path: "/$environmentId/$threadId",
    component: () => "Chat test marker",
  });
  return createRouter({
    routeTree: root.addChildren([chat.addChildren([boardRoute, detailsRoute, threadRoute])]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

export function decision(overrides: Partial<InitiativeNeedsYouItem> = {}): InitiativeNeedsYouItem {
  return {
    cardId: "dispatch.decision:alpha#decision-a",
    decisionId: "decision-a",
    kind: "scope",
    question: "Continue checkout?",
    part: "part-a",
    options: [
      { key: "keep", label: "Keep checkout", recommended: true },
      { key: "skip", label: "Skip checkout", recommended: false },
    ],
    defaultKey: null,
    applyAfter: null,
    protection: null,
    needsPerson: true,
    raisedAt: asOf,
    threadId: ThreadId.make("thread-a"),
    answerableInPlace: true,
    ...overrides,
  };
}

export const minutesAgo = (minutes: number) =>
  new Date(Date.parse(now) - minutes * 60_000).toISOString();

export function pinClock() {
  vi.setSystemTime(Date.parse(now));
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

export function connectOnly(...environmentIds: ReadonlyArray<EnvironmentId>) {
  return vi.spyOn(environments, "useConnectedEnvironmentIds").mockReturnValue([...environmentIds]);
}

export function allowBoardActions(): Disposable {
  const move = vi
    .spyOn(pluginCardsAtoms.moveBoardInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  const close = vi
    .spyOn(pluginCardsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  return {
    [Symbol.dispose]: () => {
      move.mockRestore();
      close.mockRestore();
    },
  };
}

export type MoveResult = ReturnType<typeof pluginCardsAtoms.moveBoardInitiative.run>;

interface SentEdit {
  readonly environmentId: EnvironmentId;
  readonly input: PluginBoardMoveInput;
}

export function captureEdits() {
  const sent: SentEdit[] = [];
  const spy = vi
    .spyOn(pluginCardsAtoms.moveBoardInitiative, "run")
    .mockImplementation((_, value) => {
      sent.push({ environmentId: value.environmentId, input: value.input });
      return Effect.succeed({ revision: 3 + sent.length }) as MoveResult;
    });
  return { sent, [Symbol.dispose]: () => spy.mockRestore() };
}

// The add dialog derives its permission from an atom family; a registry left over from an earlier
// test would keep reading that test's permission.
export function freshRegistry() {
  const registry = AtomRegistry.make();
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

export function labelEnvironments() {
  return vi.spyOn(environments, "useEnvironmentIdentities").mockReturnValue([
    { environmentId, label: "devbox", machineLabel: null },
    { environmentId: secondEnvironmentId, label: "MacBook Pro", machineLabel: null },
  ]);
}

export const daysAgo = (days: number) => minutesAgo(days * 24 * 60);
