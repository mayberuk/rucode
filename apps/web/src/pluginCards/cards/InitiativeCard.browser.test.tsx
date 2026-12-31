import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatchInitiativeCard,
  PluginInitiativeBoard,
  PluginInitiativePart,
  PluginInitiativeWave,
} from "@t3tools/contracts/pluginCards";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider } from "~/components/ui/toast";
import * as pluginCardsRpc from "~/rpc/pluginCards";
import * as entities from "~/state/entities";
import * as session from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { makeThreadFixture } from "~/test-fixtures";
import { act, render } from "../../../test/render";
import * as liveAtoms from "../live/liveAtoms";
import type { InitiativeBoardView } from "../live/liveAtoms";
import { pluginCardRenderer } from "../registry";

import "~/index.css";

vi.mock(import("../live/liveAtoms"), { spy: true });
vi.mock(import("~/rpc/pluginCards"), { spy: true });
vi.mock(import("~/state/entities"), { spy: true });
vi.mock(import("~/state/session"), { spy: true });

const environmentId = EnvironmentId.make("env-initiative");
const threadId = ThreadId.make("thread-initiative");
const threadRef = { environmentId, threadId };
const asOf = "2026-12-20T22:00:00Z";
const slug = "reliability-december";
const title = "Reliability in December";
const approveMessage = "Stage 2 in the initiative Reliability in December is approved. Go ahead.";
const changeMessage =
  "I want changes to Stage 2 in the initiative Reliability in December before it runs.";
const card: DispatchInitiativeCard = {
  id: `dispatch.initiative:${slug}`,
  threadId,
  kind: "dispatch.initiative",
  updatedAt: asOf,
  placement: { type: "time", at: asOf },
  data: { slug, title, reviewStage: 2 },
  actions: [
    { id: "request-changes", type: "message", label: "Request changes", message: changeMessage },
    { id: "approve", type: "message", label: "Approve Stage 2", message: approveMessage },
  ],
};

function branch(
  id: string,
  title: string,
  overrides: Partial<PluginInitiativePart> = {},
): PluginInitiativePart {
  return {
    id,
    title,
    wave: 2,
    status: "specced",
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

const checkout = branch("checkout", "Make checkout retries safe", {
  repo: "checkout-service",
  plan: { tasks: 3, steps: 2, risky: 1 },
  mergeRequest: { ref: "!16", url: null, number: 16 },
  status: "running",
  phases: [
    { id: "1", name: "Prepare", state: "done", step: 1, attempt: null },
    { id: "2", name: "Recover checkout", state: "running", step: 2, attempt: null },
  ],
});
const notifications = branch("notifications", "Repair notification delivery", {
  status: "gate-fail",
  phases: [{ id: "1", name: "Repair delivery", state: "done", attempt: 2 }],
  gate: {
    state: "failed",
    at: null,
    checks: [{ id: "unit-tests", state: "fail", summary: "Unit tests failed" }],
  },
});
const backlog = { outcome: null, dependsOn: [], interfaces: [] };

function wave(
  number: number,
  parts: readonly PluginInitiativePart[],
  stage?: PluginInitiativeWave["stage"],
): PluginInitiativeWave {
  return {
    number,
    name: `Branch group ${number}`,
    state: number === 1 ? "done" : "active",
    partsTotal: parts.length,
    partsSettled: number === 1 ? parts.length : 0,
    moreParts: 0,
    parts,
    ...(stage && { stage }),
  };
}

function boardView(waves: readonly PluginInitiativeWave[]): InitiativeBoardView {
  const board: PluginInitiativeBoard = {
    slug,
    title,
    closed: false,
    startedAt: null,
    asOf,
    headline: { kind: "waiting", nextPart: null },
    parts: { settled: 1, total: waves.flatMap(({ parts }) => parts).length },
    spend: { usd: null, state: "unknown", ceilingUsd: null },
    currentWave: 2,
    waves,
    needsYou: [],
  };
  return { status: "ready", board, needsYou: [] };
}

const merged = branch("migration", "Land the migration", { wave: 1, status: "merged" });
const current = {
  state: "running",
  needsPerson: false,
  approval: null,
  plans: { written: 2, total: 2 },
} as const;
const runningView = boardView([
  wave(1, [merged], { ...current, state: "merged" }),
  wave(2, [checkout, notifications], current),
  wave(3, [branch("receipts", "Draft receipt history", { wave: 3, status: "planned", backlog })], {
    ...current,
    state: "drafting",
  }),
]);
const reviewView = boardView([
  wave(1, [merged], { ...current, state: "merged" }),
  wave(
    2,
    [
      { ...checkout, status: "specced" },
      { ...notifications, status: "planned", backlog, gate: null },
    ],
    { ...current, state: "review", needsPerson: true },
  ),
]);

function watchBoard(view: InitiativeBoardView) {
  return vi
    .spyOn(liveAtoms, "useInitiativeBoard")
    .mockImplementation((actualEnvironment, actualSlug) => {
      expect([actualEnvironment, actualSlug]).toEqual([environmentId, slug]);
      return view;
    });
}

function mockBranchPlanPermission(allowed: boolean) {
  return vi
    .spyOn(pluginCardsRpc.readPluginBranchPlan, "permissionAtom")
    .mockReturnValue(Atom.make(allowed));
}

function cardInThread() {
  const Renderer = pluginCardRenderer(card.kind);
  if (Renderer === null) throw new Error("The thread cannot render an initiative card");
  return (
    <ToastProvider>
      <Renderer card={card} environmentId={environmentId} threadRef={threadRef} />
    </ToastProvider>
  );
}

const shell = makeThreadFixture({ environmentId, id: threadId, runtimeMode: "approval-required" });

function allowSend() {
  const stack = new DisposableStack();
  stack.use(
    vi.spyOn(entities, "useThreadShell").mockImplementation((ref) => {
      expect(ref).toEqual(threadRef);
      return shell;
    }),
  );
  stack.use(vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true));
  return stack;
}

function expectedSend(text: string) {
  return {
    environmentId,
    input: {
      threadId,
      message: { messageId: expect.any(String), role: "user", text, attachments: [] },
      runtimeMode: shell.runtimeMode,
      interactionMode: "default",
      dispatchMode: "queue",
    },
  };
}

it.each([
  ["Approve Stage 2", approveMessage, "Request changes"],
  ["Request changes", changeMessage, "Approve Stage 2"],
] as const)(
  "shows the reviewed branches and queues %s once while other actions remain available",
  async (label, message, other) => {
    using _board = watchBoard(reviewView);
    using _send = allowSend();
    using _permission = mockBranchPlanPermission(true);
    await using screen = await render(cardInThread());
    const queued = Promise.withResolvers<{ sequence: number }>();
    using startTurn = vi
      .spyOn(threadEnvironment.startTurn, "run")
      .mockImplementation((_registry, request) => {
        expect(request).toEqual(expectedSend(message));
        return Effect.promise(() => queued.promise);
      });

    const rows = screen.getByRole("list", { name: "Branches in Stage 2 of the initiative" });
    expect(
      rows
        .getByRole("listitem")
        .elements()
        .map((row) => row.getAttribute("data-initiative-branch")),
    ).toEqual(["checkout", "notifications"]);
    await expect
      .element(
        rows
          .getByRole("button", { name: `Open plan for ${checkout.title}` })
          .getByText("Plan written", { exact: true }),
      )
      .toBeVisible();
    await expect
      .element(
        rows
          .getByRole("button", { name: `Open plan for ${notifications.title}` })
          .getByText("Plan drafting", { exact: true }),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Land the migration")).not.toBeInTheDocument();
    const action = screen.getByRole("button", { name: label });
    const button = action.element() as HTMLButtonElement;
    await act(() => {
      button.click();
      button.click();
    });
    await expect.element(action).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: other })).toBeEnabled();
    await expect.element(screen.getByRole("link", { name: "Open board" })).toBeVisible();
    expect(startTurn).toHaveBeenCalledExactlyOnceWith(expect.anything(), expectedSend(message));
    await act(() => queued.resolve({ sequence: 1 }));
    await expect.element(action).toBeEnabled();
    expect(startTurn).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["Approve Stage 2", approveMessage],
  ["Request changes", changeMessage],
] as const)(
  "shows a queue failure for %s and leaves both actions available for retry",
  async (label, message) => {
    using _board = watchBoard(reviewView);
    using _send = allowSend();
    await using screen = await render(cardInThread());
    let attempts = 0;
    using startTurn = vi
      .spyOn(threadEnvironment.startTurn, "run")
      .mockImplementation((_registry, request) => {
        expect(request).toEqual(expectedSend(message));
        attempts += 1;
        return attempts === 1
          ? Effect.die(new Error("Queue rejected"))
          : Effect.succeed({ sequence: 1 });
      });
    const action = screen.getByRole("button", { name: label });
    await action.click();
    await expect
      .element(page.getByText("Could not send the message", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("Queue rejected", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Approve Stage 2" })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Request changes" })).toBeEnabled();
    await action.click();
    await vi.waitFor(() =>
      expect(startTurn.mock.calls.map(([, request]) => request)).toEqual([
        expectedSend(message),
        expectedSend(message),
      ]),
    );
  },
);

it("shows the running stage and merged count with a single attention row", async () => {
  using _board = watchBoard(runningView);
  await using screen = await render(cardInThread());
  const scene = screen.container.querySelector('[data-scene="initiative-card"]');
  expect(scene?.querySelectorAll("[data-progress-state]")).toHaveLength(4);
  await expect.element(screen.getByRole("img", { name: "1 of 4 merged" })).toBeVisible();
  await expect.element(screen.getByText("1 of 4 merged", { exact: true })).toBeVisible();
  expect(
    screen
      .getByRole("button", { expanded: false })
      .elements()
      .map((stage) => stage.textContent),
  ).toEqual([
    "Stage 1 in the initiative · 1 of 1 merged",
    "Stage 3 in the initiative · 1 branch · plans drafting",
  ]);
  const rows = screen.getByRole("list", { name: "Branches in Stage 2 of the initiative" });
  expect(
    rows
      .getByRole("listitem")
      .elements()
      .map((row) => row.getAttribute("data-initiative-branch")),
  ).toEqual(["checkout", "notifications"]);
  await expect.element(rows.getByText(checkout.title, { exact: true })).toBeVisible();
  await expect.element(rows.getByText("Running · step 2 of 2", { exact: true })).toBeVisible();
  await expect.element(rows.getByText(notifications.title, { exact: true })).toBeVisible();
  await expect.element(rows.getByText("Gate failed", { exact: true })).toBeVisible();
  expect(
    [...screen.container.querySelectorAll("[data-initiative-branch].bg-destructive\\/10")].map(
      (row) => row.getAttribute("data-initiative-branch"),
    ),
  ).toEqual(["notifications"]);
  await expect
    .element(rows.getByText("Unit tests failed · attempt 2", { exact: true }))
    .toBeVisible();
  for (const hidden of ["checkout-service", "3 tasks", "2 steps", "1 risky", "!16", slug]) {
    await expect.element(screen.getByText(hidden, { exact: false })).not.toBeInTheDocument();
  }
  await expect
    .element(screen.getByRole("button", { name: "Approve Stage 2" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("link", { name: "Open board" }))
    .toHaveAttribute("href", `/board?environmentId=${environmentId}&slug=${slug}`);
  await screen.getByRole("button", { name: /Stage 1 in the initiative/ }).click();
  await expect.element(screen.getByText(merged.title, { exact: true })).toBeVisible();
});

it("reveals branch details on hover and opens that branch's plan in the thread", async () => {
  using _board = watchBoard(runningView);
  using _permission = mockBranchPlanPermission(true);
  await using screen = await render(cardInThread());
  using read = vi
    .spyOn(pluginCardsRpc.readPluginBranchPlan, "run")
    .mockImplementation((_registry, request) => {
      expect(request).toEqual({ environmentId, input: { slug, part: "checkout" } });
      return Effect.succeed({
        state: "written",
        path: "/checkout/retries.md",
        markdown: "## Objective\n\nPreserve the customer's cart.",
      });
    });
  const openPlan = screen.getByRole("button", { name: `Open plan for ${checkout.title}` });
  await userEvent.hover(openPlan);
  await expect.element(openPlan.getByText("Open plan", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("tooltip", { includeHidden: true }))
    .toHaveTextContent("checkout-service · 3 tasks · 2 steps · 1 risky");
  await userEvent.hover(screen.getByRole("heading", { name: title }));
  await userEvent.tab();
  await userEvent.tab();
  await expect.element(openPlan).toHaveFocus();
  await expect.element(openPlan.getByText("Open plan", { exact: true })).toBeVisible();
  expect(read).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  const dialog = page.getByRole("dialog", { name: checkout.title });
  await expect.element(dialog.getByRole("tab", { name: "Plan", selected: true })).toBeVisible();
  await expect
    .element(
      dialog.getByRole("tabpanel", { name: "Plan" }).getByText("Preserve the customer's cart."),
    )
    .toBeVisible();
  expect(read).toHaveBeenCalledTimes(1);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(openPlan).toHaveFocus();
});

it("offers translated branch details and opens Progress when filesystem access is denied", async () => {
  using _board = watchBoard(runningView);
  using _permission = mockBranchPlanPermission(false);
  using read = vi
    .spyOn(pluginCardsRpc.readPluginBranchPlan, "run")
    .mockReturnValue(Effect.succeed({ state: "drafting" }));
  await using screen = await render(cardInThread(), { locale: "de" });

  const openDetails = screen.getByRole("button", { name: new RegExp(checkout.title) });
  await expect.element(openDetails).toHaveAccessibleName(`Details zu ${checkout.title}`);
  await userEvent.hover(openDetails);
  await expect.element(openDetails.getByText("Branch-Details", { exact: true })).toBeVisible();
  await openDetails.click();

  const dialog = page.getByRole("dialog", { name: checkout.title });
  await expect
    .element(dialog.getByRole("tab", { name: "Fortschritt", selected: true }))
    .toBeVisible();
  await expect
    .element(dialog.getByRole("tabpanel", { name: "Fortschritt" }).getByText("Recover checkout"))
    .toBeVisible();
  await expect.element(dialog.getByRole("tab", { name: "Plan" })).not.toBeInTheDocument();
  expect(read).not.toHaveBeenCalled();
});

it("opens the failed branch's gate on Progress without requesting a plan", async () => {
  using _board = watchBoard(runningView);
  await using screen = await render(cardInThread());
  using read = vi.spyOn(pluginCardsRpc.readPluginBranchPlan, "run").mockImplementation(() => {
    throw new Error("Opening the gate must not read a plan");
  });
  await screen.getByRole("button", { name: "Open gate details" }).click();
  const dialog = page.getByRole("dialog", { name: notifications.title });
  await expect.element(dialog.getByRole("tab", { name: "Progress", selected: true })).toBeVisible();
  await expect
    .element(
      dialog
        .getByRole("tabpanel", { name: "Progress" })
        .getByText("Unit tests failed", { exact: true }),
    )
    .toBeVisible();
  expect(read).not.toHaveBeenCalled();
});

it("says a closed initiative ended early rather than claiming every stage merged", async () => {
  const open = boardView([wave(1, [merged]), wave(2, [checkout])]);
  using _board = watchBoard({ ...open, board: open.board && { ...open.board, closed: true } });
  await using screen = await render(cardInThread());
  await expect
    .element(
      screen.getByText("The initiative was closed before every branch merged", { exact: true }),
    )
    .toBeVisible();
  await expect.element(screen.getByText(/stages in the initiative merged/)).not.toBeInTheDocument();
});

it("ends loading in a recoverable unavailable state and renders the board once it returns", async () => {
  using board = watchBoard({ status: "loading", board: null, needsYou: [] });
  await using screen = await render(cardInThread());
  const loading = screen.getByRole("status", { name: "Loading the initiative" });
  await expect.element(loading).toBeVisible();
  await expect.element(loading).toHaveAttribute("aria-busy", "true");
  board.mockReturnValueOnce({ ...runningView, status: "unavailable" });
  await screen.rerender(cardInThread());
  await expect.element(loading).not.toBeInTheDocument();
  const unavailable = screen.getByText("Initiative details can't be read right now", {
    exact: true,
  });
  await expect.element(unavailable).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open board" })).toBeVisible();
  await expect.element(screen.getByRole("list")).not.toBeInTheDocument();
  board.mockReturnValue(runningView);
  await screen.rerender(cardInThread());
  await expect.element(unavailable).not.toBeInTheDocument();
  await expect.element(screen.getByText(checkout.title, { exact: true })).toBeVisible();
});

it("renders legacy waves and suppresses even a stale card's approval actions", async () => {
  using _board = watchBoard(boardView([wave(1, [merged]), wave(2, [checkout])]));
  await using screen = await render(cardInThread());
  await expect
    .element(screen.getByRole("button", { name: /Stage 1 in the initiative/, expanded: false }))
    .toBeVisible();
  await expect
    .element(
      screen
        .getByRole("list", { name: "Branches in Stage 2 of the initiative" })
        .getByText(checkout.title),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Request changes" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Approve Stage 2" }))
    .not.toBeInTheDocument();
});
