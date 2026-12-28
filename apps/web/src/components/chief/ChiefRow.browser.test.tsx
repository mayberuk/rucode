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
      />,
    );

    await expect.element(page.getByText("Who turns on the spending limit?")).toBeVisible();
    await expect.element(page.getByText("9 things under way")).not.toBeInTheDocument();
    await expect.element(page.getByText("2", { exact: true })).toBeVisible();
  });

  it("has no number for a single question", async () => {
    await using _screen = await render(
      <ChiefRow line={null} text="Raise the limit?" count={1} active={false} onOpen={() => {}} />,
    );

    await expect
      .element(page.getByRole("button", { name: /^Chief/ }))
      .toHaveAccessibleName("Chief Raise the limit?");
  });

  it("opens from the keyboard and says when it is the page shown", async () => {
    const onOpen = vi.fn();
    await using _screen = await render(
      <ChiefRow line="Set up" text={null} count={null} active onOpen={onOpen} />,
    );
    const row = page.getByRole("button", { name: /Chief/ });

    await expect.element(row).toHaveAttribute("aria-current", "page");
    await expect.element(page.getByText("Set up")).toBeVisible();
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");

    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
