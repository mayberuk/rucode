import { EnvironmentId, NodeId, PlanId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PlanCheckState } from "@t3tools/contracts/planCheck";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import * as plansRpc from "~/rpc/plans";
import * as entities from "~/state/entities";
import { ProposedPlanCard } from "./ProposedPlanCard";

const writeFile = vi.hoisted(() =>
  vi.fn<(request: unknown) => Promise<{ _tag: "Success"; value: { relativePath: string } }>>(),
);

vi.mock(import("~/rpc/plans"), { spy: true });
vi.mock(import("~/state/entities"), { spy: true });
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (() => true) as never,
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => writeFile) as never,
}));

it("collapses a long plan whose lines end in bare carriage returns", async () => {
  const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join("\r");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={plan}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(screen.getByText("Step 21")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand plan" }).click();
  await expect.element(screen.getByText("Step 21")).toBeVisible();
});

it("lays out a right-to-left plan title from the right so truncation keeps its opening words", async () => {
  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={"# خطة ترحيل قاعدة البيانات إلى الإصدار الجديد\n\n- الخطوة الأولى"}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("heading", { level: 3 })).toHaveAttribute("dir", "rtl");
});

const environmentId = EnvironmentId.make("environment-local");

const planCard = (estimate: PlanCheckState["estimate"]) => {
  const state: PlanCheckState = {
    threadId: ThreadId.make("thread-1"),
    planKey: "key",
    title: "Search",
    estimate,
    stale: false,
    check: { id: "", state: "none", startedAt: null, endedAt: null },
    start: { state: "idle", choices: [] },
  };
  return {
    state,
    ui: (
      <ProposedPlanCard
        planId={PlanId.make("plan")}
        planMarkdown={"# Search\n\n- Index the messages"}
        environmentId={environmentId}
        threadRef={{ environmentId, threadId: state.threadId }}
        cwd="/workspace"
        workspaceRoot="/workspace"
      />
    ),
  };
};

/** The chat's state, with the card's proposal as the one it is waiting on. */
const withPlanState = (state: PlanCheckState) => {
  const planId = PlanId.make("plan");
  const runId = RunId.make("run");
  vi.spyOn(entities, "useQuietThreadProjection").mockReturnValue({
    environmentId,
    projection: {
      plans: [
        {
          id: planId,
          threadId: state.threadId,
          runId,
          nodeId: NodeId.make("node"),
          kind: "proposed_plan",
          status: "active",
          markdown: "",
        },
      ],
      runs: [{ id: runId, ordinal: 1 }],
      visibleTurnItems: [{ item: { type: "proposed_plan", planId } }],
    },
  } as never);
  return vi
    .spyOn(plansRpc, "planCheckStateAtomFamily")
    .mockReturnValue(Atom.make(AsyncResult.success(state)) as never);
};

it("leads with hours and dollars when the plan has an estimate", async () => {
  const card = planCard({
    v: 1,
    type: "plan-estimate",
    likelyMinutes: 360,
    dollars: { low: 40, likely: 52, high: 90, basis: "history", samples: 4 },
  });
  using _plans = withPlanState(card.state);
  await using screen = await render(card.ui);

  await expect.element(screen.getByText("6 h")).toBeVisible();
  await expect.element(screen.getByText("$52")).toBeVisible();
  await expect.element(screen.getByText("Index the messages")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Plan actions" }).click();
  await page.getByRole("menuitem", { name: "Show plan text" }).click();
  await expect.element(screen.getByText("Index the messages")).toBeVisible();
});

it("stays as it is when the plan has no estimate", async () => {
  const card = planCard(null);
  using _plans = withPlanState(card.state);
  await using screen = await render(card.ui);

  await expect.element(screen.getByText("Index the messages")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start" })).not.toBeInTheDocument();
});
