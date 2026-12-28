import { type ChiefDone, EnvironmentId } from "@t3tools/contracts";
import { RpcClientError } from "effect/rpc";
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
  ready: [],
  underWay: [],
  comingUp: [],
  done: [],
  stale: false,
  onOpenWork: () => {},
  onUndo: async () => {},
  onStart: () => {},
};

const openDone = () => userEvent.click(page.getByRole("button", { name: /^Done for you/ }));
const undoButton = () => page.getByRole("button", { name: "Undo: Did one" });

describe("ChiefPanel", () => {
  it("shows placeholder rows until the first snapshot settles", async () => {
    await using screen = await render(
      <ChiefPanel {...empty} ready={null} underWay={null} comingUp={null} done={null} />,
    );

    await expect.element(page.getByRole("status", { name: "Loading" })).toBeVisible();

    await screen.rerender(<ChiefPanel {...empty} />);
    await expect.element(page.getByRole("status", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("opens ready work, work under way and a put-off question", async () => {
    const onStart = vi.fn();
    const onOpenWork = vi.fn();
    await using _screen = await render(
      <ChiefPanel
        {...empty}
        onStart={onStart}
        onOpenWork={onOpenWork}
        ready={[{ key: "notes", title: "Notes can be edited" }]}
        underWay={[{ key: "fix", title: "Fix idle builds", now: "Finding the cause" }]}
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

    await userEvent.click(page.getByRole("button", { name: "Open Notes can be edited" }));
    await userEvent.click(page.getByRole("button", { name: /Fix idle builds/ }));
    await userEvent.click(page.getByRole("button", { name: "Answer now: Raise the limit?" }));

    expect(onStart.mock.calls).toEqual([["notes"], ["card-1"]]);
    expect(onOpenWork.mock.calls).toEqual([["fix"]]);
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
        <ChiefPanel {...empty} underWay={[{ key: "long", title, now: "Building part 3 of 8" }]} />
      </div>,
    );
    const name = page.getByText(title).element();
    const panel = screen.container.querySelector("section")!;

    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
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
      <ChiefPanel
        {...empty}
        stale
        asOf="2:31 PM"
        underWay={[{ key: "fix", title: "Fix idle builds", now: "Finding the cause" }]}
        done={[done("one")]}
      />,
    );
    await openDone();

    await expect.element(page.getByText("Fix idle builds")).toBeVisible();
    await expect.element(page.getByText("at 2:31 PM", { exact: true }).first()).toBeVisible();
    await expect.element(undoButton()).toBeDisabled();
  });
});
