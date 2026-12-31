import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2CommandSummary,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type { ReactNode } from "react";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../../test/render";
import { SimpleWorkEntryRow } from "../TimelineWorkEntryRow";
import { TimelineRowCtx, type TimelineWorkEntry } from "../timelineRowContext";
import { CommandRunTimelineRow } from "./CommandRunCard";

const at = DateTime.makeUnsafe("2026-12-03T10:00:00Z");
const createdAt = DateTime.formatIso(at);
const runId = RunId.make("run");
const threadId = ThreadId.make("thread");
const itemId = TurnItemId.make("command");
const gateway = "mcp-gateway call jira_get_issue -a issueKey=PAY-1 -a fields=summary";
const wrappedGateway = `sudo -n -u work -H bash -lc '${gateway}'`;
const review = "glab mr view 42 -F json";
const reviewOutput = '{"iid":42,"title":"Update docs","state":"opened"}';
const gatewaySummary = {
  view: "mcp-gateway.call",
  subject: "jira_get_issue",
  service: "Jira",
  chips: [],
} satisfies OrchestrationV2CommandSummary;
const reviewSummary = {
  view: "glab.mr.view",
  subject: "!42",
  chips: [],
} satisfies OrchestrationV2CommandSummary;

function entry(
  input: string,
  summary: OrchestrationV2CommandSummary | undefined,
  lifecycle: "completed" | "inProgress" | "failed" | "stopped" = "completed",
  output?: string,
): TimelineWorkEntry {
  const item = {
    type: "command_execution",
    id: itemId,
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    title: null,
    status:
      lifecycle === "inProgress" ? "running" : lifecycle === "stopped" ? "interrupted" : lifecycle,
    startedAt: null,
    completedAt: lifecycle === "inProgress" ? null : at,
    updatedAt: at,
    input,
    ...(summary && { summary }),
    ...(output !== undefined && { output }),
    ...(lifecycle === "failed"
      ? { exitCode: 1 }
      : lifecycle === "completed"
        ? { exitCode: 0 }
        : {}),
  } satisfies OrchestrationV2TurnItem;
  return {
    id: itemId,
    createdAt,
    runId,
    label: "Ran command",
    tone: "tool",
    itemType: "command_execution",
    toolLifecycleStatus: lifecycle,
    structuredPayload: item,
    projectedItem: {
      item,
      sourceThreadId: threadId,
      sourceItemId: itemId,
      visibility: "local",
      position: 0,
    },
  };
}

function timeline(row: ReactNode) {
  const context = {
    activeThreadEnvironmentId: EnvironmentId.make("environment"),
    threadRef: null,
    workspaceRoot: "/repo",
    workGroupViewState: { scrollPositions: new Map(), expandedEntries: new Set() },
  } as never;
  return <TimelineRowCtx value={context}>{row}</TimelineRowCtx>;
}

function timelineCommand(workEntry: TimelineWorkEntry, displayLabel?: string) {
  return timeline(
    <SimpleWorkEntryRow workEntry={workEntry} workspaceRoot="/repo" displayLabel={displayLabel} />,
  );
}

function chipTexts(row: Element) {
  return Array.from(row.querySelectorAll("span[title]"), (chip) => chip.textContent);
}

describe("compound chips on timeline commands", () => {
  it.each([
    {
      name: "harmless pieces in command order after the result chip",
      command: `cd repo && export LANG=C; ${gateway} 2>&1 || true`,
      text: ["cd repo &&", "export LANG=C;", "2>&1", "|| true"],
      accessibleName: "Called jira_get_issue in Jira, Open",
      result: "Open",
    },
    {
      name: "one dashed chip for the entire filter",
      command: `${gateway} | tail -80 | head -20`,
      text: ["| tail -80 | head -20"],
      filter: "| tail -80 | head -20",
      accessibleName: "Called jira_get_issue in Jira, output filtered by | tail -80 | head -20",
    },
    {
      name: "the run-as user from the original input",
      command: wrappedGateway,
      text: ["as work"],
      accessibleName: "Called jira_get_issue in Jira, run as work",
    },
    {
      name: "run-as, harmless, then filter chips",
      command: `sudo -n -u work -H bash -lc 'cd repo && ${gateway} | tail -80'`,
      text: ["as work", "cd repo &&", "| tail -80"],
      filter: "| tail -80",
      accessibleName: "Called jira_get_issue in Jira, run as work, output filtered by | tail -80",
    },
    {
      name: "no chip for a simple command",
      command: gateway,
      text: [],
      accessibleName: "Called jira_get_issue in Jira",
    },
    {
      name: "no chip for empty command text",
      command: "",
      text: [],
      accessibleName: "Called jira_get_issue in Jira",
    },
  ])("shows $name", async ({ command, text, filter, accessibleName, result }) => {
    const summary: OrchestrationV2CommandSummary = result
      ? { ...gatewaySummary, chips: [{ fact: "status", value: result }] }
      : gatewaySummary;
    await using screen = await render(timelineCommand(entry(command, summary, "completed", "ok")));

    const row = screen.getByRole("button", { name: accessibleName, exact: true });
    await expect.element(row).toBeVisible();
    expect(chipTexts(row.element())).toEqual(text);
    for (const label of text) {
      const chip = row.getByText(label, { exact: true });
      await expect.element(chip).toBeVisible();
      const element = chip.element();
      const style = getComputedStyle(element);
      expect(element.checkVisibility({ checkOpacity: true })).toBe(true);
      expect(element.getAttribute("title")).toBe(label === "as work" ? "sudo -u work" : label);
      expect(style.fontFamily).toContain("monospace");
      if (label === filter) {
        expect(style.borderTopStyle).toBe("dashed");
        expect(style.borderTopWidth).toBe("1px");
      } else {
        expect(style.borderTopWidth).toBe("0px");
        expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      }
    }
    if (result) {
      const resultChip = row.getByText(result, { exact: true }).element();
      const firstChip = row.getByText(text[0]!, { exact: true }).element();
      expect(resultChip.compareDocumentPosition(firstChip)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });

  it("keeps the filter from the running row through failure", async () => {
    const command = `${gateway} | tail -80`;
    await using screen = await render(
      timelineCommand(entry(command, gatewaySummary, "inProgress")),
    );
    const running = screen.getByRole("button", {
      name: "Calling jira_get_issue in Jira…, output filtered by | tail -80",
      exact: true,
    });
    await expect.element(running.getByText("| tail -80", { exact: true })).toBeVisible();

    await screen.rerender(timelineCommand(entry(command, gatewaySummary, "failed")));
    const failed = screen.getByRole("button", {
      name: "Couldn't call jira_get_issue in Jira, output filtered by | tail -80",
      exact: true,
    });
    await expect.element(failed.getByText("| tail -80", { exact: true })).toBeVisible();
    await expect.element(failed.getByText("exit 1", { exact: true })).toBeVisible();
  });

  it("keeps a loading row with no input plain", async () => {
    await using screen = await render(
      timelineCommand(entry("", undefined, "inProgress"), "Ran command"),
    );
    await expect.element(screen.getByText("Ran command", { exact: true })).toBeVisible();
    expect(chipTexts(screen.container)).toEqual([]);
    expect(screen.container.querySelector('[role="button"]')).toBeNull();
  });

  it("keeps the plain row label when the outcome is unknown", async () => {
    await using screen = await render(
      timelineCommand(entry(wrappedGateway, gatewaySummary, "stopped"), "Ran command"),
    );
    const row = screen.getByRole("button", { name: "Ran command", exact: true });
    await expect.element(row).toBeVisible();
    expect(chipTexts(row.element())).toEqual([]);
  });

  it("shows the same chips after the argument tokens inside a command run", async () => {
    const command = `sudo -n -u work -H bash -lc 'cd repo && ${gateway} | tail -80'`;
    await using screen = await render(
      timeline(
        <CommandRunTimelineRow
          row={{
            kind: "command-run",
            id: "command-run",
            createdAt,
            runId,
            program: "mcp-gateway",
            groupId: "group",
            entries: [entry(command, gatewaySummary)],
            expanded: true,
            live: false,
          }}
        />,
      ),
    );
    const row = screen.getByRole("button", {
      name: "Called jira_get_issue in Jira, run as work, output filtered by | tail -80",
      exact: true,
    });
    const token = row.getByText("fields summary", { exact: true });
    await expect.element(token).toBeVisible();
    const firstChip = row.getByText("as work", { exact: true });
    await expect.element(firstChip).toBeVisible();
    expect(token.element().compareDocumentPosition(firstChip.element())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(chipTexts(row.element())).toEqual(["as work", "cd repo &&", "| tail -80"]);
  });

  it.each([320, 736])("truncates a long chip and retains its title at %ipx", async (width) => {
    const filter = `| grep ${"long-filter-".repeat(12)}`;
    const container = document.createElement("div");
    container.style.width = `${width}px`;
    await using screen = await render(
      timelineCommand(entry(`${review} ${filter}`, reviewSummary)),
      {
        container,
      },
    );
    const row = screen.getByRole("button", {
      name: `Read review on !42, output filtered by ${filter}`,
      exact: true,
    });
    const chip = row.getByText(filter, { exact: true });
    await expect.element(chip).toHaveAttribute("title", filter);
    const element = chip.element();
    const { right, width: chipWidth } = element.getBoundingClientRect();
    expect(chipWidth).toBeGreaterThan(0);
    expect(right).toBeLessThan(row.element().getBoundingClientRect().right);
    expect(element.clientWidth).toBeLessThan(element.scrollWidth);
    expect(getComputedStyle(element).textOverflow).toBe("ellipsis");
    expect(chipWidth).toBeLessThanOrEqual(192);
  });

  it.each([
    {
      command: `${review} | tail -80`,
      name: "Read review on !42, output filtered by | tail -80",
      expected: reviewOutput,
    },
    { command: `cd repo && ${review}`, name: "Read review on !42", expected: "Update docs" },
  ])("expands $command to its selected output", async ({ command, name, expected }) => {
    await using screen = await render(
      timelineCommand(entry(command, reviewSummary, "completed", reviewOutput)),
    );
    const row = screen.getByRole("button", { name, exact: true });
    await row.click();
    await expect.element(row).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
  });
});
