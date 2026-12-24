import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { DiffFilePathCopyButton } from "./DiffFilePathCopyButton";
import { AnchoredToastProvider } from "./ui/toast";

describe("DiffFilePathCopyButton", () => {
  it("names the button Copied while the checkmark shows", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await using screen = await render(
      <DiffFilePathCopyButton filePath="src/index.ts" workspaceRoot={undefined} />,
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Copy file path" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledOnce();
    writeText.mockRestore();
  });

  it("says why a copy failed in the chosen language", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("no"));
    const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
    await using screen = await render(
      <AnchoredToastProvider>
        <DiffFilePathCopyButton filePath="src/index.ts" workspaceRoot={undefined} />
      </AnchoredToastProvider>,
      { locale: "de" },
    );

    await userEvent.click(screen.getByRole("button", { name: "Dateipfad kopieren" }));
    await expect
      .element(page.getByText("Der Text konnte nicht in die Zwischenablage kopiert werden."))
      .toBeInTheDocument();
    writeText.mockRestore();
    execCommand.mockRestore();
  });
});
