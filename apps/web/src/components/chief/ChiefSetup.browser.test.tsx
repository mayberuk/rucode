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

const createButton = () => page.getByRole("button", { name: "Set up Chief" });

describe("ChiefSetup", () => {
  it("lists Claude first and marks the others", async () => {
    await using screen = await render(<ChiefSetup providers={providers} onCreate={vi.fn()} />);

    const rows = [...screen.container.querySelectorAll("label")].map((row) => row.textContent);
    expect(rows).toEqual(["Claude", "CodexLimits not enforced"]);
  });

  it("sends the chosen provider and model once, however often the button is pressed", async () => {
    const onCreate = vi.fn(() => new Promise<void>(() => {}));
    await using _screen = await render(<ChiefSetup providers={providers} onCreate={onCreate} />);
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
    await using _screen = await render(<ChiefSetup providers={providers} onCreate={onCreate} />);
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
    await using _screen = await render(<ChiefSetup providers={[]} onCreate={vi.fn()} />);

    await expect
      .element(page.getByRole("link", { name: "Provider settings" }))
      .toHaveAttribute("href", "/settings/providers");
    await expect.element(createButton()).not.toBeInTheDocument();
  });
});
