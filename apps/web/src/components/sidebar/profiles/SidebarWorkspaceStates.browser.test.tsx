import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import { DEFAULT_CLIENT_SETTINGS, type SidebarProfile } from "@t3tools/contracts/settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { formatDayAwareTimestamp } from "~/timestampFormat";

import { ENVIRONMENT_ID, dropConnection } from "../../../../test/fakeEnvironment";
import {
  DAY,
  MACBOOK,
  MINUTE,
  NOW,
  PERSONAL,
  WORK,
  at,
  iso,
  chat,
  withShell,
  driver,
  asks,
  running,
  snoozed,
  settled,
  fact,
  record,
  forPerson,
  snapshot,
  type Scene,
  coordinator,
  groups,
  plant,
  spendChat,
  probe,
  sort,
  router,
  plantRecord,
  groupsRecord,
  syncRecord,
  BACK,
  ANSWERED,
  openScene,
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

const { coordinatorRowsAtom } = await import("./useWorkspaceArrangement");
const { environmentCatalog } = await import("~/connection/catalog");
const { getThemeSnapshot, setAppearanceMode, setTheme } = await import("~/hooks/useTheme");
const { coordinatorThreadIdsAtom } = await import("../../coordinator/useCoordinator");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");

const WIDTHS = [
  { width: 300, compact: false },
  { width: 248, compact: true },
];

it.each(WIDTHS)("Back after 2 hours, at $width px", async ({ width }) => {
  const scene = await openScene(BACK, { width });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
  await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
  await expect.element(workspace("Work")).toBeVisible();
  expect(words(tile())).toEqual(["Coordinator", "4 drivers"]);
  expect(askOn(tile())).toBe("question");
  expect(rowWords("probe")).toEqual([
    "cc-plugins",
    "3h",
    "Livecheck flaky probe notes",
    "Render scenarios",
  ]);
  expect(rowWords("router")).toEqual([
    "MacBook · biruk",
    "2d",
    "Router speed check",
    "MacBook · biruk",
  ]);
  expect(SHELVES.map(rowWords)).toEqual([
    ["In progress", "3"],
    ["Snoozed", "3"],
    ["Settled", "51"],
  ]);
});

it.each(WIDTHS)("Answered, at $width px", async ({ width, compact }) => {
  const scene = await openScene(BACK, { width });
  await using _scene = scene.disposal;
  await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
  const composer = page.getByRole("textbox").element();
  (composer as HTMLElement).focus();
  const path = scene.path();

  scene.publish(ANSWERED);
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
  const fold = button("4 drivers");
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  expect(document.activeElement).toBe(composer);
  expect(scene.path()).toBe(path);

  await fold.click();
  await vi.waitFor(() =>
    expect(rowWords("scheduler")).toEqual([
      "Build airspace scheduler",
      "2 of 5 parts merged",
      compact ? "CI" : "CI · 14m",
    ]),
  );
});

it.each(WIDTHS)("Live, one gate pill where a gate and CI both run, at $width px", async (at) => {
  const scene = await openScene(
    {
      ...BACK,
      records: [
        record("scheduler", { ...forPerson("2 or 4 cores per job?", 72), gate: true }),
        syncRecord,
        groupsRecord,
        plantRecord,
      ],
    },
    { width: at.width },
  );
  await using _scene = scene.disposal;
  await button("4 drivers").click();
  await vi.waitFor(() => expect(pills(row("scheduler"))).toEqual(["Gate"]));
  expect(pills(tile())).toEqual([]);
});

it.each([...WIDTHS, { width: 390, compact: false }])(
  "Coordinator open, at $width px",
  async ({ width, compact }) => {
    const phone = width === 390;
    using theme = new DisposableStack();
    const before = getThemeSnapshot();
    theme.defer(() => {
      setTheme(before.theme);
      setAppearanceMode(before.appearanceMode);
    });
    setTheme(phone ? "grove" : "t3-chat");
    setAppearanceMode(compact ? "dark" : "light");

    const scene = await openScene(BACK, phone ? { viewportWidth: width, height: 844 } : { width });
    await using _scene = scene.disposal;
    if (phone) await button("Toggle main sidebar").click();
    const fold = button("4 drivers");
    await fold.click();
    await expect.element(fold).toHaveAttribute("aria-expanded", "true");
    await expectRows(["coordinator", "sync", "scheduler", "groups", "plant", ...QUIET, ...SHELVES]);
    // A driver shows the icon that the other rows of its repository show.
    const iconOf = (id: string) =>
      row(id).querySelector("[data-slot=project-monogram]")?.textContent;
    expect(iconOf("sync")).toBeDefined();
    expect(iconOf("groups")).toBe(iconOf("sync"));
    expect(iconOf("scheduler")).toBeDefined();
    expect(iconOf("plant")).toBe(iconOf("scheduler"));
    expect(rowWords("groups")).toEqual([
      "Build sidebar thread groups",
      "Draft · idle 38m",
      ...(compact ? [] : ["~$3.10"]),
    ]);
    expect(rowWords("plant")).toEqual([
      "Ship planted-bug check",
      "Install pending · MacBook",
      ...(compact ? [] : ["~$12.80"]),
    ]);
    if (phone) {
      await page.elementLocator(row("plant")).click();
      await vi.waitFor(() => expect(scene.path()).toBe(`/${ENVIRONMENT_ID}/plant`));
      await expect.element(button("Toggle main sidebar")).toHaveAttribute("aria-pressed", "false");
    }
  },
);

it.each(WIDTHS)("Edit workspace, at $width px", async ({ width }) => {
  const scene = await openScene(BACK, { width });
  await using _scene = scene.disposal;
  await page.getByRole("button", { name: /^Personal/, pressed: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit workspace" });
  await expect.element(editor.getByRole("textbox", { name: "Name" })).toHaveValue("Personal");
  for (const label of ["Icon", "Icon colour"]) {
    await expect.element(editor.getByRole("group", { name: label, exact: true })).toBeVisible();
  }
  for (const label of ["Theme", "Coordinator runs on"]) {
    await expect.element(editor.getByRole("combobox", { name: label })).toBeVisible();
  }
  await expect.element(editor.getByRole("button", { name: "Add machine" })).toBeVisible();
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
});

// Measured against each part, since an item clips whatever does not fit in it.
it.each([256, 240].flatMap((width) => [4, 5, 8].map((total) => ({ width, total }))))(
  "keeps the open workspace's icon whole, with no count, among $total at $width px",
  async ({ width, total }) => {
    const others = Array.from({ length: total - 2 }, (_, index) => ({
      ...WORK,
      id: `other-${index}`,
      name: `Other ${index}`,
    }));
    const scene = await openScene(BACK, { width, profiles: [PERSONAL, WORK, ...others] });
    await using _scene = scene.disposal;
    await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
    const item = workspace("Personal, 3 waiting").element();
    const box = item.getBoundingClientRect();
    expect(item.querySelector("[data-slot=workspace-slot]")!.textContent).toBe("");
    const icon = item.querySelector("svg")!.getBoundingClientRect();
    expect(icon.width).toBeGreaterThan(0);
    expect(icon.left).toBeGreaterThanOrEqual(box.left - 0.5);
    expect(icon.right).toBeLessThanOrEqual(box.right + 0.5);
    const group = page.getByRole("group", { name: "Workspace" }).element().getBoundingClientRect();
    expect(box.right).toBeLessThanOrEqual(group.right + 0.5);
    expect(group.right).toBeLessThanOrEqual(width);
  },
);

const shepherd = driver("shepherd", "Shepherd review desk notifier", "reviewdesk", 47);
const WORK_SCENE: Scene = {
  threads: [
    chat("coordinator", "Coordinator", "reviewdesk", 47),
    shepherd,
    chat("copy", "Notifier copy review", "reviewdesk", 60),
    snoozed(
      chat("wdocs", "Review desk notifier docs", "reviewdesk", 90),
      new Date(2026, 11, 15, 9, 0),
    ),
    ...Array.from({ length: 12 }, (_, index) =>
      settled(
        chat(`old-${index}`, `Old thread ${index}`, "reviewdesk", (3 + index) * DAY),
        (3 + index) * DAY,
      ),
    ),
  ],
  records: [
    record("shepherd", { step: "2 approvals left", usd: 5.7, gate: true }),
    record("wdocs", {
      waitingOn: { kind: "background-work", label: "Waiting on GitLab review", since: iso(90) },
    }),
  ],
};

it.each<[string, ReadonlyArray<SidebarProfile>, boolean]>([
  ["no workspace is set up", [], false],
  ["workspaces are set up", [PERSONAL, WORK], true],
])(
  "tells the sidebar only what its rows show of a report when %s",
  async (_name, profiles, told) => {
    const scene = await openScene(BACK, { profiles });
    await using _scene = scene.disposal;
    const changed = vi.fn();
    using watch = new DisposableStack();
    watch.defer(appAtomRegistry.subscribe(coordinatorRowsAtom, changed));

    await scene.report({
      ...snapshot(
        BACK.records.map((entry) => ({ ...entry, title: "Renamed", lastHeardAt: iso(-1) })),
      ),
      generatedAt: iso(-1),
    });
    expect(changed).not.toHaveBeenCalled();

    await scene.report({
      ...snapshot(
        BACK.records.map((entry) =>
          entry.threadId === plant.id ? record("plant", forPerson("Keep the check?", 1)) : entry,
        ),
      ),
      generatedAt: iso(-2),
    });
    expect(changed).toHaveBeenCalledTimes(told ? 1 : 0);
  },
);

const askingLaptopCoordinator = asks(laptopCoordinator, ["Restart the laptop?", 40]);
const stayingRows = () => rowElements().filter((element) => !element.closest("[inert]"));
const expectRowKeys = (keys: ReadonlyArray<string>) =>
  vi.waitFor(() =>
    expect(stayingRows().map((element) => element.dataset.sidebarRow)).toEqual(keys),
  );
/** Until a login names its coordinator, that thread is listed like any other. */
const coordinatorsNamed = () =>
  vi.waitFor(() => expect(appAtomRegistry.get(coordinatorThreadIdsAtom).size).toBe(2));

it.each([
  {
    state: "a failed feed",
    error: new CoordinatorError({ reason: "store_failed", detail: "The store failed." }),
  },
  {
    state: "lost permission",
    error: new EnvironmentAuthorizationError({
      message: "Needs the read scope.",
      requiredScope: "orchestration:read",
    }),
  },
])("lists and counts asking coordinators nobody chose, also on $state", async ({ error }) => {
  const scene = await openScene(
    { threads: [coordinator, spendChat], records: [] },
    {
      profiles: [{ ...PERSONAL, coordinatorEnvironmentId: null }, WORK],
      macbook: [askingLaptopCoordinator],
      macbookHostsCoordinator: true,
      tile: "none",
    },
  );
  await using _scene = scene.disposal;
  const rows = [
    `${MACBOOK}:coordinator`,
    `${ENVIRONMENT_ID}:coordinator`,
    `${ENVIRONMENT_ID}:spend`,
  ];
  await coordinatorsNamed();
  await expectRowKeys(rows);
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();

  scene.failFeed(error);
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(coordinatorRowsAtom).readableLogins.size).toBe(0),
  );
  await expectRowKeys(rows);
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();
});

it.each([
  {
    state: "asks",
    laptop: askingLaptopCoordinator,
    rows: ["coordinator", `${MACBOOK}:coordinator`, `${ENVIRONMENT_ID}:spend`],
    count: "Personal, 2 waiting",
  },
  {
    state: "needs nothing",
    laptop: laptopCoordinator,
    rows: ["coordinator", `${ENVIRONMENT_ID}:spend`],
    count: "Personal, 1 waiting",
  },
])(
  "keeps one row for each coordinator when a second one $state",
  async ({ laptop, rows, count }) => {
    const scene = await openScene(
      { threads: [coordinator, spendChat], records: [record("coordinator", { gate: true })] },
      { macbook: [laptop], macbookHostsCoordinator: true },
    );
    await using _scene = scene.disposal;
    await coordinatorsNamed();
    await expectRowKeys(rows);
    await expect.element(workspace(count)).toBeVisible();
    expect(askOn(tile())).toBe("question");
  },
);

it.each(WIDTHS)("Work, its contact lost, at $width px", async ({ width }) => {
  const failedDriver = driver("older", "Fix the notifier build", "reviewdesk", 72);
  const failedRecord = { ...record("older", {}), health: "failed" } as const;
  const work = {
    threads: [...WORK_SCENE.threads, failedDriver],
    records: [...WORK_SCENE.records, failedRecord],
  };
  const scene = await openScene(work, {
    width,
    path: `/${ENVIRONMENT_ID}/copy`,
    openShelves: ["snoozed"],
    profiles: [
      { ...WORK, environmentIds: [ENVIRONMENT_ID], coordinatorEnvironmentId: ENVIRONMENT_ID },
      { ...PERSONAL, environmentIds: [MACBOOK], coordinatorEnvironmentId: null },
    ],
  });
  await using _scene = scene.disposal;
  const rows = ["coordinator", "copy", "wdocs", "shelf:snoozed", "shelf:settled"];
  await expectRows(rows);
  await button("2 drivers").click();
  const expanded = ["coordinator", "older", "shepherd", ...rows.slice(1)];
  await expectRows(expanded);
  expect(rowWords("older")).toContain("Run failed");
  expect(pills(row("shepherd"))).toEqual(["Gate"]);
  // 12:03 in the viewer's time zone.
  vi.setSystemTime(NOW - 47 * MINUTE);
  using connection = await dropConnection();
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    connection.restore();
    await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  });
  const time = formatDayAwareTimestamp(
    iso(47),
    DEFAULT_CLIENT_SETTINGS.timestampFormat,
    NOW - 47 * MINUTE,
  );
  await expect.element(workspace(`Work, last heard ${time}`)).toBeVisible();
  await vi.waitFor(() => expect(tile()!.dataset.coordinatorRow).toBe("lost"));
  await expectRows(expanded);
  expect(words(tile())?.slice(0, 2)).toEqual(["Coordinator", "2 drivers"]);
  expect(rowWords("older")).not.toContain("Run failed");
  for (const id of ["older", "shepherd"]) expect(pills(row(id))).toEqual([]);
  expect(rowWords("copy")).toContain("Notifier copy review");
  const copyRow = () => page.elementLocator(row("copy"));
  await vi.waitFor(() => expect(rowWords("copy")).toContain(time));
  await expect.element(copyRow()).toHaveAccessibleDescription(`as of ${time}`);
  expect(document.querySelector("[data-snooze-blocker]")?.textContent).toBe(
    "Waiting on GitLab review",
  );
  expect(rowWords("shelf:settled")).toEqual(["Settled", "12"]);

  connection.restore();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() => expect(tile()!.dataset.coordinatorRow).toBe("live"));
  await expect.element(workspace("Work")).toBeVisible();
  await vi.waitFor(() => expect(rowWords("copy")).not.toContain(time));
  await expect.element(copyRow()).not.toHaveAccessibleDescription(`as of ${time}`);
  scene.publish({
    threads: work.threads.map((thread) =>
      thread.id === shepherd.id ? asks(shepherd, ["Post it to the channel?", 1]) : thread,
    ),
    records: [failedRecord, record("shepherd", forPerson("Post it to the channel?", 1))],
  });
  await expect.element(workspace("Work")).toBeVisible();
  await vi.waitFor(() => expect(askOn(row("shepherd"))).toBe("question"));
  await expectRows(expanded);
});

const filler = Array.from({ length: 20 }, (_, index) =>
  chat(`filler-${index}`, `Filler ${index}`, "homelab", (3 + index) * DAY),
);

const topOf = (id: string) => row(id).getBoundingClientRect().top;

it("workspaces keep their switcher, coordinator, waiting rows and docked shelves", async () => {
  const scene = await openScene({ ...BACK, threads: [...BACK.threads, ...filler] });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", ...QUIET, ...filler.map(({ id }) => id), ...SHELVES]);
  const held = ["coordinator", ...SHELVES];
  const tops = held.map(topOf);
  viewport().scrollTop = 700;
  await vi.waitFor(() => expect(viewport().scrollTop).toBe(700));
  expect(held.map(topOf)).toEqual(tops);
  for (const id of held) await expect.element(row(id)).toBeInViewport();
  await expect.element(row("spend")).not.toBeInViewport();
  // The list ends where the first shelf starts, so no row runs behind the shelves.
  expect(viewport().getBoundingClientRect().bottom).toBeLessThanOrEqual(topOf("shelf:working"));
  await expect.element(workspace("Personal, 3 waiting")).toBeInViewport();

  // Going back up, no row the keyboard reaches stops behind the pinned tile.
  row("filler-6").focus();
  const tileBottom = tile()!.getBoundingClientRect().bottom;
  for (const id of ["filler-5", "filler-4", "filler-3", "filler-2", "filler-1", "filler-0"]) {
    await userEvent.keyboard("{ArrowUp}");
    expect(idOf(document.activeElement)).toBe(id);
    expect(topOf(id)).toBeGreaterThanOrEqual(tileBottom);
  }
});

it("counts exactly the rows that ask, with everything folded", async () => {
  const approval = withShell(chat("deploy", "Deploy homelab", "homelab", 5), {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("deploy-approval"),
      kind: "command",
      createdAt: at(5),
    },
  });
  const failed = withShell(chat("broken", "Broken nightly", "homelab", 9), {
    status: "failed",
    lastVisitedAt: at(20),
  });
  const scene = await openScene(
    { ...BACK, threads: [...BACK.threads, approval, failed] },
    { macbook: [asks(router, ["Which channel?", 40])] },
  );
  await using _scene = scene.disposal;
  // The coordinator, the three ordinary chats and two folded drivers ask.
  await vi.waitFor(() =>
    expect(listed().slice(0, 5)).toEqual(["coordinator", "router", "broken", "deploy", "spend"]),
  );
  await expect.element(workspace("Personal, 6 waiting")).toBeVisible();
});

it("shows a running coordinator with no drivers or question on one line", async () => {
  const scene = await openScene(
    {
      threads: [running(chat("coordinator", "Coordinator", "rucode", 2)), spendChat],
      records: [
        {
          ...record("coordinator", {}),
          status: fact({ threadStatus: "running", update: null, needs: "nothing" as const }),
        },
      ],
    },
    { macbook: [] },
  );
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "spend"]);
  expect(words(tile())).toEqual(["Coordinator"]);
  expect(tile()?.querySelector("button")).toBeNull();
});

it.each(WIDTHS)(
  "reads Waiting while a driver works, unless one needs the person, at $width px",
  async ({ width }) => {
    const idle = chat("coordinator", "Coordinator", "cc-plugins", 2, { lastVisitedAt: at(20) });
    const scene = await openScene(
      { threads: [idle, running(groups), plant, spendChat], records: [groupsRecord, plantRecord] },
      { width },
    );
    await using _scene = scene.disposal;
    await vi.waitFor(() => expect(words(tile())).toEqual(["Coordinator", "Waiting"]));
    await expect.element(row("coordinator")).toHaveAccessibleDescription("Waiting");
    const height = tile()!.offsetHeight;
    const fold = button("2 drivers");
    await fold.click();
    await expect.element(fold).toHaveAttribute("aria-expanded", "true");
    expect(words(tile())).toEqual(["Coordinator", "Waiting"]);

    scene.publish({
      threads: [idle, running(groups), asks(plant, ["Install it now?", 3]), spendChat],
      records: [groupsRecord, record("plant", forPerson("Install it now?", 3))],
    });
    await vi.waitFor(() => expect(words(tile())).toEqual(["Coordinator", "2 drivers"]));
    await fold.click();
    await expect
      .element(page.elementLocator(tile()!).getByRole("img", { name: "Waiting on you" }))
      .toBeVisible();

    scene.publish({
      threads: [idle, running(groups), plant, spendChat],
      records: [groupsRecord, plantRecord],
    });
    await vi.waitFor(() => expect(words(tile())).toEqual(["Coordinator", "Waiting"]));

    scene.publish({ threads: [idle, groups, plant, spendChat], records: [] });
    await vi.waitFor(() => expect(words(tile())).toEqual(["Coordinator", "2 drivers"]));
    expect(tile()!.offsetHeight).toBe(height);
  },
);

it("says when a snoozed thread wakes, what it waits on, and what was proven finished today", async () => {
  const merged = finished("allow", "Livecheck allow-list", 60);
  const aside = settled(chat("aside", "Try a new font", "rucode", 70), 70);
  const scene = await openScene(
    {
      ...BACK,
      threads: [...BACK.threads.filter(({ id }) => id !== merged.id), merged, aside],
    },
    { openShelves: ["snoozed", "settled"], height: 1400 },
  );
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(rowWords("docs")).toEqual(["Livecheck docs pass", "6h"]));
  expect(rowWords("plan")).toEqual(["Plan airspace scheduler", "21h"]);
  expect(
    [...document.querySelectorAll("[data-snooze-blocker]")].map((blocker) => blocker.textContent),
  ).toEqual(["Waiting on GitHub review"]);

  const settledList = row("allow").closest("ul")!;
  expect(
    [...settledList.children]
      .slice(0, 6)
      .map((item) => idOf(item.querySelector("[data-sidebar-row]")) ?? item.textContent),
  ).toEqual(["Today", "allow", "Put away today", "aside", "Earlier", "release"]);
  expect(rowWords("settled:more")).toEqual(["Show 25 more"]);
  await userEvent.click(row("settled:more"));
  await vi.waitFor(() => expect(rowWords("settled:more")).toEqual(["Show 17 more"]));
});

it("draws the shelves after the quiet rows where a short window cannot dock them", async () => {
  const scene = await openScene(BACK, { height: 420 });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
  await vi.waitFor(() => expect(viewport().contains(row("shelf:settled"))).toBe(true));
  await expect.element(row("shelf:settled")).not.toBeInViewport();
  row("coordinator").focus();
  await userEvent.keyboard("{End}");
  expect(idOf(document.activeElement)).toBe("shelf:settled");
  await expect.element(row("shelf:settled")).toBeInViewport();

  await page.viewport(1400, 900);
  await vi.waitFor(() => expect(viewport().contains(row("shelf:settled"))).toBe(false));
});

it("leaves the quiet rows and the scroll position alone when background work arrives", async () => {
  const threads = [...BACK.threads, ...filler];
  const scene = await openScene({ ...BACK, threads });
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(listed()).toContain("filler-19"));
  const before = listed();
  viewport().scrollTop = 700;
  await vi.waitFor(() => expect(viewport().scrollTop).toBe(700));
  await vi.waitFor(() => expect(row("filler-8").closest("li")!.getAnimations()).toEqual([]));
  const top = topOf("filler-8");

  // The agent, not the person, was last heard from, in the oldest thread of the list.
  const busy = chat("filler-19", "Filler 19, answered", "homelab", 22 * DAY, {
    updatedAt: at(0),
    latestRunStartedAt: at(1),
    latestRunCompletedAt: at(0),
  });
  scene.publish({
    ...BACK,
    threads: threads.map((thread) => (thread.id === busy.id ? busy : thread)),
  });
  await vi.waitFor(() => expect(rowWords("filler-19")).toContain("Filler 19, answered"));
  expect(listed()).toEqual(before);
  expect(viewport().scrollTop).toBe(700);
  expect(topOf("filler-8")).toBe(top);
});

it.each([
  {
    place: "a project folder",
    row: "sidebar-row-folder",
    group: undefined,
    options: { clientSettings: { boringSidebarEnabled: true } },
  },
  {
    place: "a thread group",
    row: "sidebar-row-outline",
    group: { id: "parts", name: "Parts" },
    options: { settings: { threadGroupsEnabled: true } },
  },
])("labels a driver inside $place without the coordinator", async ({ row, group, options }) => {
  const threads = group
    ? BACK.threads.map((thread) =>
        thread.id === groups.id || thread.id === plant.id ? withShell(thread, { group }) : thread,
      )
    : BACK.threads;
  const scene = await openScene({ ...BACK, threads }, options);
  await using _scene = scene.disposal;
  scene.failFeed(
    new EnvironmentAuthorizationError({
      message: "Needs the read scope.",
      requiredScope: "orchestration:read",
    }),
  );
  await vi.waitFor(() => {
    for (const { id } of [groups, plant]) {
      const element = rowElements().find(
        (candidate) => idOf(candidate) === id && !candidate.closest("[inert]"),
      );
      expect(element?.getAttribute("data-testid")).toBe(row);
      expect(words(element)).toContain("Driver");
    }
  });
});

it("keeps the folders for quiet threads in project-folder mode", async () => {
  const scene = await openScene(BACK, { clientSettings: { boringSidebarEnabled: true } });
  await using _scene = scene.disposal;
  const inFolders = () => {
    const folders: Record<string, Array<string | undefined>> = {};
    let open: string | null = null;
    for (const element of rowElements()) {
      const id = idOf(element);
      if (id?.startsWith("folder:")) folders[(open = words(element)![0]!)] = [];
      else if (id?.startsWith("shelf:")) open = null;
      else if (open !== null) folders[open]!.push(id);
    }
    return folders;
  };
  await vi.waitFor(() =>
    expect(inFolders()).toEqual({
      "cc-plugins": ["spend", "probe"],
      rucode: ["sort"],
      "MacBook · biruk": ["router"],
    }),
  );
  expect(listed()[0]).toBe("coordinator");
  expect(listed().slice(-3)).toEqual(SHELVES);
  await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
});

it("keeps a group's heading for its quiet members and lifts out the one that asks", async () => {
  const group = { id: "probes", name: "Probe work" };
  const scene = await openScene(
    {
      ...BACK,
      threads: [
        ...BACK.threads.filter(({ id }) => id !== probe.id && id !== sort.id),
        withShell(probe, { group }),
        withShell(sort, { group }),
        asks(chat("asker", "Probe budget", "cc-plugins", 6, { group }), ["Raise the budget?", 6]),
      ],
    },
    { settings: { threadGroupsEnabled: true } },
  );
  await using _scene = scene.disposal;
  await expectRows([
    "coordinator",
    "asker",
    "spend",
    "group:active:probes",
    "probe",
    "sort",
    "router",
    ...SHELVES,
  ]);
});
