import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { ComponentProps } from "react";

import "~/index.css";
import { act, render } from "../../../test/render";
import { coarsePointer } from "../settings/accountPools/testkit/phone";
import { ChiefSetupOn } from "./ChiefSetup";
import type { SetupAccount, SetupChat } from "./chiefSetup.logic";

const claude: SetupAccount = {
  id: "claude:acme",
  name: null,
  product: "Claude",
  personal: false,
  providerInstanceId: "claude",
  capped: true,
  models: [
    { slug: "claude-first", name: "First" },
    { slug: "claude-second", name: "Second" },
  ],
};
const codex: SetupAccount = {
  id: "codex:acme",
  name: "Team Codex",
  product: "Codex",
  personal: false,
  providerInstanceId: "codex",
  capped: false,
  models: [
    { slug: "gpt-model", name: "GPT model" },
    { slug: "gpt-other", name: "GPT other" },
  ],
};
const chat = (id: string, name: string): SetupChat => ({
  id,
  name,
  model: "claude-second",
  instanceId: "claude",
  poolId: "claude:acme",
  pinned: false,
  watched: false,
});

const empty: ComponentProps<typeof ChiefSetupOn> = {
  chats: [],
  accounts: [claude, codex],
  onAdopt: async () => {},
  onCreate: async () => {},
};
const createButton = () => page.getByRole("button", { name: "Set up Chief" });
const change = () => page.getByRole("button", { name: "Change" });

describe("ChiefSetupOn", () => {
  it("shows the picked account and model on one line and the choices only on Change", async () => {
    await using _screen = await render(<ChiefSetupOn {...empty} />);

    await expect.element(page.getByText("Uses Work Claude, First")).toBeVisible();
    await expect.element(page.getByRole("radio")).not.toBeInTheDocument();
    await userEvent.click(change());

    const names = page
      .getByRole("radio")
      .elements()
      .map((radio) => radio.closest("label")?.textContent);
    expect(names).toEqual(["Work Claude", "Team CodexCan use more per reply"]);
  });

  it("sends the chosen account and model once, however often the button is pressed", async () => {
    const onCreate = vi.fn(() => new Promise<void>(() => {}));
    await using _screen = await render(<ChiefSetupOn {...empty} onCreate={onCreate} />);
    using _pointer = coarsePointer();
    await userEvent.click(change());
    await userEvent.click(page.getByRole("combobox", { name: "Model" }));
    const model = page.getByRole("option", { name: "Second" });
    await expect.element(model).toBeVisible();
    expect(model.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await userEvent.click(model);
    await expect.element(createButton()).toBeEnabled();
    const button = createButton().element() as HTMLButtonElement;

    await act(() => {
      button.click();
      button.click();
    });

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith({
      providerInstanceId: "claude",
      model: "claude-second",
    });
    await expect.element(createButton()).toBeDisabled();
  });

  it("shows the server's reason and keeps the choices when creating fails", async () => {
    const onCreate = vi.fn(async (input: { providerInstanceId: string; model: string }) => {
      expect(input).toEqual({ providerInstanceId: "codex", model: "gpt-other" });
      throw new Error("Chief already exists on devbox");
    });
    await using _screen = await render(<ChiefSetupOn {...empty} onCreate={onCreate} />);
    await userEvent.click(change());
    await userEvent.click(page.getByRole("radio", { name: /Codex/ }));
    await userEvent.click(page.getByRole("combobox", { name: "Model" }));
    await userEvent.click(page.getByRole("option", { name: "GPT other" }));

    await userEvent.click(createButton());

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Chief already exists on devbox");
    await expect.element(page.getByText("Uses Team Codex, GPT other")).toBeVisible();
    await expect.element(createButton()).toBeEnabled();
  });

  it("offers provider settings when no account can be used", async () => {
    await using _screen = await render(<ChiefSetupOn {...empty} accounts={[]} />);

    await expect
      .element(page.getByRole("link", { name: "Provider settings" }))
      .toHaveAttribute("href", "/settings/providers");
    await expect.element(createButton()).not.toBeInTheDocument();
  });

  it("continues the chat called Chief, whose account cannot be changed", async () => {
    const onAdopt = vi.fn(() => new Promise<void>(() => {}));
    await using _screen = await render(
      <ChiefSetupOn
        {...empty}
        chats={[chat("chief", "Chief"), chat("release", "Release plan")]}
        onAdopt={onAdopt}
      />,
    );

    await expect.element(page.getByText("Continues your chat “Chief”")).toBeVisible();
    await expect.element(page.getByText("Uses Work Claude, Second")).toBeVisible();
    expect(change().elements()).toHaveLength(1);
    await userEvent.click(page.getByRole("button", { name: "Continue with this chat" }));

    expect(onAdopt.mock.calls).toEqual([["chief"]]);
  });

  it("starts a new chat when none is called Chief, until another one is picked", async () => {
    const onAdopt = vi.fn(() => new Promise<void>(() => {}));
    const onCreate = vi.fn();
    await using _screen = await render(
      <ChiefSetupOn
        {...empty}
        chats={[chat("release", "Release plan"), chat("notes", "Notes")]}
        onAdopt={onAdopt}
        onCreate={onCreate}
      />,
    );
    await expect.element(page.getByText("Starts a new chat")).toBeVisible();
    await expect.element(createButton()).toBeEnabled();

    using _pointer = coarsePointer();
    await userEvent.click(change().first());
    await userEvent.click(page.getByRole("combobox", { name: "Chat" }));
    const option = page.getByRole("option", { name: "Release plan" });
    await expect.element(option).toBeVisible();
    expect(option.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await userEvent.click(option);
    await userEvent.click(page.getByRole("button", { name: "Continue with this chat" }));

    expect(onAdopt.mock.calls).toEqual([["release"]]);
    expect(onCreate).not.toHaveBeenCalled();
  });
});
