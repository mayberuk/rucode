import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ChiefRow } from "./ChiefRow";

describe("ChiefRow", () => {
  it("shows the next question in place of the status line", async () => {
    await using _screen = await render(
      <ChiefRow
        line="9 things under way"
        text="Who turns on the spending limit?"
        count={2}
        active={false}
        onOpen={() => {}}
        onMenu={() => {}}
      />,
    );

    await expect.element(page.getByText("Who turns on the spending limit?")).toBeVisible();
    await expect.element(page.getByText("9 things under way")).not.toBeInTheDocument();
    await expect.element(page.getByText("2", { exact: true })).toBeVisible();
  });

  it("has no number for a single question", async () => {
    await using _screen = await render(
      <ChiefRow
        line={null}
        text="Raise the limit?"
        count={1}
        active={false}
        onOpen={() => {}}
        onMenu={() => {}}
      />,
    );

    await expect
      .element(page.getByRole("button", { name: /^Chief/ }))
      .toHaveAccessibleName("Chief Raise the limit?");
  });

  it("opens from the keyboard and says when it is the page shown", async () => {
    const onOpen = vi.fn();
    await using _screen = await render(
      <ChiefRow line="Set up" text={null} count={null} active onOpen={onOpen} onMenu={() => {}} />,
    );
    const row = page.getByRole("button", { name: /Chief/ });

    await expect.element(row).toHaveAttribute("aria-current", "page");
    await expect.element(page.getByText("Set up")).toBeVisible();
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it.each(["right-click", "touch hold"])("asks for its menu on %s", async (gesture) => {
    const onOpen = vi.fn();
    const onMenu = vi.fn();
    await using _screen = await render(
      <ChiefRow
        line="Set up"
        text={null}
        count={null}
        active={false}
        onOpen={onOpen}
        onMenu={onMenu}
      />,
    );
    const row = page.getByRole("button", { name: /^Chief/ });

    if (gesture === "right-click") await row.click({ button: "right" });
    else {
      const element = row.element();
      const touch = { bubbles: true, pointerType: "touch", pointerId: 7, isPrimary: true };
      element.dispatchEvent(new PointerEvent("pointerdown", { ...touch, button: 0 }));
      await expect.poll(() => onMenu.mock.calls.length).toBe(1);
      element.dispatchEvent(new PointerEvent("pointerup", { ...touch, button: 0 }));
      // The click a lifted finger leaves behind must not open the page under the menu.
      element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    }

    expect(onMenu).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });
});
