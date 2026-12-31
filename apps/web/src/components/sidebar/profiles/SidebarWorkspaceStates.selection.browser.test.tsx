import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { MessageId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard } from "@t3tools/contracts/chief";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import type { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { useThreadSelectionStore } from "~/threadSelectionStore";

import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeThread,
  rejectPendingCommand,
} from "../../../../test/fakeEnvironment";
import {
  MACBOOK,
  PERSONAL,
  WORK,
  at,
  iso,
  chat,
  withShell,
  driver,
  asks,
  settled,
  fact,
  record,
  forPerson,
  snapshot,
  coordinator,
  scheduler,
  sync,
  groups,
  plant,
  spendChat,
  probe,
  sort,
  router,
  syncRecord,
  BACK,
  observeUnsettleCommands,
  openScene,
  trackUnsettleCommands,
  tile,
  rowElements,
  idOf,
  listed,
  words,
  row,
  rowWords,
  askOn,
  expectRows,
  button,
  workspace,
  pills,
  QUIET,
  SHELVES,
  laptopCoordinator,
  viewport,
  finished,
} from "../../../../test/sidebarWorkspaceHarness";

const { OPEN_DRIVER_FOLDS_KEY } = await import("./useWorkspaceArrangement");

it("keeps a chosen coordinator, its question and its drivers on a login listed first elsewhere", async () => {
  const scene = await openScene(
    {
      threads: [coordinator, asks(sync, ["Renumber our migrations?", 22]), spendChat],
      records: [record("coordinator", { gate: true }), syncRecord],
    },
    {
      path: `/${ENVIRONMENT_ID}/coordinator`,
      profiles: [
        { ...PERSONAL, coordinatorEnvironmentId: null },
        { ...WORK, environmentIds: [ENVIRONMENT_ID], coordinatorEnvironmentId: ENVIRONMENT_ID },
      ],
    },
  );
  await using _scene = scene.disposal;
  await expect.element(workspace("Work, 2 waiting")).toHaveAttribute("aria-pressed", "true");
  await button("1 driver").click();
  await expectRows(["coordinator", "sync"]);
  expect(askOn(tile())).toBe("question");
});

it.each(["arrives", "fails"] as const)(
  "keeps driver order while a refresh is pending, then %s",
  async (result) => {
    const unknown = { ...record("plant", {}), status: fact(null), run: fact(null) };
    const failed = { ...record("groups", {}), health: "failed" } as const;
    const scene = await openScene(
      {
        threads: [
          coordinator,
          groups,
          sync,
          {
            ...withShell(plant, { latestRunId: null, latestRunCompletedAt: null }),
            runs: [],
            items: [],
          },
          spendChat,
        ],
        records: [unknown, failed],
      },
      { macbook: [] },
    );
    await using _scene = scene.disposal;
    await button("3 drivers").click();
    const expanded = ["coordinator", "groups", "sync", "plant", "spend"];
    await expectRows(expanded);
    expect(rowWords("plant")).toEqual(["Ship planted-bug check"]);
    expect(pills(row("plant"))).toEqual([]);

    await scene.holdRefresh();
    await expectRows(expanded);
    if (result === "arrives") {
      const nextFailure = { ...record("sync", {}), health: "failed" } as const;
      await scene.report({ ...snapshot([unknown, nextFailure]), generatedAt: iso(-1) });
      await vi.waitFor(() => expect(rowWords("sync")).toContain("Run failed"));
      await button("3 drivers").click();
      await expectRows(["coordinator", "spend"]);
      await button("3 drivers").click();
      await expectRows(["coordinator", "sync", "groups", "plant", "spend"]);
    } else {
      scene.failFeed(new CoordinatorError({ reason: "store_failed", detail: "The store failed." }));
      await expect.element(button("3 drivers")).not.toBeInTheDocument();
    }
  },
);

it("keeps the open fold per workspace across an app restart", async () => {
  const quiet = [
    {
      ...driver("latest", "Round 4 — Fix scans", "rucode", 1, {
        latestRunId: null,
        latestRunCompletedAt: null,
      }),
      runs: [],
      items: [],
    },
    driver("waiting", "Waiting driver", "rucode", 10),
    withShell(driver("failed-driver", "Failed driver", "rucode", 20), { status: "failed" }),
  ];
  const scene = {
    threads: [
      chat("coordinator", "Coordinator", "rucode", 2),
      ...quiet,
      asks(chat("waiting-chat", "Waiting chat", "rucode", 4), ["Merge this?", 4]),
      spendChat,
    ],
    records: [record("waiting", forPerson("Review the build?", 10))],
  };
  const options = {
    retainDriverFolds: true,
    profiles: [
      { ...PERSONAL, environmentIds: [ENVIRONMENT_ID] },
      { ...WORK, environmentIds: [MACBOOK], coordinatorEnvironmentId: MACBOOK },
    ],
    macbook: [laptopCoordinator, driver("laptop-driver", "Laptop driver", "rucode", 8), router],
    macbookHostsCoordinator: true,
  };
  const folded = ["coordinator", "waiting-chat", "spend"];
  const expanded = ["coordinator", "failed-driver", "waiting", "latest", ...folded.slice(1)];
  {
    const first = await openScene(scene, options);
    await using _first = first.disposal;
    await expectRows(folded);
    await button("3 drivers").click();
    await expectRows(expanded);
    expect(rowWords("latest")).toEqual(["Fix scans"]);
    expect(pills(row("latest"))).toEqual([]);
    expect(localStorage.getItem(OPEN_DRIVER_FOLDS_KEY)).toBe(JSON.stringify([PERSONAL.id]));
  }
  const restarted = await openScene(scene, options);
  await using _restarted = restarted.disposal;
  await expectRows(expanded);
  await expect.element(button("3 drivers")).toHaveAttribute("aria-expanded", "true");

  await workspace("Work").click();
  await expect.element(button("1 driver")).toHaveAttribute("aria-expanded", "false");
  await expectRows(["coordinator", "router"]);
  await workspace("Personal, 1 waiting").click();
  await expectRows(expanded);

  await button("3 drivers").click();
  await expectRows(folded);
  expect(localStorage.getItem(OPEN_DRIVER_FOLDS_KEY)).toBe("[]");
});

const withChiefQuestions = (...held: ReadonlyArray<readonly [thread: string, key: string]>) =>
  held.map(([thread, key]) => ({ threadId: ThreadId.make(thread), key }));
const EVERY_QUESTION = withChiefQuestions(
  ["coordinator", "q0"],
  ["scheduler", "q0"],
  ["scheduler", "q1"],
  ["sync", "q0"],
);
const plantApproval = withShell(plant, {
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("plant-approval"),
    kind: "command",
    createdAt: at(5),
  },
});

it.each([
  {
    state: "holding every question",
    on: true,
    withChief: EVERY_QUESTION,
    approval: false,
    name: "Personal",
    tileAsks: false,
  },
  {
    state: "holding only the coordinator's",
    on: true,
    withChief: withChiefQuestions(["coordinator", "q0"]),
    approval: false,
    name: "Personal, 2 waiting",
    tileAsks: false,
  },
  {
    state: "holding every question but not a driver's approval",
    on: true,
    withChief: EVERY_QUESTION,
    approval: true,
    name: "Personal, 1 waiting",
    tileAsks: false,
  },
  {
    state: "holding nothing",
    on: true,
    withChief: [],
    approval: false,
    name: "Personal, 3 waiting",
    tileAsks: true,
  },
  {
    state: "switched off",
    on: false,
    withChief: EVERY_QUESTION,
    approval: false,
    name: "Personal, 3 waiting",
    tileAsks: true,
  },
])("hides only the questions Chief holds: $state", async (expected) => {
  using _chief = answerRpc(WS_METHODS.chiefSubscribe, () =>
    Stream.concat(
      Stream.make({
        chiefThreadId: ThreadId.make("chief"),
        profile: {
          on: expected.on,
          createdAt: "2026-12-01T00:00:00.000Z",
          maySettings: true,
          notify: "questions",
        },
        cards: [],
        comingUp: [],
        done: [],
        finished: [],
        handedOn: [],
        memories: [],
      }),
      Stream.never,
    ),
  );
  using _inbox = answerRpc(WS_METHODS.questionInboxSubscribe, () =>
    Stream.concat(
      Stream.make({
        status: "ok",
        asOf: iso(0),
        chiefThreadId: ThreadId.make("chief"),
        questions: [],
        questionTotal: 0,
        parked: [],
        notCounted: { coordinator: 0, agents: 0 },
        ready: [],
        olderTotal: 0,
        lastRefusal: null,
        withChief: expected.withChief,
      } satisfies QuestionInboxState),
      Stream.never,
    ),
  );
  const threads = expected.approval
    ? BACK.threads.map((thread) => (thread.id === plant.id ? plantApproval : thread))
    : BACK.threads;
  const scene = await openScene(
    { ...BACK, threads },
    { settings: { chiefThreadId: ThreadId.make("chief") } },
  );
  await using _scene = scene.disposal;
  await expect
    .poll(() => page.getByRole("button", { name: /^Chief/ }).element().textContent)
    .toBe(expected.on ? "Chief" : "ChiefSwitched off");
  await expect.element(workspace(expected.name)).toBeVisible();
  await expect.poll(() => askOn(tile()) !== null).toBe(expected.tileAsks);
  await expect
    .element(page.getByRole("link", { name: /^(Needs you|Ready to try)/ }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Needs you", exact: true }))
    .toBeVisible();
});

it.each([
  { state: "on", on: true },
  { state: "switched off", on: false },
])("opens Chief's menu from its own row, $state", async ({ on }) => {
  const writes: unknown[] = [];
  using _write = answerRpc(WS_METHODS.serverUpdateSettings, (input: never) => {
    writes.push(input);
    // Only what was sent matters; an unanswered write would hold up the next case's.
    return Effect.die("not answered");
  });
  using _chief = answerRpc(WS_METHODS.chiefSubscribe, () =>
    Stream.concat(
      Stream.make({
        chiefThreadId: ThreadId.make("chief"),
        profile: {
          on,
          createdAt: "2026-12-01T00:00:00.000Z",
          maySettings: true,
          notify: "questions",
        },
        cards: [
          {
            id: "card-1",
            kind: "question",
            workspaceId: null,
            from: "Compare four models",
            short: "Raise the limit?",
            text: "Raise the limit?",
            why: "The limit is off.",
            options: [{ key: "yes", label: "Yes", means: [] }],
            otherwise: null,
            askAgainAt: "2099-01-01T00:00:00.000Z",
            irreversible: false,
            refs: [],
            askedAt: "2026-12-01T00:00:00.000Z",
            status: "open",
            laterUntil: null,
            answer: null,
            always: null,
            draft: null,
          } satisfies ChiefCard,
        ],
        comingUp: [],
        done: [],
        finished: [],
        handedOn: [],
        memories: [],
      }),
      Stream.never,
    ),
  );
  const scene = await openScene(
    { ...BACK, threads: [...BACK.threads, chat("chief", "Chief", "rucode", 5)] },
    { settings: { chiefThreadId: ThreadId.make("chief") } },
  );
  await using _scene = scene.disposal;
  // Chief's chat is listed again while it is off, so the name has to tell the row from the chat.
  const chiefRow = button(on ? /^Chief 1 question/ : /^Chief Switched off/);
  await chiefRow.click({ button: "right" });
  const switchOff = page.getByRole("menuitem", { name: "Switch off Chief" });
  const useAnother = page.getByRole("menuitem", { name: "Use another chat" });
  await expect.element(useAnother).toBeVisible();
  if (on) await expect.element(switchOff).toBeVisible();
  // The chat's own actions, such as archiving or deleting it, would break Chief from here.
  expect(
    page
      .getByRole("menuitem")
      .elements()
      .map((entry) => entry.textContent),
  ).toEqual(
    on ? ["Use another chat", "Switch off Chief", "Copy link"] : ["Use another chat", "Copy link"],
  );
  await useAnother.click();

  const chooser = page.getByRole("dialog", { name: "Use another chat" });
  await expect.element(chooser).toBeVisible();
  // Chief keeps its chat until another one is chosen.
  expect(writes).toEqual([]);
  // Which chooser is open outlives the sidebar, so the next case would find it still up.
  await userEvent.keyboard("{Escape}");
  await expect.element(chooser).not.toBeInTheDocument();
});

it("moves with the arrow keys through the tile, the rows and the shelves as drawn", async () => {
  const scene = await openScene(BACK, { openShelves: ["snoozed"] });
  await using _scene = scene.disposal;
  await button("4 drivers").click();
  const order = [
    "coordinator",
    "sync",
    "scheduler",
    "groups",
    "plant",
    ...QUIET,
    "shelf:working",
    "docs",
    "plan",
    "dns",
    "shelf:snoozed",
    "shelf:settled",
  ];
  await expectRows(order);
  const walk = async (key: string) => {
    const visited = [idOf(document.activeElement)];
    for (let step = 1; step < order.length; step += 1) {
      await userEvent.keyboard(key);
      visited.push(idOf(document.activeElement));
    }
    return visited;
  };
  row("coordinator").focus();
  expect(await walk("{ArrowDown}")).toEqual(order);
  expect(await walk("{ArrowUp}")).toEqual([...order].reverse());
  await userEvent.keyboard("{End}");
  expect(idOf(document.activeElement)).toBe("shelf:settled");
  await userEvent.keyboard("{Home}");
  expect(idOf(document.activeElement)).toBe("coordinator");
});

it("selects a range of settled rows in the order their groups draw them", async () => {
  const scene = await openScene(
    {
      ...BACK,
      threads: [
        ...BACK.threads.filter(({ id }) => id !== "allow"),
        finished("allow", "Livecheck allow-list", 60),
        // Settled between the two finished ones, but drawn in the group after them.
        settled(chat("aside", "Try a new font", "rucode", 70), 70),
        finished("retry", "Retry flaky upload", 80),
      ],
    },
    { openShelves: ["settled"], height: 1400 },
  );
  await using _scene = scene.disposal;
  await vi.waitFor(() =>
    expect(
      listed()
        .slice(listed().indexOf("shelf:snoozed") + 1, -1)
        .slice(0, 3),
    ).toEqual(["allow", "retry", "aside"]),
  );
  await userEvent.click(row("allow"), { modifiers: ["ControlOrMeta"] });
  await userEvent.click(row("retry"), { modifiers: ["Shift"] });

  // The open chat joins a selection that starts beside it.
  expect(selected()).toEqual(["allow", "retry", "spend"]);
});

const selected = () =>
  [...useThreadSelectionStore.getState().selectedThreadKeys]
    .map((key) => key.replace(/^environment-\w+:/, ""))
    .sort();

/** Presses a row's hover action and drags to `y` before letting go, as a sweep over rows does. */
function sweep(id: string, action: string, y: number) {
  const button = row(id).querySelector<HTMLElement>(`button[aria-label="${action}"]`)!;
  const start = button.getBoundingClientRect();
  const x = start.x + start.width / 2;
  const pointer = (type: string, toY: number, buttons: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerId: 1,
      button: 0,
      buttons,
      clientX: x,
      clientY: toY,
    });
  button.dispatchEvent(pointer("pointerdown", start.y + start.height / 2, 1));
  document.dispatchEvent(pointer("pointermove", y, 1));
  return {
    release: () => {
      document.dispatchEvent(pointer("pointerup", y, 0));
      // A scripted release makes no click, so the sensor would swallow the next test's first one.
      document.dispatchEvent(pointer("pointerdown", y, 1));
    },
  };
}

const middleOf = (id: string) => {
  const bounds = row(id).getBoundingClientRect();
  return bounds.top + bounds.height / 2;
};
const sentTo = (type: string) =>
  dispatchedCommands()
    .flatMap((command) =>
      command.type === type && "threadId" in command ? [command.threadId as string] : [],
    )
    .sort();

it.each([
  {
    shelf: "settled",
    action: "Un-settle thread",
    command: "thread.unsettle",
    from: "release",
    to: "hook",
    swept: ["hook", "release"],
  },
  {
    shelf: "snoozed",
    action: "Wake thread now",
    command: "thread.unsnooze",
    from: "plan",
    to: "dns",
    swept: ["dns", "plan"],
  },
])("sweeps only the rows dragged over in the docked $shelf shelf", async (at) => {
  const scene = await openScene(BACK, { openShelves: [at.shelf], height: 1400 });
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(viewport().contains(row(at.to))).toBe(false));

  const press = sweep(at.from, at.action, middleOf(at.to));
  // The rows under a sweep, docked ones included, take no hover.
  await vi.waitFor(() => expect(getComputedStyle(row(at.to)).pointerEvents).toBe("none"));
  press.release();

  // Each command waits on its own device storage write, and the pressed row's leaves first.
  await vi.waitFor(() => expect(sentTo(at.command)).toContain(at.from));
  await vi.waitFor(() => expect(sentTo(at.command)).toEqual(at.swept));
});

it("stops a sweep at the last row a docked shelf shows", async () => {
  const commands = observeUnsettleCommands();
  const scene = await openScene(BACK, {
    openShelves: ["settled"],
    observeCommand: commands.receive,
  });
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(viewport().contains(row("release"))).toBe(false));
  const shelf = row("release").closest("ul")!;
  const { bottom } = shelf.getBoundingClientRect();
  const threads = [...shelf.querySelectorAll<HTMLElement>("li[data-thread-item]")];
  const inView = threads.filter((item) => item.getBoundingClientRect().top < bottom);
  expect(inView.length).toBeLessThan(threads.length);
  // Every shown row from the pressed one down, and none that only scrolling would reach.
  const inSendOrder = inView
    .slice(inView.findIndex((item) => item.contains(row("release"))))
    .map((item) => item.dataset.threadItem!.replace(/^environment-\w+:/, ""));
  const expected = inSendOrder.toSorted();

  using pending = await trackUnsettleCommands();
  const receipts = inSendOrder.map(commands.waitFor);
  sweep("release", "Un-settle thread", bottom + 2000).release();

  await Promise.all(receipts);
  await pending.drain();
  expect(sentTo("thread.unsettle")).toEqual(expected);
});

it.each([
  { motion: "the row motion", reduced: false },
  { motion: "no motion while it is reduced", reduced: true },
])("moves an answered chat down with $motion, focus included", async ({ reduced }) => {
  await using stack = new AsyncDisposableStack();
  if (reduced) {
    stack.defer(async () => {
      await cdp().send("Emulation.setEmulatedMedia", { features: [] });
    });
    await cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
  }
  const question = asks(probe, ["Keep the old probe?", 4]);
  const scene = await openScene({
    ...BACK,
    threads: BACK.threads.map((thread) => (thread.id === probe.id ? question : thread)),
  });
  stack.use(scene.disposal);
  await expectRows(["coordinator", "probe", "spend", "sort", "router", ...SHELVES]);
  const element = row("probe");
  element.focus();
  const motion = () => element.closest("li")!.getAnimations();
  await vi.waitFor(() => expect(motion()).toEqual([]));

  scene.publish(BACK);
  // The motion starts with the move and lasts 150 ms, so it is read as soon as the order changes.
  await vi.waitFor(() => expect(listed().slice(0, 3)).toEqual(["coordinator", "spend", "probe"]), {
    interval: 5,
  });
  expect(motion()).toHaveLength(reduced ? 0 : 1);
  expect(row("probe")).toBe(element);
  expect(document.activeElement).toBe(element);
});

const maybeAsking = (tags: ReadonlyArray<string>): FakeThread => ({
  ...withShell(sort, {
    possibleQuestionAt: at(300),
    latestVisibleMessage: {
      id: MessageId.make("sort-assistant-0"),
      role: "assistant",
      updatedAt: at(300),
      text: "Sorted it.\n\nShould I port the tests too?",
    },
  }),
  tags,
});
const dismissedAt = (minutesAgo: number) => `question-dismissed:${iso(minutesAgo)}`;
const tagCommands = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "thread.tag.set" ? [[command.threadId, command.tag, command.tagged]] : [],
  );

/** Opens the row's menu from the keyboard, as the only way left to dismiss a possible question. */
async function dismissFromMenu(title: string) {
  const card = page.getByTestId("sidebar-row-card").filter({ hasText: title }).element();
  (card as HTMLElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await page.getByRole("menuitem", { name: "Dismiss question" }).click();
}

it("opens a chat at the message that asks when its row is clicked", async () => {
  const messageId = MessageId.make("coordinator-assistant-0");
  const asking = withShell(coordinator, {
    openQuestions: coordinator.shell!.openQuestions!.map((open) => ({ ...open, messageId })),
  });
  const scene = await openScene({
    threads: [asking, spendChat, maybeAsking([])],
    records: [],
  });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "sort", "spend", "router"]);

  await page.getByTestId("sidebar-row-card").filter({ hasText: "sort" }).click();
  await vi.waitFor(() => expect(scene.path()).toBe(`/${ENVIRONMENT_ID}/sort`));
  expect(scene.quoted()).toMatchObject({ threadId: "sort", messageId: "sort-assistant-0" });

  await userEvent.click(document.querySelector('[data-sidebar-row="coordinator"]')!);
  await vi.waitFor(() => expect(scene.path()).toBe(`/coordinator/${ENVIRONMENT_ID}`));
  expect(scene.quoted()).toMatchObject({ threadId: "coordinator", messageId });
});

it("dismisses a possible question for this answer only, and keeps one dismissal", async () => {
  const scene = await openScene({
    threads: [coordinator, spendChat, maybeAsking([dismissedAt(900), "keep-me", dismissedAt(800)])],
    records: [],
  });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "sort", "spend", "router"]);
  await expect.element(page.getByRole("img", { name: "May have a question" })).toBeVisible();
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();

  await dismissFromMenu("sort");
  await expectRows(["coordinator", "spend", "sort", "router"]);
  await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
  await vi.waitFor(() =>
    expect(tagCommands()).toEqual([
      ["sort", dismissedAt(300), true],
      ["sort", dismissedAt(900), false],
      ["sort", dismissedAt(800), false],
    ]),
  );
});

it("keeps the question and the older dismissal when dismissing cannot be saved", async () => {
  const scene = await openScene(
    { threads: [coordinator, spendChat, maybeAsking([dismissedAt(900)])], records: [] },
    { holdCommand: ({ type }) => type === "thread.tag.set" },
  );
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "sort", "spend", "router"]);
  await dismissFromMenu("sort");
  await vi.waitFor(() => rejectPendingCommand("The disk is full."));
  await expect.element(page.getByText("Failed to dismiss question")).toBeVisible();
  await expect.element(page.getByText("The disk is full.")).toBeVisible();
  await expectRows(["coordinator", "sort", "spend", "router"]);
  expect(tagCommands()).toEqual([["sort", dismissedAt(300), true]]);
});

it.each([
  {
    state: "no coordinator",
    error: new CoordinatorError({ reason: "not_configured", detail: "No coordinator." }),
    row: "absent",
  },
  {
    state: "a failed feed",
    error: new CoordinatorError({ reason: "store_failed", detail: "The store failed." }),
    row: "waiting",
  },
  {
    state: "lost permission",
    error: new EnvironmentAuthorizationError({
      message: "Needs the read scope.",
      requiredScope: "orchestration:read",
    }),
    row: "waiting",
  },
])("lists the drivers as threads labelled Driver on $state", async ({ error, row: shown }) => {
  const scene = await openScene(BACK);
  await using _scene = scene.disposal;
  await expect.element(button("4 drivers")).toBeVisible();
  scene.failFeed(error);
  await vi.waitFor(() => expect(tile()?.dataset.coordinatorRow ?? "absent").toBe(shown));
  await expect.element(button("4 drivers")).not.toBeInTheDocument();
  // A row that leaves stays behind as an inert copy while it animates out.
  const staying = (id: string) =>
    rowElements().find((element) => idOf(element) === id && !element.closest("[inert]"));
  await vi.waitFor(() => {
    for (const { id } of [scheduler, sync, groups, plant]) {
      expect(words(staying(id))?.slice(1, 3)).toEqual(["·", "Driver"]);
    }
  });
  // A driver asks its coordinator unless a record names the person, so only one thread asks here.
  await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
  await vi.waitFor(() => {
    const asking = rowElements().filter(
      (element) =>
        !element.closest("[inert], [data-coordinator-pinned]") && askOn(element) !== null,
    );
    expect(asking.map(idOf)).toEqual(["coordinator"]);
  });
  if (shown === "waiting") {
    await userEvent.click(page.elementLocator(row("coordinator")));
    await vi.waitFor(() => expect(scene.path()).toBe(`/coordinator/${ENVIRONMENT_ID}`));
  }
});

it("does not sort rows by dragging, and still drops one into the composer", async () => {
  // Beside a pinned row, a sortable one would be pinned by the drop.
  const pinned = withShell(spendChat, { pinnedAt: at(3) });
  const scene = await openScene({
    ...BACK,
    threads: BACK.threads.map((thread) => (thread.id === pinned.id ? pinned : thread)),
  });
  await using _scene = scene.disposal;
  const order = ["coordinator", ...QUIET, ...SHELVES];
  await expectRows(order);
  await expect.element(page.getByText("Answer 0 for spend.")).toBeVisible();
  await userEvent.dragAndDrop(row("sort"), row("spend"), { steps: 12 });
  await expectRows(order);
  // Letting go over another row may open it, which marks it visited, and must do nothing else.
  expect(dispatchedCommands().filter(({ type }) => type !== "thread.visit")).toEqual([]);

  const composer = page.getByRole("textbox").element();
  await userEvent.dragAndDrop(row("probe"), composer, { steps: 12 });
  await expect
    .element(page.getByRole("link", { name: "Thread, Livecheck flaky probe notes" }))
    .toBeVisible();
  await expectRows(order);
});
