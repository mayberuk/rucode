import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { coarsePointer } from "../settings/accountPools/testkit/phone";
import { ChiefSetup } from "./ChiefSetup";

const providers = [
  {
    id: "codex",
    name: "Codex",
    enforcesLimits: false,
    models: [
      { slug: "gpt-model", name: "GPT model" },
      { slug: "gpt-other", name: "GPT other" },
    ],
  },
  {
    id: "claude",
    name: "Claude",
    enforcesLimits: true,
    models: [
      { slug: "claude-first", name: "Claude first" },
      { slug: "claude-second", name: "Claude second" },
    ],
  },
];

const chats = [
  { id: ThreadId.make("release"), name: "Release plan" },
  { id: ThreadId.make("notes"), name: "Notes" },
];

const createButton = () => page.getByRole("button", { name: "Set up Chief" });

describe("ChiefSetup", () => {
  it("lists Claude first and marks the others", async () => {
    await using screen = await render(
      <ChiefSetup chats={[]} onAdopt={vi.fn()} providers={providers} onCreate={vi.fn()} />,
    );

    const rows = [...screen.container.querySelectorAll("label")].map((row) => row.textContent);
    expect(rows).toEqual(["Claude", "CodexLimits not enforced"]);
  });

  it("sends the chosen provider and model once, however often the button is pressed", async () => {
    const onCreate = vi.fn(() => new Promise<void>(() => {}));
    await using _screen = await render(
      <ChiefSetup chats={[]} onAdopt={vi.fn()} providers={providers} onCreate={onCreate} />,
    );
    using _pointer = coarsePointer();
    await userEvent.click(page.getByRole("combobox", { name: "Model" }));
    const model = page.getByRole("option", { name: "Claude second" });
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
    await using _screen = await render(
      <ChiefSetup chats={[]} onAdopt={vi.fn()} providers={providers} onCreate={onCreate} />,
    );
    await userEvent.click(page.getByRole("radio", { name: /Codex/ }));
    await userEvent.click(page.getByRole("combobox", { name: "Model" }));
    await userEvent.click(page.getByRole("option", { name: "GPT other" }));

    await userEvent.click(createButton());

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Chief already exists on devbox");
    await expect.element(page.getByRole("radio", { name: /Codex/ })).toBeChecked();
    await expect
      .element(page.getByRole("combobox", { name: "Model" }))
      .toHaveTextContent("GPT other");
    await expect.element(createButton()).toBeEnabled();
  });

  it("offers provider settings when no provider is signed in", async () => {
    await using _screen = await render(
      <ChiefSetup chats={[]} onAdopt={vi.fn()} providers={[]} onCreate={vi.fn()} />,
    );

    await expect
      .element(page.getByRole("link", { name: "Provider settings" }))
      .toHaveAttribute("href", "/settings/providers");
    await expect.element(createButton()).not.toBeInTheDocument();
  });

  it("offers the existing chats first and makes none Chief until one is picked", async () => {
    const onAdopt = vi.fn(() => new Promise<void>(() => {}));
    const onCreate = vi.fn();
    await using _screen = await render(
      <ChiefSetup chats={chats} onAdopt={onAdopt} providers={providers} onCreate={onCreate} />,
    );
    const use = page.getByRole("button", { name: "Use this chat" });

    await expect.element(use).toBeDisabled();
    await expect.element(createButton()).not.toBeInTheDocument();
    using _pointer = coarsePointer();
    await userEvent.click(page.getByRole("combobox", { name: "Chat" }));
    const option = page.getByRole("option", { name: "Release plan" });
    await expect.element(option).toBeVisible();
    expect(option.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await userEvent.click(option);
    await userEvent.click(use);

    expect(onAdopt.mock.calls).toEqual([["release"]]);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("shows the provider and model choice only after a new chat is asked for", async () => {
    await using _screen = await render(
      <ChiefSetup chats={chats} onAdopt={vi.fn()} providers={providers} onCreate={vi.fn()} />,
    );
    await expect
      .element(page.getByRole("radiogroup", { name: "Provider" }))
      .not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Start a new chat" }));
    await expect.element(createButton()).toBeEnabled();

    await userEvent.click(page.getByRole("button", { name: "Use an existing chat" }));
    await expect.element(page.getByRole("combobox", { name: "Chat" })).toBeVisible();
    await expect.element(createButton()).not.toBeInTheDocument();
  });
});
