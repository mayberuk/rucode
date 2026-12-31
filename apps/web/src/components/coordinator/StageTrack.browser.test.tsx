import "~/index.css";

import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type CoordinatorSnapshot,
  type CoordinatorStage,
  type StageValue,
} from "@t3tools/contracts/coordinator";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { RegistryContext } from "@effect/atom-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render as renderAt, type Screen } from "../../../test/render";
import type { ShownFact } from "./coordinatorView.logic";
import { StageTrack } from "./StageTrack";
import { UnknownSince } from "./UnknownSince";
import { useCoordinatorFeed, useCoordinatorNow, type CoordinatorFeed } from "./useCoordinator";

const toServerClock = vi.hoisted(() => vi.fn());
vi.mock("@t3tools/client-runtime/clock", () => ({ toServerClock }));

const subscription = vi.hoisted(() => ({
  environmentId: "environment-failing",
  result: null as unknown as AsyncResult.AsyncResult<CoordinatorSnapshot, unknown>,
}));
vi.mock("../../rpc/coordinator", async () => {
  const { Atom: ReactiveAtom } = await import("effect/reactivity");
  return {
    coordinatorSnapshotAtomFamily: (request: unknown) => {
      expect(request).toEqual({ environmentId: subscription.environmentId, input: {} });
      return ReactiveAtom.make(() => subscription.result);
    },
  };
});

const AT = "2026-12-14T12:00:00.000Z";

// Pinned so day-aware timestamps do not read "yesterday at" once the real date passes the fixtures' day.
const render: typeof renderAt = (ui, options) => {
  vi.setSystemTime(new Date(AT));
  return renderAt(ui, options);
};

const known = (stage: CoordinatorStage, step: string | null = null): ShownFact<StageValue> => ({
  kind: "known",
  value: { stage, step, stageSource: "dispatch" },
  observedAt: AT,
});

const segments = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll<HTMLElement>("[data-fill]"), (segment) => [
    segment.dataset.fill,
    segment.dataset.tone,
  ]);

const row = (...fills: Array<readonly [string, string]>) =>
  fills.map(([fill, tone]) => [fill, tone]);
const N = ["normal"] as const;

describe("StageTrack", () => {
  it("draws a building thread with the current segment second and a stage 2 of 6 label", async () => {
    await using screen = await render(
      <StageTrack stage={known("building", "step 2 · 3 of 5 tasks")} size="row" />,
    );

    expect(segments(screen)).toEqual(
      row(
        ["past", "normal"],
        ["current", "normal"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
      ),
    );
    await expect
      .element(page.getByRole("img", { name: "Building, step 2 · 3 of 5 tasks, stage 2 of 6" }))
      .toBeVisible();
  });

  it("draws blocked with the first segment current and tinted warning", async () => {
    await using screen = await render(<StageTrack stage={known("blocked")} size="row" />);

    expect(segments(screen)).toEqual(
      row(
        ["current", "warning"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
      ),
    );
    await expect.element(page.getByRole("img", { name: "Blocked, stage 1 of 6" })).toBeVisible();
  });

  it("draws fixing with the testing segment current and tinted warning", async () => {
    await using screen = await render(<StageTrack stage={known("fixing")} size="row" />);

    expect(segments(screen)).toEqual(
      row(
        ["past", "normal"],
        ["past", "normal"],
        ["current", "warning"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
      ),
    );
    await expect.element(page.getByRole("img", { name: "Fixing, stage 3 of 6" })).toBeVisible();
  });

  it("draws paused with its first segment hollow", async () => {
    await using screen = await render(<StageTrack stage={known("paused")} size="row" />);

    expect(segments(screen)).toEqual(
      row(
        ["hollow", "normal"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
        ["future", "normal"],
      ),
    );
  });

  it("draws done with all six segments past", async () => {
    await using screen = await render(<StageTrack stage={known("done")} size="card" />);

    expect(segments(screen)).toEqual(Array.from({ length: 6 }, () => ["past", ...N]));
    await expect.element(page.getByRole("img", { name: "Done, stage 6 of 6" })).toBeVisible();
  });

  it("draws an unknown stage as six hollow segments labelled unknown since a time", async () => {
    await using screen = await render(
      <StageTrack stage={{ kind: "unknown", since: AT, source: "dispatch-feed" }} size="row" />,
    );

    expect(segments(screen)).toEqual(Array.from({ length: 6 }, () => ["hollow", ...N]));
    await expect
      .element(page.getByRole("img", { name: /^Stage unknown since \d{1,2}:\d{2}/ }))
      .toBeVisible();
  });

  it("makes the track focusable so keyboard users reach its label", async () => {
    await using _screen = await render(<StageTrack stage={known("testing")} size="row" />);

    const track = page.getByRole("img", { name: "Testing, stage 3 of 6" });
    await expect.element(track).toHaveAttribute("tabindex", "0");
  });

  it("fades in the stage name and step beside the track on hover", async () => {
    await using screen = await render(
      <StageTrack stage={known("testing", "step 2 · 3 of 5 tasks")} size="row" showStepOnHover />,
    );
    const description = page.getByText("Testing · step 2 · 3 of 5 tasks");

    await expect.element(description).toHaveStyle({ opacity: "0" });
    await page.getByRole("img", { name: /^Testing/ }).hover();
    await expect.element(description).toHaveStyle({ opacity: "1" });
    expect(screen.container.querySelectorAll("[data-stage-description]")).toHaveLength(1);
  });

  it("shows unknown since a time, and no stage name, beside an unknown track on hover", async () => {
    await using _screen = await render(
      <StageTrack
        stage={{ kind: "unknown", since: AT, source: "dispatch-feed" }}
        size="row"
        showStepOnHover
      />,
    );
    const description = page.getByText(/^unknown since \d{1,2}:\d{2}/);

    await page.getByRole("img", { name: /^Stage unknown/ }).hover();
    await expect.element(description).toHaveStyle({ opacity: "1" });
  });

  it("renders no description unless asked to", async () => {
    await using screen = await render(<StageTrack stage={known("testing")} size="row" />);

    expect(screen.container.querySelectorAll("[data-stage-description]")).toHaveLength(0);
  });
});

describe("useCoordinatorNow", () => {
  const SKEWED = EnvironmentId.make("environment-skewed");
  const ALIGNED = EnvironmentId.make("environment-aligned");
  const SKEW_MS = 120_000;

  it("reads the new environment's clock skew on the render that changes environmentId", async () => {
    toServerClock.mockImplementation((environmentId: string, clientMs: number) =>
      environmentId === SKEWED ? clientMs - SKEW_MS : clientMs,
    );
    const rendered: Array<{ environmentId: string; offsetMs: number }> = [];
    function Probe(props: { environmentId: EnvironmentId }) {
      const now = useCoordinatorNow(props.environmentId);
      rendered.push({ environmentId: props.environmentId, offsetMs: clientMs - now.getTime() });
      return <span>{props.environmentId}</span>;
    }
    const clientMs = Date.parse(AT);
    vi.setSystemTime(clientMs);

    try {
      await using screen = await render(<Probe environmentId={SKEWED} />);
      await screen.rerender(<Probe environmentId={ALIGNED} />);
    } finally {
      vi.useRealTimers();
    }

    const skewed = rendered.filter((entry) => entry.environmentId === SKEWED);
    const aligned = rendered.filter((entry) => entry.environmentId === ALIGNED);
    expect(skewed.length).toBeGreaterThan(0);
    expect(aligned.length).toBeGreaterThan(0);
    for (const entry of skewed) expect(entry.offsetMs).toBeGreaterThanOrEqual(SKEW_MS);
    for (const entry of aligned) expect(entry.offsetMs).toBeLessThan(SKEW_MS / 2);
  });
});

describe("useCoordinatorFeed", () => {
  const EMPTY_FACT = {
    value: null,
    source: "rucode-events",
    observedAt: AT,
    budgetSeconds: 60,
  } as const;
  const SNAPSHOT: CoordinatorSnapshot = {
    generatedAt: AT,
    coordinatorThreadId: ThreadId.make("thread-coordinator"),
    sources: [],
    threads: [],
    calls: {
      open: [],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou: 0, toReview: 0 },
    },
    rules: [],
    cacheWindow: EMPTY_FACT,
    nextBatchAt: null,
    pendingBatch: 0,
    watches: [],
    grant: [],
    standingOrders: [],
    host: EMPTY_FACT,
    spend: EMPTY_FACT,
    modelMix: EMPTY_FACT,
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: EMPTY_FACT,
  };

  it.each([
    [
      "not-configured",
      Cause.fail(new CoordinatorError({ reason: "not_configured", detail: "off" })),
    ],
    ["not-supported", Cause.die("Unknown request tag: coordinator.subscribe")],
    [
      "no-permission",
      Cause.fail(
        new EnvironmentAuthorizationError({
          message: "Needs the operate scope.",
          requiredScope: "orchestration:operate",
        }),
      ),
    ],
    [
      "failed",
      Cause.fail(new CoordinatorError({ reason: "store_failed", detail: "disk is full" })),
    ],
  ] as const)("refreshes the subscription on retry after %s", async (reason, cause) => {
    const environmentId = EnvironmentId.make(`environment-${reason}`);
    subscription.environmentId = environmentId;
    subscription.result = AsyncResult.failure<CoordinatorSnapshot, unknown>(cause);
    function Probe() {
      const feed = useCoordinatorFeed(environmentId);
      return feed.kind === "unavailable" || feed.kind === "failed" ? (
        <button type="button" onClick={feed.retry}>
          {feed.kind === "failed" ? "failed" : feed.reason}
        </button>
      ) : (
        <span>{feed.kind}</span>
      );
    }
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Probe />
      </RegistryContext.Provider>,
    );
    subscription.result = AsyncResult.success(SNAPSHOT);
    await screen.getByRole("button", { name: reason }).click();
    await expect.element(screen.getByText("lost")).toBeVisible();
  });
  it("reports failed with the error detail and a retry when the subscription fails after a snapshot", async () => {
    subscription.environmentId = "environment-failing";
    subscription.result = AsyncResult.failure(
      Cause.fail(new CoordinatorError({ reason: "store_failed", detail: "disk is full" })),
      { previousSuccess: Option.some(AsyncResult.success(SNAPSHOT)) },
    );
    let feed: CoordinatorFeed | null = null;
    function Probe() {
      feed = useCoordinatorFeed(EnvironmentId.make("environment-failing"));
      return null;
    }

    await using _screen = await render(<Probe />);

    expect(feed).toMatchObject({ kind: "failed", detail: expect.stringContaining("disk is full") });
    expect(feed).toHaveProperty("retry", expect.any(Function));
  });
});

describe("UnknownSince", () => {
  it("is reachable by Tab and shows the source and time on focus", async () => {
    await using screen = await render(<UnknownSince since={AT} source="dispatch-feed" />);

    await userEvent.tab();

    expect(document.activeElement).toBe(screen.container.querySelector("[data-unknown-since]"));
    await expect.element(page.getByText(/^No word from .+ since \d{1,2}:\d{2}/)).toBeVisible();
  });
});

it.each(["row", "card"] as const)(
  "sizes each %s segment and names the stage in the tooltip",
  async (size) => {
    await using screen = await render(<StageTrack stage={known("testing")} size={size} />);
    expect(
      Array.from(screen.container.querySelectorAll<HTMLElement>("[data-fill]"), (node) => [
        node.offsetWidth,
        node.offsetHeight,
      ]),
    ).toEqual([
      [10, 4],
      [10, 4],
      [10, 4],
      [10, 4],
      [10, 4],
      [10, 4],
    ]);
    await screen.getByRole("img", { name: /Testing/ }).hover();
    await expect
      .element(page.getByRole("tooltip", { includeHidden: true }))
      .toHaveTextContent("Testing");
  },
);
