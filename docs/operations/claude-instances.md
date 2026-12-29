# Claude session sizes and tools

RuCode sets up each new Claude session from the chat's role. No settings edit is needed. Profiles can stay as they are, including profiles that already specify a window or a list of tools.

| Chat                                   |                 Context window in tokens | Tools RuCode turns off for this role           | Skill list       |
| -------------------------------------- | ---------------------------------------: | ---------------------------------------------- | ---------------- |
| Chief                                  |                                  400,000 | None                                           | Usual length     |
| Coordinator                            |                                  333,000 | `Workflow`, `ReportFindings`                   | 8,000 characters |
| Agent-started chat, including a driver |                                  333,000 | `Workflow`, `ReportFindings`                   | 8,000 characters |
| Delegated or evidence helper           |                                  300,000 | `Workflow`, `ReportFindings`, `ScheduleWakeup` | 8,000 characters |
| A chat you started                     | 400,000 or your larger configured window | None                                           | Usual length     |

RuCode adds the role's tool restrictions to existing restrictions. RuCode sets the shorter skill list in the session's launch settings so it takes precedence over the Claude user and project settings files. You can still invoke a skill by name. An explicit `SLASH_COMMAND_TOOL_CHAR_BUDGET` in the instance environment or launch settings takes precedence. Claude sessions for a coordinator, a chat it runs or a delegated task start without claude.ai connectors by default. An instance that sets `ENABLE_CLAUDEAI_MCP_SERVERS` keeps that setting. [Role table](../../apps/server/src/coordinator/ThreadRole.ts) · [Claude adapter](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts)

Disabling compaction still takes precedence. When the role is unknown, RuCode uses the existing settings. The configured window takes effect on models with room for it. Claude reserves 33,000 tokens from that window, so a 333,000-token window gives a 300,000-token compaction threshold.

A coordinator with that threshold prepares a handover at **225,000** used tokens. At **255,000** the handover is due and normally waits for the current turn to finish. At **285,000** it can interrupt the turn to leave room for the handover itself. The new session continues in the same chat. See [how the handover is timed](../internals/coordinator/messaging.md#sessions-rotate-on-context-size).
