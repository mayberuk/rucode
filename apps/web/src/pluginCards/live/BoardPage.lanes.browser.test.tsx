import { RegistryContext } from "@effect/atom-react";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PluginCardError,
  PluginCardId,
  type PluginBoardMoveInput,
  type PluginInitiativeCloseInput,
  type PluginLiveDecision,
  type PluginLiveInitiative,
} from "@t3tools/contracts/pluginCards";
import { RouterProvider } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { use } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { pluginCardsAtoms } from "~/rpc/pluginCards";
import * as environments from "~/state/environments";
import { act, render } from "../../../test/render";
import { CloseInitiativeDialog, type CloseDialogTarget } from "./board/CloseInitiativeDialog";
import * as closeHook from "./board/useCloseInitiative";
import * as liveAtoms from "./liveAtoms";
import {
  BoardEnvironments,
  ConnectedEnvironments,
  allowBoardActions,
  asOf,
  board,
  boardRouter,
  boardState,
  captureEdits,
  connectOnly,
  daysAgo,
  environmentId,
  freshRegistry,
  labelEnvironments,
  liveInitiative,
  loadingEnvironment,
  minutesAgo,
  now,
  pinClock,
  placement,
  readyEnvironment,
  secondEnvironmentId,
  type MoveResult,
} from "../../../test/boardPageHarness";

import "~/index.css";

vi.mock(import("./liveAtoms"), { spy: true });
vi.mock(import("./board/useCloseInitiative"), { spy: true });
vi.mock(import("~/rpc/pluginCards"), { spy: true });
vi.mock(import("~/state/environments"), { spy: true });

const closeTarget = (overrides: Partial<CloseDialogTarget> = {}): CloseDialogTarget => ({
  environmentLabel: null,
  slug: "alpha",
  title: "Alpha",
  kind: "done",
  suggested: null,
  checkout: "/repo/alpha",
  interactive: true,
  ...overrides,
});

async function renderCloseDialog(target: CloseDialogTarget) {
  return render(
    <CloseInitiativeDialog
      target={target}
      onOpenChange={() => undefined}
      submit={() => Promise.resolve({ type: "unknown" })}
    />,
  );
}

it("explains each outcome under its radio in the close dialog", async () => {
  await using _screen = await renderCloseDialog(closeTarget());
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect
    .element(
      dialog.getByRole("radio", {
        name: /^Verified\s*The result was used\. The evidence is recorded\.$/,
      }),
    )
    .toBeVisible();
  await expect
    .element(
      dialog.getByRole("radio", {
        name: /^Unverified\s*Finished, but the result has not been used yet\.$/,
      }),
    )
    .toBeVisible();
});

it("says where a close is recorded and how to reopen the card from Done", async () => {
  await using _screen = await renderCloseDialog(closeTarget({ slug: "alpha" }));
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect
    .element(
      dialog.getByText(
        "Closing is recorded in the dispatch ledger. Choose Reopen… on the card in Done to bring it back.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect.element(dialog.getByText(/can't be undone/)).not.toBeInTheDocument();
});

it("explains a drop in the drop dialog, which offers no outcome choice", async () => {
  await using _screen = await renderCloseDialog(closeTarget({ kind: "dropped" }));
  const dialog = page.getByRole("dialog", { name: "Drop Alpha?" });
  await expect
    .element(
      dialog.getByText("Dropped: the work was abandoned. The review check is skipped.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(dialog.getByRole("radio")).not.toBeInTheDocument();
});

it.each(["done", "dropped"] as const)(
  "wraps the %s dialog's command block and shows the whole checkout path",
  async (kind) => {
    const checkout = `/home/me/${"nested-workspace-directory/".repeat(8)}checkout`;
    await using _screen = await renderCloseDialog(closeTarget({ kind, checkout }));
    const dialog = page.getByRole("dialog", {
      name: kind === "done" ? "Close Alpha?" : "Drop Alpha?",
    });
    await expect.element(dialog).toBeVisible();
    const block = dialog.element().querySelector("pre");
    expect(block).not.toBeNull();
    expect(block?.textContent).toContain(`--dir=${checkout}`);
    expect(block?.scrollWidth).toBeLessThanOrEqual(block?.clientWidth ?? 0);
  },
);

function waitingDecision(id: string, slug: string): PluginLiveDecision {
  return {
    cardId: PluginCardId.make(`dispatch.decision:${id}`),
    decisionId: id,
    dir: "/work/checkout",
    kind: "choice",
    question: "Ship it?",
    initiative: slug,
    part: "part-a",
    threadId: null,
    needsPerson: true,
    waitsOnPerson: true,
    raisedAt: asOf,
    applyAfter: null,
  };
}

const mergedParts: PluginLiveInitiative["parts"] = [
  { id: "part-a", title: "part-a", wave: 1, status: "merged", threadIds: [] },
];

it("explains each outcome in the close dialog", async () => {
  using _connected = connectOnly(environmentId);
  using _canClose = vi
    .spyOn(pluginCardsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        { ...liveInitiative("alpha", "Alpha"), parts: mergedParts },
      ]),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await screen.getByRole("button", { name: "Close Alpha…" }).click();
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect.element(dialog).toBeVisible();
  const group = dialog.getByRole("radiogroup", { name: "Outcome" }).element();
  for (const outcome of ["Verified", "Unverified"]) {
    const radio = dialog.getByRole("radio", { name: new RegExp(`^${outcome}`) }).element();
    let item: Element = radio;
    while (item.parentElement !== null && item.parentElement !== group) item = item.parentElement;
    expect(item.textContent?.trim().length).toBeGreaterThan(outcome.length);
  }
});

const unmerged = (slug: string, overrides: Partial<PluginLiveInitiative> = {}) => ({
  ...liveInitiative(slug, "Alpha"),
  parts: [
    { id: "part-a", title: "part-a", wave: 1, status: "planned", threadIds: [] },
    { id: "part-b", title: "part-b", wave: 2, status: "planned", threadIds: [] },
  ],
  lastLedgerEventAt: minutesAgo(30 * 24 * 60),
  ...overrides,
});

it.each([
  ["a waiting decision", { decisions: [waitingDecision("d1", "alpha")] }, {}],
  ["a running part", {}, { running: 1 }],
  ["recent activity", {}, { lastLedgerEventAt: minutesAgo(60) }],
] as const)(
  "suggests no outcome and reads Close… on an unmerged review row with %s",
  async (_name, state, initiativeOverrides) => {
    using _clock = pinClock();
    using _connected = connectOnly(environmentId);
    using _canClose = vi
      .spyOn(pluginCardsAtoms.closeInitiative, "permissionAtom")
      .mockReturnValue(Atom.make(true));
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(environmentId, [unmerged("alpha", initiativeOverrides)], state),
      ]);
    const router = boardRouter("/board?view=review");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const row = screen.getByRole("row", { name: /Alpha/ });
    await expect.element(row.getByRole("button", { name: "Close Alpha…" })).toBeVisible();
    await expect.element(row.getByRole("button", { name: "Drop Alpha…" })).not.toBeInTheDocument();
    await expect.element(row.getByText("Dropped", { exact: true })).not.toBeInTheDocument();
    await expect.element(row.getByText("Unverified", { exact: true })).not.toBeInTheDocument();
  },
);

it("shows a success toast naming the initiative when a close succeeds", async () => {
  using _connected = connectOnly(environmentId);
  using _canClose = vi
    .spyOn(pluginCardsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _close = vi.spyOn(closeHook, "useCloseInitiative").mockReturnValue(() =>
    Promise.resolve({
      type: "closed",
      result: { slug: "alpha", outcome: "unverified", closedAt: now, pair: "none" },
    }),
  );
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        { ...liveInitiative("alpha", "Alpha"), parts: mergedParts },
      ]),
    ]);
  const router = boardRouter("/board?view=review", true);
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await screen.getByRole("button", { name: "Close Alpha…" }).click();
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await dialog.getByRole("radio", { name: /^Unverified/ }).click();
  await dialog.getByRole("textbox").fill("shipped");
  await dialog.getByRole("button", { name: "Close initiative" }).click();
  await expect.element(page.getByText("Closed Alpha as Unverified", { exact: true })).toBeVisible();
});

async function wideViewport(): Promise<AsyncDisposable> {
  // Five lanes sit side by side from a 68.5rem board; narrower, the later lanes scroll out of view.
  // The frame resizes after the command returns, and its `resize` event later still; dnd-kit
  // cancels a drag on that event, so a drag may only start once it has fired.
  let resized = false;
  const onResize = () => {
    resized ||= window.innerWidth === 1440;
  };
  window.addEventListener("resize", onResize);
  await page.viewport(1440, 900);
  await vi.waitFor(() => {
    expect([window.innerWidth, window.innerHeight]).toEqual([1440, 900]);
    expect(resized).toBe(true);
  });
  window.removeEventListener("resize", onResize);
  return { [Symbol.asyncDispose]: () => page.viewport(1000, 700) };
}

const laneCard = (root: Element, lane: string, slug: string) =>
  root.querySelector(`section[aria-label="${lane}"] [data-kanban-card="${slug}"]`);

const laneSlugs = (root: Element, lane: string) =>
  Array.from(root.querySelectorAll(`section[aria-label="${lane}"] [data-kanban-card]`)).map(
    (card) => card.getAttribute("data-kanban-card"),
  );

function centerOf(element: Element) {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  return cdp().send("Input.dispatchMouseEvent", {
    type,
    x: frame.left + x,
    y: frame.top + y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });
}

/** Presses on `from`, travels to `to`, and releases once `arrived` resolves. */
async function drag(
  from: Element,
  to: Element | { readonly x: number; readonly y: number },
  arrived: () => Promise<void>,
) {
  const start = centerOf(from);
  const end = to instanceof Element ? centerOf(to) : to;
  await mouse("mousePressed", start.x, start.y);
  await mouse("mouseMoved", start.x, start.y + 6);
  await mouse("mouseMoved", (start.x + end.x) / 2, (start.y + end.y) / 2);
  await mouse("mouseMoved", end.x, end.y);
  // A release that beats the drag's collision update drops where the pointer was before.
  await arrived();
  await mouse("mouseReleased", end.x, end.y);
}

it("settles bare Board from loading to five lanes in order, each sorted by its saved order and counted", async () => {
  using _clock = pinClock();
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(
    <BoardEnvironments value={[loadingEnvironment(environmentId)]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
    { router: false },
  );
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[aria-busy="true"]')).toBeVisible();
  });
  const ready = readyEnvironment(
    environmentId,
    [
      liveInitiative("alpha", "Alpha"),
      liveInitiative("bravo", "Bravo"),
      liveInitiative("charlie", "Charlie"),
      liveInitiative("delta", "Delta"),
    ],
    {
      closedInitiatives: [
        {
          slug: "echo",
          title: "Echo",
          outcome: "verified",
          closedAt: daysAgo(1),
          note: null,
          repoRoots: [],
        },
      ],
      board: boardState([
        placement("alpha", "parked", 0),
        placement("bravo", "next", 1),
        placement("charlie", "next", 0),
        placement("delta", "now", 0),
        placement("echo", "done", 0, { closedAt: daysAgo(1), outcome: "verified" }),
      ]),
    },
  );
  await screen.rerender(
    <BoardEnvironments value={[ready]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
  );
  await expect.element(screen.getByRole("region", { name: "Now" })).toBeVisible();
  const lanes = Array.from(screen.container.querySelectorAll("section[aria-label]")).map((lane) => [
    lane.getAttribute("aria-label"),
    lane.querySelector("h2 span")?.textContent,
    lane.querySelectorAll("[data-kanban-card]").length,
  ]);
  expect(lanes).toEqual([
    ["Parked", "1", 1],
    ["Later", "0", 0],
    ["Next", "2", 2],
    ["Now", "1", 1],
    ["Done", "1", 1],
  ]);
  expect(laneSlugs(screen.container, "Next")).toEqual(["charlie", "bravo"]);
  await expect.element(screen.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  expect(subscription).not.toHaveBeenCalled();
});

it("shows each card's machine and merged parts, or that it has no parts yet", async () => {
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
      readyEnvironment(secondEnvironmentId, [{ ...liveInitiative("beta", null), parts: [] }]),
    ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha).toBeVisible();
  expect(alpha.element().textContent).toMatch(/^devbox.*Alpha.*1 of 2 merged$/);
  const beta = screen.getByRole("link", { name: /beta/ });
  await expect.element(beta).toBeVisible();
  expect(beta.element().textContent).toMatch(/^MacBook Pro.*beta.*No parts yet$/);
});

const notMerged: PluginLiveInitiative["parts"] = [
  { id: "part-a", title: null, wave: 1, status: "planned", threadIds: [] },
];

it.each([
  ["Decision", true, { decisions: [waitingDecision("d1", "alpha")] }, {}],
  ["Idle 8d", false, {}, { lastLedgerEventAt: daysAgo(8) }],
] as const)(
  "reads %s on a Now card, drawing its title at full weight only when it waits on a person (%s)",
  async (label, waits, state, initiativeOverrides) => {
    using _clock = pinClock();
    using _connected = connectOnly(environmentId);
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(
          environmentId,
          [{ ...liveInitiative("alpha", "Alpha"), parts: notMerged, ...initiativeOverrides }],
          { ...state, board: boardState([placement("alpha", "now", 0)]) },
        ),
      ]);
    const router = boardRouter("/board");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const card = page.elementLocator(
      await vi.waitFor(() => {
        const element = laneCard(screen.container, "Now", "alpha");
        if (element === null) throw new Error("The Alpha card is not in Now yet");
        return element;
      }),
    );
    await expect.element(card.getByText(label, { exact: true })).toBeVisible();
    const title = card.getByText("Alpha", { exact: true }).element();
    expect(getComputedStyle(title).fontWeight).toBe(waits ? "500" : "400");
  },
);

it("reads Idle 22d on a Next card quiet for longer than the environment's idle days", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        { ...liveInitiative("alpha", "Alpha"), lastLedgerEventAt: daysAgo(22) },
      ]),
    ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(screen.getByRole("region", { name: "Next" }).getByText("Idle 22d", { exact: true }))
    .toBeVisible();
});

it.each([
  [null, "Idle 8d"],
  [14, "8d"],
] as const)(
  "reads a Now card last active 8 days ago against quiet days %s as %s",
  async (quietAfterDays, label) => {
    using _clock = pinClock();
    using _connected = connectOnly(environmentId);
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(
          environmentId,
          [{ ...liveInitiative("alpha", "Alpha"), lastLedgerEventAt: daysAgo(8) }],
          { board: boardState([placement("alpha", "now", 0)], { quietAfterDays }) },
        ),
      ]);
    const router = boardRouter("/board");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const now = screen.getByRole("region", { name: "Now" });
    await expect.element(now.getByText(label, { exact: true })).toBeVisible();
    expect(now.element().textContent).toContain(label === "8d" ? "8d" : "Idle 8d");
    if (label === "8d") expect(now.element().textContent).not.toContain("Idle");
  },
);

it("shows closed and dropped cards in Done with their age, the Done footer and a short menu", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _reopen = vi
    .spyOn(pluginCardsAtoms.reopenInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [], {
      closedInitiatives: [
        {
          slug: "billing",
          title: "Billing",
          outcome: "verified",
          closedAt: daysAgo(2),
          note: null,
          repoRoots: [],
        },
        {
          slug: "legacy",
          title: "Legacy",
          outcome: "dropped",
          closedAt: daysAgo(5),
          note: "superseded",
          repoRoots: [],
        },
      ],
      board: boardState([
        placement("billing", "done", 0, { closedAt: daysAgo(2), outcome: "verified" }),
        placement("legacy", "done", 1, { closedAt: daysAgo(5), outcome: "dropped" }),
      ]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const done = screen.getByRole("region", { name: "Done" });
  await expect
    .element(done.getByRole("link", { name: /Billing/ }).getByText("Closed 2d", { exact: true }))
    .toBeVisible();
  await expect
    .element(done.getByRole("link", { name: /Legacy/ }).getByText("Dropped 5d", { exact: true }))
    .toBeVisible();
  await expect
    .element(done.getByText("Cards leave Done after 7 days.", { exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Actions for Billing" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Remove from board" })).toBeVisible();
  expect(
    page
      .getByRole("menuitem")
      .elements()
      .map((item) => item.textContent),
  ).toEqual(["Open chat", "Remove from board", "Reopen…"]);
  await expect
    .element(screen.getByRole("link", { name: "Review open initiatives" }))
    .not.toBeInTheDocument();
});

// The Board reads search state from the route supplied by the fixture.
const reopenRenderOptions = { router: false } as const;

function reopenBoardFixture({
  outcome = "verified",
  returnTo = "later",
  multiple = false,
  writable = true,
}: {
  readonly outcome?: "verified" | "dropped";
  readonly returnTo?: "later" | "parked";
  readonly multiple?: boolean;
  readonly writable?: boolean;
} = {}) {
  const stack = new DisposableStack();
  stack.use(pinClock());
  const fresh = stack.use(freshRegistry());
  const machine = multiple ? secondEnvironmentId : environmentId;
  stack.use(
    vi
      .spyOn(environments, "useConnectedEnvironmentIds")
      .mockImplementation(() => use(ConnectedEnvironments)),
  );
  if (multiple) stack.use(labelEnvironments());
  stack.use(
    vi.spyOn(liveAtoms, "useBoardEnvironments").mockImplementation(() => use(BoardEnvironments)),
  );
  const permission = Atom.make(true).pipe(Atom.keepAlive);
  const denied = Atom.make(false);
  stack.use(
    vi
      .spyOn(pluginCardsAtoms.reopenInitiative, "permissionAtom")
      .mockImplementation((id) => (id === machine ? permission : denied)),
  );
  const router = boardRouter("/board", true);
  const closed = readyEnvironment(machine, [], {
    closedInitiatives: [
      { slug: "alpha", title: "Alpha", outcome, closedAt: asOf, note: null, repoRoots: [] },
    ],
    board: boardState(
      [placement("alpha", "done", 0, { returnTo, outcome, closedAt: asOf })],
      writable ? {} : { unreadable: "bad json" },
    ),
  });
  const reopened = readyEnvironment(machine, [liveInitiative("alpha", "Alpha")], {
    board: boardState([placement("alpha", returnTo, 0)]),
  });
  return {
    machine,
    setPermission: (allowed: boolean) => fresh.registry.set(permission, allowed),
    ui: ({ open = false, online = true } = {}) => (
      <RegistryContext.Provider value={fresh.registry}>
        <ConnectedEnvironments
          value={[...(multiple ? [environmentId] : []), ...(online ? [machine] : [])]}
        >
          <BoardEnvironments
            value={[
              ...(multiple ? [readyEnvironment(environmentId, [])] : []),
              open ? reopened : closed,
            ]}
          >
            <RouterProvider router={router} />
          </BoardEnvironments>
        </ConnectedEnvironments>
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

async function openReopenDialog(screen: Awaited<ReturnType<typeof render>>) {
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await page.getByRole("menuitem", { name: "Reopen…" }).click();
  return page.getByRole("dialog", { name: "Reopen Alpha?" });
}

it.each([
  {
    outcome: "verified",
    returnTo: "later",
    lane: "Later",
    multiple: true,
    reason: "  Review's follow-up  ",
    sentReason: "Review's follow-up",
    reasonArg: "'--reason=Review'\\''s follow-up'",
  },
  {
    outcome: "dropped",
    returnTo: "parked",
    lane: "Parked",
    multiple: false,
    reason: "x",
    sentReason: "x",
    reasonArg: "--reason=x",
  },
] as const)(
  "reopens a $outcome card once, returning it to $lane only when the snapshot places it there",
  async (scenario) => {
    using fixture = reopenBoardFixture(scenario);
    const reply = Promise.withResolvers<{ slug: string }>();
    using run = vi
      .spyOn(pluginCardsAtoms.reopenInitiative, "run")
      .mockImplementation(() => Effect.promise(() => reply.promise));
    await using screen = await render(fixture.ui(), reopenRenderOptions);
    const dialog = await openReopenDialog(screen);
    const reason = dialog.getByRole("textbox", { name: "Reason" });
    const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
    if (scenario.multiple) {
      await expect.element(dialog.getByText("On MacBook Pro", { exact: true })).toBeVisible();
    } else {
      await expect.element(dialog.getByText(/^On /)).not.toBeInTheDocument();
    }
    await reason.fill(scenario.reason);
    await expect
      .element(
        dialog.getByText(
          `dp initiative reopen alpha ${scenario.reasonArg} --operator=rucode '--confirm=initiative reopen alpha' --json`,
          { exact: true },
        ),
      )
      .toBeVisible();
    const button = confirm.element() as HTMLButtonElement;
    await act(() => {
      button.click();
      button.click();
    });
    await vi.waitFor(() => {
      expect(run.mock.calls.map(([, value]) => value)).toEqual([
        {
          environmentId: fixture.machine,
          input: { slug: "alpha", reason: scenario.sentReason, origin: "board" },
        },
      ]);
    });
    await expect.element(confirm).toBeDisabled();
    await expect.element(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).toBeVisible();
    expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
    expect(laneSlugs(screen.container, scenario.lane)).toEqual([]);

    if (!scenario.multiple) {
      await screen.rerender(fixture.ui({ open: true }));
      expect(laneSlugs(screen.container, scenario.lane)).toEqual(["alpha"]);
      await expect.element(dialog).toBeVisible();
    }
    reply.resolve({ slug: "alpha" });
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByText("Reopened Alpha", { exact: true })).toBeVisible();
    if (scenario.multiple) {
      expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
      await screen.rerender(fixture.ui({ open: true }));
    }
    expect(laneSlugs(screen.container, "Done")).toEqual([]);
    expect(laneSlugs(screen.container, scenario.lane)).toEqual(["alpha"]);
    await expect.element(screen.getByText(/Moved itself from/)).not.toBeInTheDocument();
    expect(run).toHaveBeenCalledTimes(1);
  },
);

it("requires a reason and clears it when a canceled reopen is opened again", async () => {
  using fixture = reopenBoardFixture();
  using run = vi
    .spyOn(pluginCardsAtoms.reopenInitiative, "run")
    .mockReturnValue(Effect.succeed({ slug: "alpha" }));
  await using screen = await render(fixture.ui(), reopenRenderOptions);
  const dialog = await openReopenDialog(screen);
  const reason = dialog.getByRole("textbox", { name: "Reason" });
  const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
  await expect.element(reason).toHaveAttribute("required");
  await expect.element(confirm).toBeDisabled();
  await expect.element(dialog.getByText(/^dp initiative reopen alpha --reason=…/)).toBeVisible();
  await reason.fill("   ");
  await expect.element(confirm).toBeDisabled();
  await reason.fill("More work");
  await expect.element(confirm).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await openReopenDialog(screen);
  await expect.element(reason).toHaveValue("");
  await expect.element(confirm).toBeDisabled();
  expect(run).not.toHaveBeenCalled();
});

it.each([
  ["The initiative is archived.", "The initiative is archived."],
  [undefined, "Dispatch refused to reopen this initiative."],
  ["", "Dispatch refused to reopen this initiative."],
] as const)(
  "keeps a dispatch refusal with detail %j in the reopen dialog",
  async (detail, message) => {
    using fixture = reopenBoardFixture();
    using run = vi
      .spyOn(pluginCardsAtoms.reopenInitiative, "run")
      .mockReturnValueOnce(
        Effect.fail(
          new PluginCardError({
            reason: "reopen-refused",
            ...(detail === undefined ? {} : { detail }),
          }),
        ),
      )
      .mockReturnValue(Effect.succeed({ slug: "alpha" }));
    await using screen = await render(fixture.ui(), reopenRenderOptions);
    const dialog = await openReopenDialog(screen);
    const reason = dialog.getByRole("textbox", { name: "Reason" });
    const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
    await reason.fill("More work");
    await confirm.click();
    await expect.element(dialog.getByText(message, { exact: true })).toBeVisible();
    await expect.element(reason).toHaveValue("More work");
    await expect.element(confirm).toBeEnabled();
    expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
    await expect.element(page.getByText("Reopened Alpha", { exact: true })).not.toBeInTheDocument();
    await reason.fill("Revised reason");
    await confirm.click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(run.mock.calls.map(([, { input }]) => input.reason)).toEqual([
      "More work",
      "Revised reason",
    ]);
  },
);

it.each([
  ["dispatch", new PluginCardError({ reason: "reopen-outcome-unknown", detail: "Timed out" })],
  ["the transport", new EnvironmentRpcUnavailableError({ environmentId, message: "Offline" })],
] as const)(
  "tells the user to check the Board when %s cannot confirm the reopen",
  async (_, error) => {
    using fixture = reopenBoardFixture();
    using _run = vi
      .spyOn(pluginCardsAtoms.reopenInitiative, "run")
      .mockReturnValue(Effect.fail(error));
    await using screen = await render(fixture.ui(), reopenRenderOptions);
    const dialog = await openReopenDialog(screen);
    await dialog.getByRole("textbox", { name: "Reason" }).fill("More work");
    await dialog.getByRole("button", { name: "Reopen initiative" }).click();
    await expect
      .element(
        dialog.getByText(
          "RuCode couldn't confirm the reopen. Check the Board before trying again.",
          { exact: true },
        ),
      )
      .toBeVisible();
    expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
    await expect.element(page.getByText("Reopened Alpha", { exact: true })).not.toBeInTheDocument();
  },
);

it("disables Reopen… offline and disables confirmation if the connection drops in the dialog", async () => {
  using fixture = reopenBoardFixture({ multiple: true });
  using run = vi
    .spyOn(pluginCardsAtoms.reopenInitiative, "run")
    .mockReturnValue(Effect.succeed({ slug: "alpha" }));
  await using screen = await render(fixture.ui({ online: false }), reopenRenderOptions);
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  const reopen = page.getByRole("menuitem", { name: "Reopen…" });
  await expect.element(reopen).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await screen.rerender(fixture.ui());
  const dialog = await openReopenDialog(screen);
  await dialog.getByRole("textbox", { name: "Reason" }).fill("More work");
  const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
  await expect.element(confirm).toBeEnabled();
  await screen.rerender(fixture.ui({ online: false }));
  await expect.element(confirm).toBeDisabled();
  await screen.rerender(fixture.ui());
  await expect.element(confirm).toBeEnabled();
  expect(run).not.toHaveBeenCalled();
});

it("disables Reopen… without permission and disables confirmation if permission is revoked", async () => {
  using fixture = reopenBoardFixture();
  fixture.setPermission(false);
  await using screen = await render(fixture.ui(), reopenRenderOptions);
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Reopen…" }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await act(() => fixture.setPermission(true));
  const dialog = await openReopenDialog(screen);
  await dialog.getByRole("textbox", { name: "Reason" }).fill("More work");
  const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
  await expect.element(confirm).toBeEnabled();
  await act(() => fixture.setPermission(false));
  await expect.element(confirm).toBeDisabled();
});

it("enables Reopen… with permission even if Board placement edits are unavailable", async () => {
  using fixture = reopenBoardFixture({ writable: false });
  await using screen = await render(fixture.ui(), reopenRenderOptions);
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Remove from board" }))
    .toHaveAttribute("aria-disabled", "true");
  await expect.element(page.getByRole("menuitem", { name: "Reopen…" })).toBeEnabled();
});

it("marks a card that moved itself until it is opened, and opening it clears the mark and opens its chat", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(
      environmentId,
      [
        {
          ...liveInitiative("alpha", "Alpha"),
          orchestratorThreadId: ThreadId.make("thread-alpha"),
        },
        liveInitiative("bravo", "Bravo"),
      ],
      {
        board: boardState([
          placement("alpha", "now", 0, { movedItselfFrom: "later" }),
          placement("bravo", "now", 1),
        ]),
      },
    ),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha.getByText("→ Moved itself from Later", { exact: true })).toBeVisible();
  await expect.element(alpha).toHaveAttribute("href", "/env-a/thread-alpha");
  const bravo = screen.getByRole("link", { name: /Bravo/ });
  await expect.element(bravo).toHaveAttribute("href", "/board?environmentId=env-a&slug=bravo");
  expect(bravo.element().textContent).not.toContain("Moved itself");

  await alpha.click();
  await expect.element(screen.getByText("Chat test marker")).toBeVisible();
  expect(router.state.location.pathname).toBe("/env-a/thread-alpha");
  expect(edits.sent).toEqual([
    { environmentId, input: { edit: { kind: "seen", slug: "alpha" }, expectedRevision: 3 } },
  ]);
});

it("reorders a card within Now by dragging it and shows the new order from the next snapshot", async () => {
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  const initiatives = [
    liveInitiative("alpha", "Alpha"),
    liveInitiative("bravo", "Bravo"),
    liveInitiative("charlie", "Charlie"),
  ];
  const snapshot = (order: ReadonlyArray<string>) =>
    readyEnvironment(environmentId, initiatives, {
      board: boardState(order.map((slug, index) => placement(slug, "now", index))),
    });
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(
    <BoardEnvironments value={[snapshot(["alpha", "bravo", "charlie"])]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
    { router: false },
  );
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha).toBeVisible();
  const charlie = laneCard(screen.container, "Now", "charlie")!;

  await drag(alpha.element(), charlie, () =>
    vi.waitFor(() => {
      // Sorting slides Charlie up into Alpha's place once Alpha is over it.
      expect((charlie as HTMLElement).style.transform).toMatch(/translate3d\(0px, -/);
    }),
  );

  await vi.waitFor(() => {
    expect(edits.sent).toEqual([
      {
        environmentId,
        input: {
          edit: { kind: "move", slug: "alpha", lane: "now", index: 2 },
          expectedRevision: 3,
        },
      },
    ]);
  });
  expect(laneSlugs(screen.container, "Now")).toEqual(["alpha", "bravo", "charlie"]);
  expect(router.state.location.search.slug).toBeUndefined();

  await screen.rerender(
    <BoardEnvironments value={[snapshot(["bravo", "charlie", "alpha"])]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
  );
  await vi.waitFor(() => {
    expect(laneSlugs(screen.container, "Now")).toEqual(["bravo", "charlie", "alpha"]);
  });
});

it.each([
  {
    place: "in the gap between two cards",
    dragged: "bravo",
    target: (root: Element) => {
      const above = laneCard(root, "Now", "charlie")!.getBoundingClientRect();
      const below = laneCard(root, "Now", "delta")!.getBoundingClientRect();
      return { x: above.left + above.width / 2, y: (above.bottom + below.top) / 2 };
    },
    makesRoom: { slug: "charlie", direction: -1 },
    index: 2,
  },
  {
    place: "on the lane header",
    dragged: "charlie",
    target: (root: Element) => centerOf(root.querySelector('section[aria-label="Now"] h2')!),
    makesRoom: { slug: "alpha", direction: 1 },
    index: 0,
  },
])(
  "saves the place a card is dragged to when it is released $place of its own lane",
  async ({ dragged, target, makesRoom, index }) => {
    await using _wide = await wideViewport();
    using _connected = connectOnly(environmentId);
    using _permissions = allowBoardActions();
    using edits = captureEdits();
    const slugs = ["alpha", "bravo", "charlie", "delta"];
    using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
      readyEnvironment(
        environmentId,
        slugs.map((slug) => liveInitiative(slug, slug)),
        { board: boardState(slugs.map((slug, order) => placement(slug, "now", order))) },
      ),
    ]);
    const router = boardRouter("/board");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByRole("link", { name: /delta/ })).toBeVisible();
    const card = laneCard(screen.container, "Now", dragged) as HTMLElement;
    const sibling = laneCard(screen.container, "Now", makesRoom.slug) as HTMLElement;
    const to = target(screen.container);
    const travel = Math.round(to.y - centerOf(card).y);
    const shift = (element: HTMLElement) => new DOMMatrixReadOnly(element.style.transform).m42;

    await drag(card, to, () =>
      vi.waitFor(() => {
        expect(Math.round(shift(card))).toBe(travel);
        // The drop slot registers a render after the card moves; sorting shows when it has.
        expect(Math.sign(shift(sibling))).toBe(makesRoom.direction);
      }),
    );

    await vi.waitFor(() => {
      expect(edits.sent).toEqual([
        {
          environmentId,
          input: {
            edit: { kind: "move", slug: dragged, lane: "now", index },
            expectedRevision: 3,
          },
        },
      ]);
    });
  },
);

it("keeps a closed card held in Done while another card is moved to Done and cancelled", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _close = vi.spyOn(closeHook, "useCloseInitiative").mockReturnValue(() =>
    Promise.resolve({
      type: "closed",
      result: { slug: "alpha", outcome: "unverified", closedAt: now, pair: "none" },
    }),
  );
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(
        environmentId,
        [liveInitiative("alpha", "Alpha"), liveInitiative("bravo", "Bravo")],
        { board: boardState([placement("alpha", "now", 0), placement("bravo", "now", 1)]) },
      ),
    ]);
  const router = boardRouter("/board", true);
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const moveToDone = async (title: string) => {
    await screen.getByRole("button", { name: `Actions for ${title}` }).click();
    await page.getByRole("menuitem", { name: "Move to" }).click();
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  };

  await moveToDone("Alpha");
  const first = page.getByRole("dialog", { name: "Close Alpha?" });
  await first.getByRole("radio", { name: /^Unverified/ }).click();
  await first.getByRole("textbox").fill("shipped");
  await first.getByRole("button", { name: "Close initiative" }).click();
  await expect.element(first).not.toBeInTheDocument();

  await moveToDone("Bravo");
  const second = page.getByRole("dialog", { name: "Close Bravo?" });
  await expect.element(second).toBeVisible();
  expect(laneSlugs(screen.container, "Done").toSorted()).toEqual(["alpha", "bravo"]);
  expect(laneSlugs(screen.container, "Now")).toEqual([]);

  await second.getByRole("button", { name: "Cancel" }).click();
  await expect.element(second).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(laneSlugs(screen.container, "Now")).toEqual(["bravo"]);
  });
  expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
});

it("holds a card dropped on Done there while its close dialog is open, and Escape puts it back", async () => {
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
      board: boardState([placement("alpha", "now", 0)]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha).toBeVisible();
  const done = screen.getByRole("region", { name: "Done" });

  await drag(alpha.element(), done.element(), () =>
    expect.element(screen.getByRole("status")).toHaveTextContent("Alpha is over Done."),
  );

  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect.element(dialog).toBeVisible();
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
  expect(laneCard(screen.container, "Now", "alpha")).toBeNull();
  // The release lands on the travelling card; it must not follow its link.
  expect(router.state.location.search.slug).toBeUndefined();

  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(laneCard(screen.container, "Now", "alpha")).not.toBeNull();
  });
  expect(laneCard(screen.container, "Done", "alpha")).toBeNull();
  expect(edits.sent).toEqual([]);
});

it("holds a card moved to Done by its menu, puts it back on Cancel, and keeps it in Done after a close until the snapshot moves it", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  const submitted: PluginInitiativeCloseInput[] = [];
  using _close = vi.spyOn(closeHook, "useCloseInitiative").mockReturnValue((input) => {
    submitted.push(input);
    return Promise.resolve({
      type: "closed",
      result: { slug: "alpha", outcome: "unverified", closedAt: now, pair: "none" },
    });
  });
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  const open = readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
    board: boardState([placement("alpha", "now", 0)]),
  });
  const router = boardRouter("/board", true);
  // This fixture supplies the board route.
  await using screen = await render(
    <BoardEnvironments value={[open]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
    { router: false },
  );
  const moveToDone = async () => {
    await screen.getByRole("button", { name: "Actions for Alpha" }).click();
    await page.getByRole("menuitem", { name: "Move to" }).click();
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  };

  await moveToDone();
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect.element(dialog).toBeVisible();
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
  expect(laneCard(screen.container, "Now", "alpha")).toBeNull();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(laneCard(screen.container, "Now", "alpha")).not.toBeNull();
  });
  expect(laneCard(screen.container, "Done", "alpha")).toBeNull();
  const actions = screen.getByRole("button", { name: "Actions for Alpha" });
  await expect.element(actions).toHaveFocus();

  await moveToDone();
  await dialog.getByRole("radio", { name: /^Unverified/ }).click();
  await dialog.getByRole("textbox").fill("shipped");
  await dialog.getByRole("button", { name: "Close initiative" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(submitted).toEqual([
    expect.objectContaining({ slug: "alpha", outcome: "unverified", origin: "board" }),
  ]);
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
  expect(laneCard(screen.container, "Now", "alpha")).toBeNull();
  await expect.element(actions).toHaveFocus();

  const closed = readyEnvironment(environmentId, [], {
    closedInitiatives: [
      {
        slug: "alpha",
        title: "Alpha",
        outcome: "unverified",
        closedAt: now,
        note: "shipped",
        repoRoots: [],
      },
    ],
    board: boardState([placement("alpha", "done", 0, { closedAt: now, outcome: "unverified" })]),
  });
  await screen.rerender(
    <BoardEnvironments value={[closed]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
  );
  await vi.waitFor(() => {
    expect(screen.container.querySelectorAll('[data-kanban-card="alpha"]')).toHaveLength(1);
  });
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
});

it("opens the close and drop dialogs from Close… and Drop… without holding the card in Done", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  for (const [item, title] of [
    ["Close…", "Close Alpha?"],
    ["Drop…", "Drop Alpha?"],
  ] as const) {
    await screen.getByRole("button", { name: "Actions for Alpha" }).click();
    await page.getByRole("menuitem", { name: item }).click();
    const dialog = page.getByRole("dialog", { name: title });
    await expect.element(dialog).toBeVisible();
    expect(laneCard(screen.container, "Next", "alpha")).not.toBeNull();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
  }
});

it("sends a remove edit from Remove from board", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await page.getByRole("menuitem", { name: "Remove from board" }).click();
  await vi.waitFor(() => {
    expect(edits.sent).toEqual([
      { environmentId, input: { edit: { kind: "remove", slug: "alpha" }, expectedRevision: 3 } },
    ]);
  });
});

it("sends two quick moves on one environment one after the other, the second at the revision the first reached", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  const sent: Array<{
    readonly input: PluginBoardMoveInput;
    readonly reply: PromiseWithResolvers<{ revision: number }>;
  }> = [];
  const arrivals = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  using _run = vi
    .spyOn(pluginCardsAtoms.moveBoardInitiative, "run")
    .mockImplementation((_, value) => {
      const reply = Promise.withResolvers<{ revision: number }>();
      sent.push({ input: value.input, reply });
      arrivals[sent.length - 1]?.resolve();
      return Effect.promise(() => reply.promise) as MoveResult;
    });
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        liveInitiative("alpha", "Alpha"),
        liveInitiative("bravo", "Bravo"),
      ]),
    ]);
  const router = boardRouter("/board", true);
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const moveTo = async (title: string, lane: string) => {
    await screen.getByRole("button", { name: `Actions for ${title}` }).click();
    await page.getByRole("menuitem", { name: "Move to" }).click();
    await page.getByRole("menuitem", { name: lane, exact: true }).click();
  };

  await moveTo("Alpha", "Now");
  await moveTo("Bravo", "Now");
  await arrivals[0]!.promise;
  expect(sent).toHaveLength(1);

  sent[0]!.reply.resolve({ revision: 4 });
  await arrivals[1]!.promise;
  expect(sent.map(({ input }) => input)).toEqual([
    {
      edit: { kind: "move", slug: "alpha", lane: "now", index: Number.MAX_SAFE_INTEGER },
      expectedRevision: 3,
    },
    {
      edit: { kind: "move", slug: "bravo", lane: "now", index: Number.MAX_SAFE_INTEGER },
      expectedRevision: 4,
    },
  ]);
  sent[1]!.reply.resolve({ revision: 5 });
});

it("dims an offline machine's card, explains it in a tooltip, and allows no drag, Move to, Close… or Drop…", async () => {
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
  using _labels = labelEnvironments();
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
    readyEnvironment(secondEnvironmentId, [liveInitiative("bravo", "Bravo")], {
      board: boardState([placement("bravo", "now", 0)]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const bravo = screen.getByRole("link", { name: /Bravo/ });
  await expect.element(bravo.getByText("Offline", { exact: true })).toBeVisible();
  expect(getComputedStyle(laneCard(screen.container, "Now", "bravo")!).opacity).toBe("0.64");

  await bravo.hover();
  await expect
    .element(
      page.getByText("MacBook Pro is offline. Moving and closing return when it reconnects."),
    )
    .toBeVisible();

  await screen.getByRole("button", { name: "Actions for Bravo" }).click();
  for (const name of ["Move to", "Close…", "Drop…"]) {
    await expect
      .element(page.getByRole("menuitem", { name }))
      .toHaveAttribute("aria-disabled", "true");
  }
  await userEvent.keyboard("{Escape}");

  const next = screen.getByRole("region", { name: "Next" });
  await drag(bravo.element(), next.element(), async () => {});
  // A drag that did start would have finished before this one, so its edit would come first.
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await drag(alpha.element(), screen.getByRole("region", { name: "Now" }).element(), () =>
    expect.element(screen.getByRole("status")).toHaveTextContent("Alpha is over Now."),
  );
  await vi.waitFor(() => {
    expect(edits.sent.map(({ input }) => input)).toEqual([
      { edit: { kind: "move", slug: "alpha", lane: "now", index: 0 }, expectedRevision: 3 },
    ]);
  });
});

it.each([
  [
    "move",
    "Couldn't move Alpha",
    "RuCode couldn't confirm the move. The card moves once the board records it.",
  ],
  [
    "add",
    "Couldn't add Bravo",
    "RuCode couldn't confirm the add. The card appears once the board records it.",
  ],
] as const)(
  "says when the outcome of a %s is unknown and leaves the card where the snapshot has it",
  async (kind, title, description) => {
    using _connected = connectOnly(environmentId);
    using _permissions = allowBoardActions();
    using _run = vi
      .spyOn(pluginCardsAtoms.moveBoardInitiative, "run")
      .mockReturnValue(
        Effect.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "offline" })),
      );
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(
          environmentId,
          [liveInitiative("alpha", "Alpha"), liveInitiative("bravo", "Bravo")],
          { board: boardState([placement("alpha", "next", 0)]) },
        ),
      ]);
    const router = boardRouter("/board", true);
    // This fixture supplies the board route.
    using fresh = freshRegistry();
    await using screen = await render(
      <RegistryContext.Provider value={fresh.registry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    );
    if (kind === "move") {
      await screen.getByRole("button", { name: "Actions for Alpha" }).click();
      await page.getByRole("menuitem", { name: "Move to" }).click();
      await page.getByRole("menuitem", { name: "Now", exact: true }).click();
    } else {
      await screen.getByRole("button", { name: "Add initiative" }).click();
      await page.getByRole("option", { name: /Bravo/ }).click();
    }
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
    await expect.element(page.getByText(description, { exact: true })).toBeVisible();
    expect(laneSlugs(screen.container, "Next")).toEqual(["alpha"]);
    expect(laneSlugs(screen.container, "Now")).toEqual([]);
  },
);

it("leaves a Done placement without a recorded close out of the review view", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(
        environmentId,
        [liveInitiative("alpha", "Alpha"), liveInitiative("ghost", "Ghost")],
        { board: boardState([placement("alpha", "next", 0), placement("ghost", "done", 0)]) },
      ),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("row", { name: /Alpha/ })).toBeVisible();
  await expect.element(screen.getByRole("row", { name: /Ghost/ })).not.toBeInTheDocument();
});

it("suggests Unverified on a review row whose parts are all merged", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        { ...liveInitiative("alpha", "Alpha"), parts: mergedParts },
      ]),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const row = screen.getByRole("row", { name: /Alpha/ });
  await expect.element(row.getByText("Unverified", { exact: true })).toBeVisible();
  await expect.element(row.getByRole("button", { name: "Close Alpha…" })).toBeVisible();
});
