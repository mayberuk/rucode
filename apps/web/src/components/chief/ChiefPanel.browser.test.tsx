import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChiefDone } from "@t3tools/contracts/chief";
import * as RpcClientError from "effect/rpc/RpcClientError";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { ComponentProps } from "react";

import "~/index.css";
import { render } from "../../../test/render";
import { ChiefPanel } from "./ChiefPanel";

const done = (id: string, extra: Partial<ChiefDone> = {}): ChiefDone => ({
  id,
  at: new Date(2026, 11, 24, 11).toISOString(),
  title: `Did ${id}`,
  why: "same results for less",
  from: null,
  to: null,
  environmentId: EnvironmentId.make("devbox"),
  undo: "available",
  ...extra,
});

type Props = ComponentProps<typeof ChiefPanel>;

const empty: Props = {
  questions: [],
  ready: [],
  more: [],
  underWay: [],
  notMoving: [],
  comingUp: [],
  done: [],
  stale: false,
  onOpenWork: () => {},
  onUndo: async () => {},
  onAnswerQuestion: () => {},
  onOpenReady: () => {},
  onAnswerReady: async () => {},
  onSayWhatIsWrong: () => undefined,
};

const report = { picture: null, reportedAt: "2026-12-28T10:00:00.000Z" };
const notes = {
  ...report,
  key: "notes",
  title: "Edit your notes",
  firstStep: "Choose Notes in the sidebar",
  how: "Choose Notes in the sidebar, open one and type. In a long chat, use Continue in a fresh chat above the message box.",
};
const fold = (name: string) => page.getByRole("button", { name: new RegExp(`^${name}`) });

const openDone = () => userEvent.click(page.getByRole("button", { name: /^Done for you/ }));
const undoButton = () => page.getByRole("button", { name: "Undo: Did one" });

describe("ChiefPanel", () => {
  it("shows placeholder rows until the first snapshot settles", async () => {
    await using screen = await render(
      <ChiefPanel
        {...empty}
        questions={null}
        ready={null}
        underWay={null}
        notMoving={null}
        comingUp={null}
        done={null}
      />,
    );

    await expect.element(page.getByRole("status", { name: "Loading" })).toBeVisible();

    await screen.rerender(<ChiefPanel {...empty} />);
    await expect.element(page.getByRole("status", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("puts waiting questions above ready work, and leaves out the heading without one", async () => {
    const onAnswerQuestion = vi.fn();
    await using screen = await render(
      <ChiefPanel
        {...empty}
        onAnswerQuestion={onAnswerQuestion}
        questions={[{ key: "card-1", title: "Raise the limit?" }]}
        ready={[notes]}
      />,
    );
    const headings = () =>
      page
        .getByRole("heading")
        .elements()
        .map((heading) => heading.textContent);

    expect(headings()).toEqual(["Waiting for your answer", "Ready to try"]);
    await userEvent.click(page.getByRole("button", { name: "Answer now: Raise the limit?" }));
    expect(onAnswerQuestion.mock.calls).toEqual([["card-1"]]);

    await screen.rerender(<ChiefPanel {...empty} ready={[notes]} />);
    expect(headings()).toEqual(["Ready to try"]);
  });

  it("opens ready work in place, one at a time, with one step and its answers", async () => {
    const onOpenReady = vi.fn();
    const onAnswerReady = vi.fn(async () => {});
    const other = {
      ...report,
      key: "old",
      title: "Older work",
      firstStep: null,
      how: "Open the board. In a long chat, press Continue.",
    };
    await using _screen = await render(
      <ChiefPanel
        {...empty}
        ready={[{ ...notes, triedMark: { notTried: "needs your Mac" } }]}
        more={[other]}
        onOpenReady={onOpenReady}
        onAnswerReady={onAnswerReady}
      />,
    );
    const row = page.getByRole("button", { name: /^Edit your notes/ });

    await expect.element(page.getByText(notes.firstStep, { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "It works" })).not.toBeInTheDocument();
    await expect.element(page.getByText(/needs your Mac/)).not.toBeInTheDocument();
    await userEvent.click(row);

    await expect.element(row).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("No agent could try it: needs your Mac")).toBeVisible();
    await expect.element(page.getByText(notes.firstStep, { exact: true })).toBeVisible();
    await expect.element(page.getByText(/long chat/)).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Open", exact: true }));
    expect(onOpenReady.mock.calls).toEqual([["notes"]]);

    await userEvent.click(page.getByRole("button", { name: "Not quite" }));
    await userEvent.fill(page.getByRole("textbox", { name: "What went wrong?" }), "It lost a line");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.element(page.getByRole("status")).toHaveTextContent("Not quite");

    await userEvent.click(fold("More to try"));
    await userEvent.click(page.getByRole("button", { name: "Older work" }));
    await expect.element(page.getByText("Open the board.", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/long chat/)).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "It works" }));
    expect(onAnswerReady.mock.calls).toEqual([
      ["notes", false, "It lost a line"],
      ["old", true, undefined],
    ]);
  });

  it("shows the picture and lets older work's whole test be read", async () => {
    const older = {
      ...report,
      key: "old",
      title: "Older work",
      firstStep: null,
      how: "Open the board. Then press Send.",
      picture: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    };
    await using _screen = await render(<ChiefPanel {...empty} ready={[older]} />);
    await userEvent.click(page.getByRole("button", { name: /^Older work/ }));
    await expect.element(page.getByRole("button", { name: "Look at the picture" })).toBeVisible();
    await expect.element(page.getByText(/press Send/)).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Show all steps" }));
    await expect.element(page.getByText(/press Send/)).toBeVisible();
  });

  it("asks again about a later report of work that was sent back", async () => {
    await using screen = await render(<ChiefPanel {...empty} ready={[notes]} />);
    await userEvent.click(page.getByRole("button", { name: /^Edit your notes/ }));
    await userEvent.click(page.getByRole("button", { name: "Not quite" }));
    await userEvent.fill(page.getByRole("textbox", { name: "What went wrong?" }), "Lost a line");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.element(page.getByRole("status")).toHaveTextContent("Not quite");

    const again = { ...notes, reportedAt: "2026-12-28T11:00:00.000Z" };
    await screen.rerender(<ChiefPanel {...empty} ready={[again]} />);
    await expect.element(page.getByRole("button", { name: "It works" })).toBeVisible();
  });

  it("dates kept values when only closed lines are left", async () => {
    await using _screen = await render(
      <ChiefPanel {...empty} stale asOf="2:31 PM" done={[done("one")]} />,
    );
    await expect.element(page.getByText("at 2:31 PM")).toBeVisible();
  });

  it("keeps the answers and offers another try when one is not sent", async () => {
    const onAnswerReady = vi
      .fn<Props["onAnswerReady"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    await using _screen = await render(
      <ChiefPanel {...empty} ready={[notes]} onAnswerReady={onAnswerReady} />,
    );
    await userEvent.click(page.getByRole("button", { name: /^Edit your notes/ }));

    await userEvent.click(page.getByRole("button", { name: "It works" }));
    await userEvent.click(page.getByRole("button", { name: "Try again" }));

    await expect.element(page.getByRole("status")).toHaveTextContent("It works");
    expect(onAnswerReady).toHaveBeenCalledTimes(2);
  });

  it("says what is wrong in the work's own chat when it can't be sent back from here", async () => {
    const sayWhatIsWrong = vi.fn();
    await using _screen = await render(
      <ChiefPanel {...empty} ready={[notes]} onSayWhatIsWrong={() => sayWhatIsWrong} />,
    );
    await userEvent.click(page.getByRole("button", { name: /^Edit your notes/ }));

    await userEvent.click(page.getByRole("button", { name: "Not quite" }));

    expect(sayWhatIsWrong).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();
  });

  it("keeps everything else closed behind a count until it is pressed", async () => {
    const onAnswerQuestion = vi.fn();
    const onOpenWork = vi.fn();
    await using _screen = await render(
      <ChiefPanel
        {...empty}
        onAnswerQuestion={onAnswerQuestion}
        onOpenWork={onOpenWork}
        underWay={[{ key: "fix", title: "Fix idle builds", state: "Building" }]}
        notMoving={[{ key: "stuck", title: "Move the logs", state: "Paused" }]}
        comingUp={[
          {
            id: "later",
            at: new Date(2026, 11, 24, 18).toISOString(),
            title: "Raise the limit?",
            kind: "question",
            cardId: "card-1",
            workspaceId: null,
          },
        ]}
      />,
    );
    await expect.element(page.getByText("Fix idle builds")).not.toBeInTheDocument();
    await expect.element(fold("Under way")).toHaveTextContent("Under way1");

    await userEvent.click(fold("Under way"));
    await userEvent.click(page.getByRole("button", { name: /Fix idle builds/ }));
    await userEvent.click(fold("Not moving"));
    await userEvent.click(page.getByRole("button", { name: /Move the logs/ }));
    await userEvent.click(fold("Coming up"));
    await userEvent.click(page.getByRole("button", { name: "Answer now: Raise the limit?" }));

    expect(onOpenWork.mock.calls).toEqual([["fix"], ["stuck"]]);
    expect(onAnswerQuestion.mock.calls).toEqual([["card-1"]]);
  });

  it("gives every coming-up title the same size and weight", async () => {
    const kinds = ["reminder", "question", "sign-in"] as const;
    await using _screen = await render(
      <ChiefPanel
        {...empty}
        comingUp={kinds.map((kind) => ({
          id: kind,
          at: new Date(2026, 11, 24, 18).toISOString(),
          title: `A ${kind}`,
          kind,
          cardId: null,
          workspaceId: null,
        }))}
      />,
    );
    await userEvent.click(fold("Coming up"));

    const styles = kinds.map((kind) => {
      const { fontSize, fontWeight, color } = getComputedStyle(
        page.getByText(`A ${kind}`).element(),
      );
      return `${fontSize} ${fontWeight} ${color}`;
    });
    expect(new Set(styles).size).toBe(1);
  });

  it("cuts a long driver name short without widening the panel", async () => {
    const title = "Rework the way the extension remembers every choice it has ever been given";
    await using screen = await render(
      <div style={{ width: 280 }}>
        <ChiefPanel {...empty} underWay={[{ key: "long", title, state: "Building" }]} />
      </div>,
    );
    await userEvent.click(fold("Under way"));
    const name = page.getByText(title).element();
    const panel = screen.container.querySelector<HTMLElement>("section")!;

    expect(name.scrollHeight).toBeGreaterThan(name.clientHeight);
    expect(panel.scrollWidth).toBeLessThanOrEqual(280);
  });

  it("shows eight done rows, then the earlier ones", async () => {
    const items = Array.from({ length: 10 }, (_, index) =>
      done(`row ${index}`, { at: new Date(2026, 11, 24, 11, index).toISOString() }),
    );
    await using screen = await render(<ChiefPanel {...empty} done={items} />);
    await openDone();

    const doneLabels = () =>
      [...screen.container.querySelectorAll("li button")].map((button) =>
        button.getAttribute("aria-label"),
      );
    const recent = [
      "Undo: Did row 9",
      "Undo: Did row 8",
      "Undo: Did row 7",
      "Undo: Did row 6",
      "Undo: Did row 5",
      "Undo: Did row 4",
      "Undo: Did row 3",
      "Undo: Did row 2",
    ];
    expect(doneLabels()).toEqual(recent);
    await userEvent.click(page.getByRole("button", { name: "Earlier" }));

    expect(doneLabels()).toEqual([...recent, "Undo: Did row 1", "Undo: Did row 0"]);
  });

  it("reads Undone for an undone row and gives no button to one that can't be undone", async () => {
    await using _screen = await render(
      <ChiefPanel
        {...empty}
        done={[done("one", { undo: "done" }), done("two", { undo: "none" })]}
      />,
    );
    await openDone();

    await expect.element(page.getByText("Undone", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
  });

  it("keeps the row and offers another try when an undo fails", async () => {
    const onUndo = vi
      .fn<Props["onUndo"]>()
      .mockRejectedValueOnce(new Error("The file has changed"))
      .mockResolvedValue(undefined);
    await using _screen = await render(
      <ChiefPanel {...empty} done={[done("one")]} onUndo={onUndo} />,
    );
    await openDone();

    await userEvent.click(undoButton());

    await expect.element(page.getByText("Not undone")).toBeVisible();
    await expect.element(page.getByText("Did one")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Try again: Did one" }));

    expect(onUndo.mock.calls).toEqual([["one"], ["one"]]);
    await expect.element(page.getByText("Not undone")).not.toBeInTheDocument();
  });

  it.each(["done", "available"] as const)(
    "follows the next %s snapshot when the connection drops during an undo",
    async (next) => {
      const lost = new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "socket closed",
          cause: new Error("socket closed"),
        }),
      });
      const onUndo = vi.fn(() => Promise.reject(lost));
      await using screen = await render(
        <ChiefPanel {...empty} done={[done("one")]} onUndo={onUndo} />,
      );
      await openDone();

      await userEvent.click(undoButton());

      await expect.element(undoButton()).toBeDisabled();
      await expect.element(page.getByText("Not undone")).not.toBeInTheDocument();
      await screen.rerender(
        <ChiefPanel {...empty} done={[done("one", { undo: next })]} onUndo={onUndo} />,
      );

      if (next === "done") {
        await expect.element(page.getByText("Undone", { exact: true })).toBeVisible();
        await expect.element(undoButton()).not.toBeInTheDocument();
      } else {
        await expect.element(undoButton()).toBeEnabled();
        await expect.element(page.getByText("Undone", { exact: true })).not.toBeInTheDocument();
      }
      expect(onUndo.mock.calls).toEqual([["one"]]);
    },
  );

  it("keeps the last values with their time and disables Undo while offline", async () => {
    await using _screen = await render(
      <ChiefPanel {...empty} stale asOf="2:31 PM" ready={[notes]} done={[done("one")]} />,
    );
    await openDone();

    await expect.element(page.getByText(notes.title)).toBeVisible();
    await expect.element(page.getByText("at 2:31 PM", { exact: true })).toBeVisible();
    await expect.element(undoButton()).toBeDisabled();
  });
});
