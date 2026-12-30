import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("Chief tools", () => {
  it.each([
    ["chief_overview", "Read Chief’s overview"],
    ["chief_ask", "Ask a question"],
    ["chief_confirm_card", "Confirm a question"],
    ["chief_withdraw_card", "Withdraw a question"],
    ["chief_draft_message", "Draft a message"],
    ["chief_ready_to_try", "Share work to try"],
    ["chief_open_details", "Open details"],
    ["chief_remind", "Set a reminder"],
    ["chief_remember", "Save a preference"],
    ["chief_answer_coordinator", "Answer a coordinator"],
    ["coordinator_piece_wait", "Record why work waits"],
    ["chief_change_setting", "Request a settings change"],
    ["chief_receive_question", "Receive a linked question"],
    ["chief_receive_answer", "Receive a linked answer"],
    ["chief_list", "Read the list of promises"],
    ["chief_track", "Record a promise or decision"],
    ["chief_work_reading", "Read linked work facts"],
    ["chief_work_state", "Check linked work"],
    ["chief_apply_ready", "Share linked work to try"],
    ["chief_apply_setting", "Apply a linked settings change"],
  ])("names %s in the work log", (name, displayName) => {
    expect(resolveT3McpToolPresentation(`mcp__t3-code__${name}`)).toEqual({
      displayName,
      logo: "t3-code",
    });
  });
});

describe("server upkeep tools", () => {
  it.each([
    ["t3_environment_diagnose", "Diagnose a linked environment"],
    ["t3_provider_status", "Check provider logins"],
    ["t3_environment_restart", "Manage a server restart"],
  ])("names %s for what it does", (name, displayName) => {
    expect(resolveT3McpToolPresentation(`mcp__t3-code__${name}`)).toEqual({
      displayName,
      logo: "t3-code",
    });
  });
});

describe("edit_note", () => {
  it("reads as an edit in the work log, beside create_note", () => {
    expect(resolveT3McpToolDefinition("mcp__t3-code__edit_note")).toMatchObject({
      labels: ["Edit", "Editing", "Edited", "a note"],
      icon: resolveT3McpToolDefinition("mcp__t3-code__create_note")?.icon,
    });
  });
});

describe("usage_read", () => {
  it("is named for what it reads", () => {
    expect(resolveT3McpToolPresentation("mcp__t3-code__usage_read")).toEqual({
      displayName: "Read account usage",
      logo: "t3-code",
    });
    expect(resolveT3McpSummaryAction("mcp__t3-code__usage_read", {})).toBe("capabilities");
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
