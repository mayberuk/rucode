import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  ChiefCoordinatorSummary,
  ChiefOverviewLeftOut,
  ChiefOpenDetailsParameters,
  ChiefOpenDetailsResult,
  ChiefOverviewResult,
  ChiefAskParameters,
  ChiefAskResult,
  ChiefConfirmCardParameters,
  ChiefConfirmCardResult,
  ChiefWithdrawCardParameters,
  ChiefWithdrawCardResult,
  ChiefDraftMessageParameters,
  ChiefDraftMessageResult,
  ChiefReadyToTryParameters,
  ChiefReadyToTryResult,
  ChiefRemindParameters,
  ChiefRemindResult,
  ChiefRememberParameters,
  ChiefRememberResult,
  ChiefAnswerCoordinatorParameters,
  ChiefAnswerCoordinatorResult,
  ChiefChangeSettingParameters,
  ChiefChangeSettingResult,
  ChiefReceiveQuestionParameters,
  ChiefReceiveQuestionResult,
  ChiefReceiveAnswerParameters,
  ChiefReceiveAnswerResult,
  ChiefWorkStateParameters,
  ChiefWorkStateResult,
  ChiefApplyReadyParameters,
  ChiefApplySettingParameters,
  ChiefApplySettingResult,
  ChiefCopyUpdateParameters,
  ChiefCopyUpdateResult,
  ChiefError,
  ChiefReceiveCopyParameters,
  ChiefReceiveCopyResult,
  ChiefStopCopyParameters,
  ChiefStopCopyResult,
} from "@t3tools/contracts/chief";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ChiefListParameters,
  ChiefListResult,
  ChiefTrackParameters,
  ChiefTrackResult,
  ChiefWorkReadingResult,
} from "@t3tools/contracts/promises";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([ChiefError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const named = <T extends Tool.Any>(tool: T, title: string, readOnly = false): T =>
  tool
    .annotate(Tool.Title, title)
    .annotate(Tool.Readonly, readOnly)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

const [add, link, decideEntry, decidePiece, undo] = ChiefTrackParameters.members;
// MCP needs a top-level object even though both decision targets share the same action tag.
const trackParameters = Schema.Struct({
  action: Schema.Literals(["add", "link", "decide", "undo"]),
  name: Schema.optionalKey(add.fields.name),
  asks: Schema.optionalKey(add.fields.asks),
  links: add.fields.links,
  entryId: Schema.optionalKey(link.fields.entryId),
  replaces: link.fields.replaces,
  what: Schema.optionalKey(decideEntry.fields.what),
  until: decideEntry.fields.until,
  ask: decideEntry.fields.ask,
  piece: Schema.optionalKey(decidePiece.fields.piece),
  decisionId: Schema.optionalKey(undo.fields.decisionId),
}).pipe(Schema.decodeTo(ChiefTrackParameters));

export const chiefTools = [
  named(
    Tool.make("chief_list", {
      ...shared,
      description:
        "Read the list of promises. `now` gives what waits for the person, what runs, what finished and what is not moving, with a last line on what could not be read. `all` gives the same in full, then each unfinished plan, and can be paged. `entry` gives one entry's full asks and decisions, and `initiative` gives its pieces and approvals. `trial` reports warnings from `from` to `to` (the past week by default); each is a date like 2026-12-27, which covers that whole day, or a full time. `refs` gives the ids behind the numbered lines and pieces, for `entry`, `initiative` and `chief_track`; never guess one. If the person says finished work with no `entryId` works, use `chief_track` to add it with its chat as the link, then to record `works`.",
      parameters: ChiefListParameters,
      success: ChiefListResult,
    }),
    "Read the list of promises",
    true,
  ),
  named(
    Tool.make("chief_track", {
      ...shared,
      description:
        "Record a person's asks, link their work, record a decision or undo it. When the person speaks of one piece, name that piece. Name the ask or the entry only when they mean all of it.",
      parameters: trackParameters,
      success: ChiefTrackResult,
    }),
    "Record a promise or decision",
  ),
  named(
    Tool.make("chief_overview", {
      ...shared,
      description:
        "Read questions, reminders, recent actions and coordinator status together. Coordinators are summarized: unfinished or failed work and questions waiting for the person. `leftOut` counts what was not sent, `shortened` the cards and questions sent short to fit: a card as id, headline and choices, a question without its options.",
      success: ChiefOverviewResult.mapFields((fields) => ({
        ...fields,
        coordinators: Schema.Array(ChiefCoordinatorSummary),
        leftOut: Schema.optionalKey(ChiefOverviewLeftOut),
        shortened: Schema.optionalKey(NonNegativeInt),
      })),
    }),
    "Read Chief’s overview",
    true,
  ),
  named(
    Tool.make("chief_ask", {
      ...shared,
      description:
        "Ask the person a question with two to four choices and a reason. Each option shows its `means` under it, so say there what choosing it leads to. Irreversible actions must wait for an answer. In refs, link first the chat they should open, then any pull request, recorded question or coordinator call that settles it. Asking a question a chat wrote? Then take it off that chat with t3_question_take_over.",
      parameters: ChiefAskParameters,
      success: ChiefAskResult,
    }),
    "Ask a question",
  ),
  named(
    Tool.make("chief_confirm_card", {
      ...shared,
      description: "Confirm that a question still applies to its work.",
      parameters: ChiefConfirmCardParameters,
      success: ChiefConfirmCardResult,
    }),
    "Confirm a question",
  ),
  named(
    Tool.make("chief_withdraw_card", {
      ...shared,
      description: "Withdraw a question that no longer applies and say why.",
      parameters: ChiefWithdrawCardParameters,
      success: ChiefWithdrawCardResult,
    }),
    "Withdraw a question",
  ),
  named(
    Tool.make("chief_draft_message", {
      ...shared,
      description: "Draft a message for the person to review and send.",
      parameters: ChiefDraftMessageParameters,
      success: ChiefDraftMessageResult,
    }),
    "Draft a message",
  ),
  named(
    Tool.make("chief_ready_to_try", {
      ...shared,
      description:
        "Show the person what is ready to try, with a picture and steps. Only what the person can see or use themselves counts, never a tool or script for agents. name says what they get in at most six plain words ('Edit your notes'), not a chat title; firstStep is the first thing they do ('Choose Notes in the sidebar'); how lists every step.",
      parameters: ChiefReadyToTryParameters,
      success: ChiefReadyToTryResult,
    }),
    "Share work to try",
  ),
  named(
    Tool.make("chief_open_details", {
      ...shared,
      description:
        "Open details that a chat's message names by id. Ask for all you need in one call, up to ten.",
      parameters: ChiefOpenDetailsParameters,
      success: ChiefOpenDetailsResult,
    }),
    "Open details",
    true,
  ),
  named(
    Tool.make("chief_remind", {
      ...shared,
      description:
        'Set a reminder for the person. When one under "Reminders due" is dealt with, pass its id in `done`, alone or with the reminder that follows it; until then it comes back every turn.',
      parameters: ChiefRemindParameters,
      success: ChiefRemindResult,
    }),
    "Set a reminder",
  ),
  named(
    Tool.make("chief_remember", {
      ...shared,
      description: "Remember a preference for this workspace or all workspaces.",
      parameters: ChiefRememberParameters,
      success: ChiefRememberResult,
    }),
    "Save a preference",
  ),
  named(
    Tool.make("chief_answer_coordinator", {
      ...shared,
      description: "Send an answer to a coordinator’s question.",
      parameters: ChiefAnswerCoordinatorParameters,
      success: ChiefAnswerCoordinatorResult,
    }),
    "Answer a coordinator",
  ),
  named(
    Tool.make("chief_change_setting", {
      ...shared,
      description: "Request a settings change and explain why.",
      parameters: ChiefChangeSettingParameters,
      success: ChiefChangeSettingResult,
    }),
    "Request a settings change",
  ),
] as const;

const linkedTools = [
  named(
    Tool.make("chief_work_reading", {
      ...shared,
      description: "Read the recorded work facts and their times on this linked server.",
      success: ChiefWorkReadingResult,
    }),
    "Read linked work facts",
    true,
  ),
  named(
    Tool.make("chief_apply_ready", {
      ...shared,
      description: "Show work to try on behalf of Chief on a linked server.",
      parameters: ChiefApplyReadyParameters,
      success: ChiefReadyToTryResult,
    }),
    "Show linked work to try",
  ),
  named(
    Tool.make("chief_receive_question", {
      ...shared,
      description: "Deliver a question from a linked server.",
      parameters: ChiefReceiveQuestionParameters,
      success: ChiefReceiveQuestionResult,
    }),
    "Receive a linked question",
  ),
  named(
    Tool.make("chief_receive_answer", {
      ...shared,
      description: "Deliver an answer from a linked server.",
      parameters: ChiefReceiveAnswerParameters,
      success: ChiefReceiveAnswerResult,
    }),
    "Receive a linked answer",
  ),
  named(
    Tool.make("chief_receive_copy", {
      ...shared,
      description: "Give Chief a message the user typed on a linked server and tagged Chief in.",
      parameters: ChiefReceiveCopyParameters,
      success: ChiefReceiveCopyResult,
    }),
    "Receive a linked message for Chief",
  ),
  named(
    Tool.make("chief_stop_copy", {
      ...shared,
      description: "Withdraw a linked server's message for Chief before Chief starts it.",
      parameters: ChiefStopCopyParameters,
      success: ChiefStopCopyResult,
    }),
    "Withdraw a linked message for Chief",
  ),
  named(
    Tool.make("chief_update_copy", {
      ...shared,
      description: "Bring back what Chief did with a message, or Chief's answer to it.",
      parameters: ChiefCopyUpdateParameters,
      success: ChiefCopyUpdateResult,
    }),
    "Receive Chief's answer from a linked server",
  ),
  named(
    Tool.make("chief_work_state", {
      ...shared,
      description: "Read the current fingerprint of linked work.",
      parameters: ChiefWorkStateParameters,
      success: ChiefWorkStateResult,
    }),
    "Check linked work",
    true,
  ),
  named(
    Tool.make("chief_apply_setting", {
      ...shared,
      description: "Apply a settings change requested by a linked server.",
      parameters: ChiefApplySettingParameters,
      success: ChiefApplySettingResult,
    }),
    "Apply a linked settings change",
  ),
] as const;

export const ChiefToolkit = Toolkit.make(...chiefTools, ...linkedTools);

const linkedNames: ReadonlySet<string> = new Set(linkedTools.map((tool) => tool.name));

export const isListed = (name: string): boolean =>
  !Object.hasOwn(ChiefToolkit.tools, name) ||
  McpInvocationContext.chiefToolVisible(linkedNames.has(name), name === "chief_receive_question");
