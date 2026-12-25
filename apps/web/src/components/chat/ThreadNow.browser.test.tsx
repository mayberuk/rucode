import "~/index.css";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { InlineButton } from "../ui/button";
import { ThreadNow, type ThreadNowItem } from "./ThreadNow";

const QUESTION =
  "Keep the old notes table and migrate it lazily, or drop it now and backfill from the event log?";

const item = (overrides: Partial<ThreadNowItem> = {}): ThreadNowItem => ({
  id: "line",
  icon: <span />,
  title: QUESTION,
  actions: [
    <InlineButton key="keep">Keep it</InlineButton>,
    <InlineButton key="drop">Drop it</InlineButton>,
  ],
  ...overrides,
});

const view = (props: Partial<Parameters<typeof ThreadNow>[0]>) => (
  <ThreadNow attention={null} work={null} syncPhase={null} goal={null} {...props} />
);

const lines = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-thread-now-line]"),
];

describe("ThreadNow lines", () => {
  it("truncates each line to one", async () => {
    await using screen = await render(
      <div style={{ width: 280 }}>{view({ work: item(), goal: item() })}</div>,
    );

    for (const line of lines(screen.container)) {
      const title = [...line.children].find((child) => child.textContent === QUESTION)!;
      const style = getComputedStyle(title);
      expect(style.textOverflow).toBe("ellipsis");
      expect(style.whiteSpace).toBe("nowrap");
    }
  });
});

describe("ThreadNow announcements", () => {
  it("announces attention as an alert and leaves other lines unannounced", async () => {
    await using screen = await render(
      view({
        attention: item({ id: "attention" }),
        work: item({ id: "work" }),
        goal: item({ id: "goal" }),
      }),
    );

    expect(lines(screen.container).map((line) => line.getAttribute("role"))).toEqual([
      "alert",
      null,
      null,
    ]);
  });
});
