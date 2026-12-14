import "~/index.css";

import type { CoordinatorStage, StageValue } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render, type Screen } from "../../../test/render";
import type { ShownFact } from "./coordinatorView.logic";
import { StageTrack } from "./StageTrack";

const known = (
  stage: CoordinatorStage,
  step: string | null = null,
): ShownFact<StageValue> => ({
  kind: "known",
  value: { stage, step, stageSource: "dispatch" },
  observedAt: new Date().toISOString(),
});

const segments = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll<HTMLElement>("[data-fill]"), (segment) => [
    segment.dataset.fill,
    segment.dataset.tone,
  ]);

const row = (...fills: Array<readonly [string, string]>) => fills.map(([fill, tone]) => [fill, tone]);
const N = ["normal"] as const;

describe("StageTrack", () => {
  it("draws a building thread with the current segment second and a stage 2 of 6 label", async () => {
    await using screen = await render(
      <StageTrack stage={known("building", "wave 2 · 3 of 5 phases")} size="row" />,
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
      .element(page.getByRole("img", { name: "Building, wave 2 · 3 of 5 phases, stage 2 of 6" }))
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
      <StageTrack
        stage={{ kind: "unknown", since: new Date().toISOString(), source: "dispatch-feed" }}
        size="row"
      />,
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
      <StageTrack stage={known("testing", "wave 2 · 3 of 5 phases")} size="row" showStepOnHover />,
    );
    const description = page.getByText("Testing · wave 2 · 3 of 5 phases");

    await expect.element(description).toHaveStyle({ opacity: "0" });
    await page.getByRole("img", { name: /^Testing/ }).hover();
    await expect.element(description).toHaveStyle({ opacity: "1" });
    expect(screen.container.querySelectorAll("[data-stage-description]")).toHaveLength(1);
  });

  it("shows unknown since a time, and no stage name, beside an unknown track on hover", async () => {
    await using _screen = await render(
      <StageTrack
        stage={{ kind: "unknown", since: new Date().toISOString(), source: "dispatch-feed" }}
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
