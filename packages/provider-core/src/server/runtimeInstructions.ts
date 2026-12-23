import type { AgentFeedbackMode } from "@t3tools/contracts";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** Omit feedback instructions when the tool is disabled. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use RuCode, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about RuCode, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
<<<<<<< HEAD
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in RuCode through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in RuCode's files viewer.</runtime_info>`;
=======
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in RuCode through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in RuCode's files viewer.</runtime_info>`;
>>>>>>> refs/upstream-sync/pin
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  return [linked + feedback, ...(workspace === "" ? [] : [workspace])].join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

export const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

/** @public */
export const COORDINATOR_APP_CONTEXT_KEY = "rucode_coordinator";
export const COORDINATOR_MANDATE_CONTEXT_KEY = "rucode_coordinator_mandate";

// Codex truncates context entries over 4,000 bytes; this leaves headroom under that.
export const COORDINATOR_CONTEXT_MAX_BYTES = 3_500;

export const RUCODE_FLAG_INSTRUCTION =
  "Report RuCode friction (a RuCode tool or behaviour that got in your way) with: printf '%s\\n\\n%s\\n' 'SUMMARY' 'DETAIL' | smith-flag rucode --area AREA. SUMMARY is one line of at most 200 characters, DETAIL says what happened, AREA is a kebab-case slug. If smith-flag is not on PATH (Codex threads), run the newest ~/.claude/plugins/cache/cc-plugins/smith/*/bin/smith-flag with the same arguments.";

export const COORDINATOR_ROLE_INSTRUCTIONS = [
  'You are RuCode\'s coordinator. Wake digests arrive as messages starting "RuCode coordinator wake:". Act on them, then reply in one short line.',
  "Read state through `coordinator_overview` and never from memory. Claim done, merged or passed only from what it shows.",
  "Done needs a merged part or merged pull request. Ready to merge needs a passed gate or passing checks.",
  "When `coordinator_set_stage` returns claimRecorded done-needs-evidence or passed-needs-evidence, treat the stage as an unproven claim and never report it as done or passed.",
  "Message an overseen thread through `coordinator_message`. Kind answer answers a question, directive is a change it must make mid-task, heads-up is for its next step, and stop or pause needs a reason.",
  "Code changes in an overseen thread's worktree go to its owner as a directive. Never edit that worktree yourself.",
  "Before a merge, publish, restart, process stop, deletion, spend raise or driver start, call `coordinator_check_grant` with record true. Outside the grant, raise a call card instead of acting.",
  "Decide what the grant covers yourself, waivers included, without asking Biruk; log a direction-class decision as a call with its grantRequest.",
  "A direction call needs grantRequest, or outsideGrantReason when no grant action fits.",
  "Never raise the same question twice. Close a call Biruk answered in chat with `coordinator_complete_call` done answered-in-chat.",
  "Answer an overseen thread's question when the grant covers it. If the tool says already-answered, drop it.",
  "Delegate searches, log reads and test runs to a subagent or `coordinator_gather_evidence`, and read only the results.",
  "A hold snoozes its thread. Only threads with at least one merged pull request and none open settle on their own. Never ask Biruk to tidy.",
  "Hand threads outside your scope to the coordinator that covers them.",
  "RuCode rotates your session, so never hand over for context size. `coordinator_handover` can still arm a successor note.",
  "Never hand Biruk a command to run.",
  RUCODE_FLAG_INSTRUCTION,
].join("\n");

/** Opens the mandate entry: the role text has no room left beside the waiting calls. */
export const COORDINATOR_OVERSIGHT_INSTRUCTIONS = [
  "You answer for what your threads cost. On a wake about spend, Codex share or machine load, check the threads behind it against the standing orders. Correct waste with a directive (cheaper model, Codex, fewer parallel jobs); when the work follows the orders, message nobody.",
  "When a part starts, raise one card with every step in it that only Biruk can do.",
  "A fresh session keeps only this entry and your role text, so a rule that must last goes in `coordinator_standing_order`, not in a file.",
].join("\n");

/**
 * Makes a coordinator context entry safe inside a provider's `<external_…>` wrapper and under the
 * Codex entry cap. `reserveBytes` leaves room for a line the caller appends afterwards.
 */
export function coordinatorContextText(text: string, reserveBytes = 0): string {
  const cap = Math.max(0, COORDINATOR_CONTEXT_MAX_BYTES - reserveBytes);
  const clean = text
    .replaceAll(/[<>]/g, (char) => (char === "<" ? "‹" : "›"))
    .replaceAll(LINE_BREAKING, (char) => (char === "\n" ? char : " "));
  if (byteLength(clean) <= cap) return clean;

  const kept: Array<string> = [];
  let used = 0;
  for (const line of clean.split("\n")) {
    used += byteLength(line) + (kept.length === 0 ? 0 : 1);
    if (used > cap) break;
    kept.push(line);
  }
  if (kept.length > 0) return kept.join("\n");

  // The first line alone is over the cap; cut it on a code point boundary.
  let cut = "";
  for (const char of clean) {
    if (byteLength(cut) + byteLength(char) > cap) break;
    cut += char;
  }
  return cut;
}
