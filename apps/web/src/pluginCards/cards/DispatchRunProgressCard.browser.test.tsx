import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatchRunChild,
  DispatchRunProgressCardData,
  PluginCard,
} from "@t3tools/contracts/pluginCards";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { useNowMinute } from "~/hooks/useNowMinute";
import { render } from "../../../test/render";
import { DispatchRunProgressCard } from "./DispatchRunProgressCard";
import { DispatchVerifyCard } from "./DispatchVerifyCard";

vi.mock("~/hooks/useNowMinute", { spy: true });

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const threadRef = { environmentId, threadId };
const STARTED = "2026-12-05T09:55:00.000Z";
const AT_TEN = "2026-12-05T10:00";

type RunCard = Extract<PluginCard, { kind: "dispatch.runProgress" }>;

const child = (overrides: Partial<DispatchRunChild> = {}): DispatchRunChild => ({
  id: "c1",
  phase: "1",
  attempt: 1,
  role: "executor",
  engine: "claude",
  model: "claude-opus-4-7",
  state: "running",
  startedAt: STARTED,
  settledAt: null,
  costUsd: 1.5,
  activity: null,
  turns: null,
  transcriptPath: null,
  ...overrides,
});

const runCard = (
  children: ReadonlyArray<DispatchRunChild> | undefined,
  data: Partial<DispatchRunProgressCardData> = {},
): RunCard => ({
  id: "dispatch.runProgress:run-1",
  threadId,
  kind: "dispatch.runProgress",
  placement: { type: "time", at: STARTED },
  updatedAt: STARTED,
  actions: [],
  data: {
    runId: "run-1",
    dir: "/work/initiative",
    part: "part-a",
    wave: 1,
    initiative: null,
    spec: "spec.md",
    outcome: "running",
    reason: null,
    phases: [
      { id: "1", name: "Plan", state: "running", attempt: null },
      { id: "2", name: "Build", state: "pending", attempt: null },
    ],
    phasesTotal: 2,
    startedAt: STARTED,
    settledAt: null,
    costUsd: null,
    ...(children === undefined ? {} : { children }),
    ...data,
  },
});

const element = (card: RunCard) => (
  <DispatchRunProgressCard card={card} environmentId={environmentId} threadRef={threadRef} />
);

const setup = (minute = AT_TEN) => vi.mocked(useNowMinute).mockReturnValue(minute);

const rows = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-run-child]"),
];

it("uses the loop in place of the ordinary run progress and its abort reason", async () => {
  setup();
  const reason = "The run stopped after its second review";
  await using screen = await render(
    element(
      runCard([child()], {
        outcome: "aborted",
        reason,
        fixLoop: {
          state: "working",
          step: 3,
          stepsTotal: 7,
          title: "Ticket page",
          faults: [
            {
              taskId: "ticket",
              task: "Ticket page",
              text: "Closing a ticket leaves the wrong page open",
              tries: [{ number: 1, state: "fixing", startedAt: STARTED, endedAt: null }],
            },
          ],
          startedAt: STARTED,
          endedAt: null,
          gateFailedAt: null,
          asked: null,
        },
      }),
    ),
  );
  await expect.element(screen.getByText("Step 3 of 7", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Ticket page", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Try 1, fixing now · 5 min")).toBeVisible();
  expect(rows(screen.container)).toHaveLength(0);
  expect(screen.container.textContent).not.toMatch(/Plan|Build|Aborted/);
  expect(screen.getByText(reason, { exact: true }).elements()).toEqual([]);
});

describe("DispatchRunProgressCard children", () => {
  it("draws each child under its own phase, in the order given", async () => {
    setup();
    await using screen = await render(
      element(
        runCard([
          child({ id: "b", phase: "2" }),
          child({ id: "a", phase: "1" }),
          child({ id: "c", phase: "1", role: "reviewer" }),
        ]),
      ),
      { router: false }, // The card reads no route state.
    );
    const sequence = [
      ...screen.container.querySelectorAll<HTMLElement>(
        "[data-plugin-step-state],[data-run-child]",
      ),
    ].map((node) => node.dataset.runChild ?? node.textContent?.trim().split(/\s/)[0]);
    expect(sequence).toEqual(["Plan", "a", "c", "Build", "b"]);
  });

  it("shows only the role and elapsed time of a running child, not its model or cost", async () => {
    setup();
    await using screen = await render(element(runCard([child()])), { router: false });
    const row = rows(screen.container)[0];
    expect(row?.textContent).toBe("Executor5m");
  });

  it("advances a running child's elapsed time with the minute and stops a settled one", async () => {
    setup();
    await using screen = await render(
      element(
        runCard([
          child({ id: "live" }),
          child({
            id: "done",
            state: "done",
            startedAt: "2026-12-05T09:00:00.000Z",
            settledAt: "2026-12-05T09:12:30.000Z",
          }),
        ]),
      ),
      { router: false }, // The card reads no route state.
    );
    const text = (id: string) =>
      screen.container.querySelector(`[data-run-child="${id}"]`)?.textContent ?? "";
    expect(text("live")).toContain("5m");
    expect(text("done")).toContain("12m");

    setup("2026-12-05T10:01");
    await screen.rerender(
      element(
        runCard([
          child({ id: "live" }),
          child({
            id: "done",
            state: "done",
            startedAt: "2026-12-05T09:00:00.000Z",
            settledAt: "2026-12-05T09:12:30.000Z",
          }),
        ]),
      ),
    );
    expect(text("live")).toContain("6m");
    expect(text("done")).toContain("12m");
  });

  it.each([
    ["running", "Running", "bg-info"],
    ["failed", "Failed", "bg-destructive"],
    ["stale", "Not responding", "bg-warning"],
    ["done", "Done", "bg-muted-foreground/40"],
  ] as const)("marks a %s child with a %s dot in the %s tone", async (state, label, className) => {
    setup();
    await using screen = await render(
      element(runCard([child({ state, settledAt: state === "running" ? null : STARTED })])),
      { router: false }, // The card reads no route state.
    );
    const dot = screen.container.querySelector<HTMLElement>(`[data-run-child] [role="img"]`);
    expect(dot?.getAttribute("aria-label")).toBe(label);
    expect(dot?.className).toContain(className);
  });

  it("copies the transcript path and says Copied", async () => {
    setup();
    await using screen = await render(
      element(runCard([child({ transcriptPath: "/work/initiative/.dp/c1.jsonl" })])),
      { router: false }, // The card reads no route state.
    );
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await screen.getByRole("button", { name: "Copy path" }).click();
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith("/work/initiative/.dp/c1.jsonl"));
    expect(write).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  });

  it("offers no copy button without a transcript path", async () => {
    setup();
    await using screen = await render(element(runCard([child({ transcriptPath: null })])), {
      router: false, // The card reads no route state.
    });
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("holds the last activity and turn count in a tooltip, not in the row", async () => {
    setup();
    await using screen = await render(
      element(runCard([child({ activity: "Running the type check", turns: 7 })])),
      { router: false }, // The card reads no route state.
    );
    const row = rows(screen.container)[0];
    if (row === undefined) throw new Error("no child row rendered");
    expect(row.textContent).not.toContain("Running the type check");
    expect(row.textContent).not.toContain("7 turns");
    await userEvent.hover(row);
    const tooltip = page.getByRole("tooltip", { includeHidden: true });
    await expect.element(tooltip.getByText("Running the type check")).toBeVisible();
    await expect.element(tooltip.getByText("7 turns")).toBeVisible();
  });

  it("renders a card with no children list, and a phase with none, as phase steps alone", async () => {
    setup();
    await using bare = await render(element(runCard(undefined)), { router: false }); // The card reads no route state.
    expect(rows(bare.container)).toHaveLength(0);
    expect(bare.container.querySelectorAll("[data-plugin-step-state]")).toHaveLength(2);

    await using empty = await render(element(runCard([])), { router: false }); // The card reads no route state.
    expect(rows(empty.container)).toHaveLength(0);
    expect(empty.container.querySelectorAll("[data-plugin-step-state]")).toHaveLength(2);
  });

  it("leaves out unknown values without a placeholder and still shows the row", async () => {
    setup();
    await using screen = await render(
      element(runCard([child({ engine: null, model: null, startedAt: null, costUsd: null })])),
      { router: false }, // The card reads no route state.
    );
    const row = rows(screen.container)[0];
    expect(row?.textContent).toBe("Executor");
    expect(row?.querySelector("svg, img")).toBeNull();
  });

  it("keeps each of six children on one line in a narrow card", async () => {
    setup();
    const container = document.createElement("div");
    container.style.width = "260px";
    const many = Array.from({ length: 6 }, (_, index) =>
      child({
        id: `c${index}`,
        model: "claude-opus-4-7-with-an-extremely-long-model-name",
        costUsd: 12.5,
        transcriptPath: "/work/initiative/.dp/transcript.jsonl",
      }),
    );
    await using screen = await render(element(runCard(many)), { container, router: false }); // The card reads no route state.
    const found = rows(screen.container);
    expect(found).toHaveLength(6);
    for (const row of found) expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(28);
  });

  it("lists a phase's six newest children and counts the earlier ones", async () => {
    setup();
    const many = Array.from({ length: 9 }, (_, index) => child({ id: `c${index}` }));
    await using screen = await render(element(runCard(many)), { router: false }); // The card reads no route state.
    expect(rows(screen.container).map((row) => row.getAttribute("data-run-child"))).toEqual([
      "c3",
      "c4",
      "c5",
      "c6",
      "c7",
      "c8",
    ]);
    expect(screen.container.textContent).toContain("3 earlier agents");
  });

  it("shows the count the server left out in the earlier-agents row, above the phase's own rows", async () => {
    setup();
    const three = [child({ id: "c1" }), child({ id: "c2" }), child({ id: "c3" })];
    await using screen = await render(
      element(runCard(three, { childrenHidden: { "1": 4 } })),
      { router: false }, // The card reads no route state.
    );
    expect(rows(screen.container)).toHaveLength(3);
    expect(screen.container.textContent).toContain("4 earlier agents");
    expect(screen.container.textContent?.match(/earlier agents?/g)).toHaveLength(1);
  });

  it("adds the server's count to the children it cuts itself, per phase", async () => {
    setup();
    const eight = Array.from({ length: 8 }, (_, index) => child({ id: `c${index}` }));
    await using screen = await render(
      element(runCard(eight, { childrenHidden: { "1": 4, "2": 9 } })),
      { router: false }, // The card reads no route state.
    );
    expect(screen.container.textContent).toContain("6 earlier agents");
    expect(screen.container.textContent).toContain("9 earlier agents");
  });
});

it("keeps the check table inside a phone-wide card when a name or result has no spaces", async () => {
  await page.viewport(390, 844);
  const name = `integration_${"checkout_retries_".repeat(5)}`;
  await using screen = await render(
    <div style={{ width: 358 }}>
      <DispatchVerifyCard
        card={{
          id: "dispatch.verify:run-1",
          threadId,
          kind: "dispatch.verify",
          placement: { type: "time", at: STARTED },
          updatedAt: STARTED,
          actions: [],
          data: {
            task: "Ticket page",
            specPath: "/work/initiative/spec.md",
            dir: "/work/initiative",
            checks: [
              { name, state: "fail", summary: `sha256:${"9f2c4ab1".repeat(10)}` },
              { name: "typecheck", state: "pass", summary: "No errors" },
            ],
            revision: null,
          },
        }}
        environmentId={environmentId}
        threadRef={threadRef}
      />
    </div>,
  );
  const table = screen.getByRole("table").element();
  expect(table.getBoundingClientRect().right).toBeLessThanOrEqual(
    screen.container.firstElementChild!.getBoundingClientRect().right,
  );
  // A short name is not broken to make room for the long one.
  const short = screen.getByText("typecheck", { exact: true }).element();
  const lines = document.createRange();
  lines.selectNodeContents(short);
  expect(lines.getClientRects()).toHaveLength(1);
});
