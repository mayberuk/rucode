import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginInitiativePhase } from "@t3tools/contracts/pluginCards";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";
import { toastManager } from "~/components/ui/toast";
import * as editorPreferences from "~/editorPreferences";
import "~/index.css";
import { applyThemePalette } from "~/themePalette";

import { render } from "../../../../test/render";
import { BranchPlanDocument } from "./BranchPlanDocument";

vi.mock(import("~/editorPreferences"), { spy: true });

const environmentId = EnvironmentId.make("plan-environment");
const plan = {
  path: "/work/.claude/plans/branch.md",
  markdown: `---
part: branch
---
# Plan source title
## Objective
Read the important **work**.
## Approach
Use the document view.

Show longer reasoning on demand.
## Architecture Decisions
Read the file on demand.
## Phases
\`\`\`xml
<task id="6" wave="1" tier="complex" risk="high">
  <name>Phase 6 — Render the document</name>
  <owned>document.tsx</owned>
  <owned-region>board.tsx#details</owned-region>
  <action>Render the **source**.</action>
  <done>
    Show the document.
    Keep the counts visible.
  </done>
  <verify>
    vp test &amp;&amp; vp lint
    vp run typecheck
  </verify>
</task>
\`\`\`
\`\`\`xml
<task id="7" wave="1" tier="standard" risk="low"><name>Connect the board</name></task>
\`\`\`
\`\`\`xml
<task id="8" wave="1"><name>Check the connection</name></task>
\`\`\`
\`\`\`xml
<task id="9" wave="1"><name>Review the plan</name></task>
\`\`\`
\`\`\`xml
<task id="10" wave="1"><name>Retry verification</name></task>
\`\`\`
\`\`\`xml
<task id="11" wave="2"><name>Publish the result</name></task>
\`\`\`
## Contracts
Use the existing wire format.
## Testing Strategy
Run the focused checks.
## Person-only steps
Review the result.
## Out of Scope
Add editing later.
## Cost estimate
Total: $4.25`,
};

const phases: ReadonlyArray<PluginInitiativePhase> = [
  { id: "8", name: "Board task name", state: "failed", attempt: 2 },
  { id: "10", name: "Board task name", state: "stale", attempt: 1 },
  { id: "7", name: "Board task name", state: "running", attempt: 1 },
  { id: "6", name: "Board task name", state: "done", attempt: 1 },
  { id: "9", name: "Board task name", state: "pending", attempt: null },
  { id: "outside", name: "Outside the plan", state: "done", attempt: 1 },
];

it("renders the document in reading order and puts the file metadata in its tooltip", async () => {
  await using screen = await render(
    <BranchPlanDocument plan={plan} phases={phases} environmentId={environmentId} />,
  );

  await expect.element(screen.getByText("6 tasks · 2 steps", { exact: true })).toBeVisible();
  expect(
    screen
      .getByRole("heading")
      .elements()
      .map((heading) => heading.textContent),
  ).toEqual([
    "Objective",
    "Approach",
    "Steps in the plan",
    "Step 1 · 5 tasks · 1 of 5 done",
    "Step 2 · 1 task",
    "Contracts",
    "Testing",
    "Person-only steps",
    "Out of scope",
  ]);
  await expect.element(screen.getByText("Plan source title")).not.toBeInTheDocument();
  await expect.element(screen.getByText(plan.path, { exact: false })).not.toBeInTheDocument();
  await expect.element(screen.getByText("54 lines", { exact: false })).not.toBeInTheDocument();
  await expect.element(screen.getByText("$4.25", { exact: false })).not.toBeInTheDocument();
  const open = screen.getByRole("button", { name: "Open file", exact: true });
  await open.hover();
  const tooltip = page.getByRole("tooltip", { includeHidden: true });
  await expect.element(tooltip).toBeVisible();
  expect(tooltip.element().textContent).toBe(
    "Open file · /work/.claude/plans/branch.md · 54 lines · $4.25",
  );
  expect(open.element()).toHaveAccessibleDescription(tooltip.element().textContent);
});

it("shows each matched state with an icon and leaves unmatched tasks without a status", async () => {
  await using screen = await render(
    <BranchPlanDocument plan={plan} phases={phases} environmentId={environmentId} />,
  );

  for (const name of [
    "6 Render the document Done",
    "7 Connect the board Running",
    "8 Check the connection Failed",
    "9 Review the plan Pending",
    "10 Retry verification Stale",
  ]) {
    const task = screen.getByRole("button", { name, exact: true });
    await expect.element(task).toBeVisible();
    expect(task.element().querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(1);
  }
  const unmatched = screen.getByRole("button", { name: "11 Publish the result", exact: true });
  await expect.element(unmatched).toBeVisible();
  expect(unmatched.element().querySelectorAll("svg")).toHaveLength(0);

  await screen.rerender(
    <BranchPlanDocument
      plan={plan}
      phases={[
        { id: "9", name: "Board task name", state: "pending", attempt: null },
        { id: "11", name: "Board task name", state: "done", attempt: 1 },
      ]}
      environmentId={environmentId}
    />,
  );
  await expect
    .element(screen.getByRole("heading", { name: "Step 1 · 5 tasks · 0 of 5 done", exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Step 2 · 1 task · 1 of 1 done", exact: true }))
    .toBeVisible();

  await screen.rerender(
    <BranchPlanDocument plan={plan} phases={[]} environmentId={environmentId} />,
  );
  await expect
    .element(screen.getByRole("heading", { name: "Step 1 · 5 tasks", exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "6 Render the document", exact: true }))
    .toBeVisible();
});

it("discloses all task details, copies the joined commands and omits the risk label for low risk", async () => {
  await using screen = await render(
    <BranchPlanDocument plan={plan} phases={phases} environmentId={environmentId} />,
  );

  const task = screen.getByRole("button", { name: "6 Render the document Done", exact: true });
  await expect.element(task).toHaveAttribute("aria-expanded", "false");
  await task.click();
  await expect.element(task).toHaveAttribute("aria-expanded", "true");
  const detail = document.getElementById(task.element().getAttribute("aria-controls") ?? "");
  expect(detail).toBeInstanceOf(HTMLElement);
  const details = page.elementLocator(detail!);
  await expect
    .element(details.getByText("complex · High risk · 2 files", { exact: true }))
    .toBeVisible();
  await expect.element(details.getByRole("heading", { name: "Action" })).toBeVisible();
  expect(detail!.querySelector("p:has(strong)")?.textContent).toBe("Render the source.");
  expect(detail!.querySelector("strong")?.textContent).toBe("source");
  await expect.element(details.getByRole("heading", { name: "Done when" })).toBeVisible();
  await expect
    .element(details.getByRole("heading", { name: "Files this task owns" }))
    .toBeVisible();
  expect(
    details
      .getByRole("list")
      .elements()
      .map((list) => Array.from(list.children, (item) => item.textContent)),
  ).toEqual([
    ["Show the document.", "Keep the counts visible."],
    ["document.tsx", "board.tsx"],
  ]);
  await expect.element(details.getByRole("heading", { name: "Verify" })).toBeVisible();
  expect(detail!.querySelector("pre code")?.textContent).toBe(
    "vp test && vp lint\nvp run typecheck",
  );

  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await details.getByRole("button", { name: "Copy verify commands" }).click();
  await vi.waitFor(() =>
    expect(write).toHaveBeenCalledExactlyOnceWith("vp test && vp lint\nvp run typecheck"),
  );

  await task.click();
  await expect.element(task).toHaveAttribute("aria-expanded", "false");
  const lowRisk = screen.getByRole("button", { name: "7 Connect the board Running", exact: true });
  await lowRisk.click();
  await expect.element(screen.getByText("standard · 0 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("High risk", { exact: false })).not.toBeInTheDocument();
});

it("reveals and hides the remaining approach and architecture decisions", async () => {
  await using screen = await render(
    <BranchPlanDocument plan={plan} phases={[]} environmentId={environmentId} />,
  );

  const show = screen.getByRole("button", { name: "Show approach" });
  await expect.element(show).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Use the document view.")).toBeVisible();
  await expect
    .element(screen.getByText("Show longer reasoning on demand."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("Read the file on demand.")).not.toBeInTheDocument();
  await show.click();
  const hide = screen.getByRole("button", { name: "Hide approach" });
  await expect.element(hide).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Show longer reasoning on demand.")).toBeVisible();
  await expect.element(screen.getByText("Read the file on demand.")).toBeVisible();
  await hide.click();
  await expect.element(show).toHaveAttribute("aria-expanded", "false");
});

it("jumps to a present section in the sheet without animating under reduced motion", async () => {
  const matchMedia = window.matchMedia.bind(window);
  using _media = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) =>
      matchMedia(query === "(prefers-reduced-motion: reduce)" ? "all" : query),
    );
  const container = document.createElement("div");
  container.style.cssText = "height: 160px; width: 320px; overflow: auto";
  await using screen = await render(
    <BranchPlanDocument
      plan={{
        ...plan,
        markdown: "## Objective\nRead the plan.\n## Contracts\nKeep the wire format.",
      }}
      phases={[]}
      environmentId={environmentId}
    />,
    { container },
  );
  using scroll = vi.spyOn(Element.prototype, "scrollIntoView");

  await screen.getByRole("combobox", { name: "Jump to section" }).click();
  const contracts = page.getByRole("option", { name: "Contracts", exact: true });
  await expect.element(contracts).toBeVisible();
  expect(
    page
      .getByRole("option")
      .elements()
      .map((option) => option.textContent),
  ).toEqual(["Objective", "Steps in the plan", "Contracts"]);
  await contracts.click();
  await vi.waitFor(() => expect(container.scrollTop).toBeGreaterThan(0));
  expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ behavior: "instant" }));
  const heading = screen.getByRole("heading", { name: "Contracts" });
  expect(scroll.mock.contexts.at(-1)).toBe(heading.element().closest("section"));
  await expect.element(heading).toHaveFocus();
});

it.each([
  ["t3-chat", "dark"],
  ["t3-chat", "light"],
  ["system", "light"],
] as const)(
  "keeps long task names and controls inside a narrow sheet in %s %s",
  async (theme, appearance) => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const taskName = "VerifyLongUnbrokenTypeScriptDocumentNamesAndPathsStayReadable";
    try {
      await page.viewport(320, 560);
      applyThemePalette(theme, appearance);
      root.classList.toggle("dark", appearance === "dark");
      await using _screen = await render(
        <Sheet open>
          <SheetPopup transitionDurationMs={0}>
            <SheetHeader>
              <SheetTitle>Review the branch</SheetTitle>
              <SheetDescription>Branch in the initiative</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-3.5" data-slot="sheet-panel">
              <BranchPlanDocument
                plan={{ ...plan, markdown: plan.markdown.replace("Render the document", taskName) }}
                phases={phases}
                environmentId={environmentId}
              />
            </div>
          </SheetPopup>
        </Sheet>,
      );
      const sheet = page.getByRole("dialog", { name: "Review the branch" });
      const task = sheet.getByRole("button", { name: `6 ${taskName} Done`, exact: true });
      await task.click();
      await expect.element(task).toHaveAttribute("aria-expanded", "true");
      await expect
        .element(sheet.getByText("complex · High risk · 2 files", { exact: true }))
        .toBeVisible();
      await expect.element(sheet.getByRole("combobox", { name: "Jump to section" })).toBeVisible();
      await expect.element(sheet.getByRole("button", { name: "Open file" })).toBeVisible();
      await expect
        .element(sheet.getByRole("button", { name: "Copy plan as Markdown" }))
        .toBeVisible();
      const panel = sheet.element().querySelector<HTMLElement>("[data-slot=sheet-panel]")!;
      expect(panel.scrollWidth).toBe(panel.clientWidth);
    } finally {
      applyThemePalette("system");
      root.classList.toggle("dark", wasDark);
      await page.viewport(viewport.width, viewport.height);
    }
  },
);

it("opens the original path with the plan environment's preferred editor", async () => {
  const open = vi.fn<ReturnType<typeof editorPreferences.useOpenInPreferredEditor>>();
  open.mockResolvedValue(AsyncResult.success("vscode"));
  using editor = vi.spyOn(editorPreferences, "useOpenInPreferredEditor").mockReturnValue(open);
  await using screen = await render(
    <BranchPlanDocument
      plan={{ ...plan, markdown: "" }}
      phases={[]}
      environmentId={environmentId}
    />,
  );
  const button = screen.getByRole("button", { name: "Open file", exact: true });
  await button.hover();
  const tooltip = page.getByRole("tooltip", { includeHidden: true });
  await expect.element(tooltip).toBeVisible();
  expect(tooltip.element().textContent).toBe("Open file · /work/.claude/plans/branch.md · 0 lines");
  await button.click();
  expect(editor).toHaveBeenCalledWith(environmentId, []);
  expect(open).toHaveBeenCalledExactlyOnceWith(plan.path);
});

it("exposes the editor error when the environment refuses to open the file", async () => {
  using toast = vi.spyOn(toastManager, "add").mockReturnValue("open-error");
  await using screen = await render(
    <BranchPlanDocument plan={plan} phases={phases} environmentId={environmentId} />,
  );

  await screen.getByRole("button", { name: "Open file", exact: true }).click();
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "error",
        title: "Could not open plan file",
        description: "This connection cannot open an editor on this environment.",
      }),
    ),
  );
});

it("copies the exact original Markdown, including frontmatter and trailing whitespace", async () => {
  const markdown = `${plan.markdown}\n\n`;
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await using screen = await render(
    <BranchPlanDocument
      plan={{ ...plan, markdown }}
      phases={phases}
      environmentId={environmentId}
    />,
  );

  await screen.getByRole("button", { name: "Copy plan as Markdown", exact: true }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith(markdown));
});

it("reports a rejected clipboard write and leaves the copy action available", async () => {
  using write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Denied"));
  // A rejected write falls back to the copy command, so that has to fail too.
  using _copy = vi.spyOn(document, "execCommand").mockReturnValue(false);
  using toast = vi.spyOn(toastManager, "add").mockReturnValue("copy-error");
  await using screen = await render(
    <BranchPlanDocument plan={plan} phases={phases} environmentId={environmentId} />,
  );

  const copy = screen.getByRole("button", { name: "Copy plan as Markdown", exact: true });
  await copy.click();
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "error",
        title: "Could not copy",
        description: "Failed to copy text to the clipboard.",
      }),
    ),
  );
  expect(write).toHaveBeenCalledExactlyOnceWith(plan.markdown);
  await expect.element(copy).toBeEnabled();
});
