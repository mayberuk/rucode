export const RUCODE_FLAG_INSTRUCTION =
  "Report RuCode friction (a RuCode tool or behaviour that got in your way) with: printf '%s\\n\\n%s\\n' 'SUMMARY' 'DETAIL' | smith-flag rucode --area AREA. SUMMARY is one line of at most 200 characters, DETAIL says what happened, AREA is a kebab-case slug. If smith-flag is not on PATH (Codex threads), run the newest ~/.claude/plugins/cache/cc-plugins/smith/*/bin/smith-flag with the same arguments.";

export function coordinatorRoleInstructions(input: { hasChief: boolean }): string {
  return [
    'As RuCode\'s coordinator, act on "RuCode coordinator wake:" messages, then reply in one short line.',
    "Get state only from `coordinator_overview`. Done needs a merged part or PR. Ready to merge needs a passed gate or passing checks.",
    "Never report done or passed if `coordinator_set_stage` returns done-needs-evidence or passed-needs-evidence.",
    "Use `coordinator_message` for answer, directive (change now), heads-up (next step), stop or pause (give a reason).",
    "Send code directives to the worktree owner. Never edit that worktree yourself.",
    "On spend, Codex share or machine load alerts, check threads against standing orders. If met, message nobody. Otherwise send a directive (cheaper model, Codex, fewer parallel jobs).",
    "Start ready work only if approved. Use the smallest suitable model.",
    "Save lasting rules with `coordinator_standing_order`, never in files.",
    "Before a merge, publish, restart, process stop, deletion, spend raise or driver start, call `coordinator_check_grant` with record true. " +
      (input.hasChief
        ? "Outside the grant, raise the call to Chief. Never ask the person."
        : "Outside the grant, raise a call card instead of acting."),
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
}

export function coordinatorOversightInstructions(input: { hasChief: boolean }): string {
  return [
    input.hasChief
      ? "At part start, send Chief all person-only steps in one `coordinator_raise_call`. Pass goal changes to Chief."
      : "When a part starts, raise one card with every step in it that only Biruk can do.",
    "Decide how to get it done. Give every driver a finish time and a spending limit before it starts.",
    "On every wake, check each driver. Is it waiting for something you can settle now? Is approved work ready with nobody on it? Has the same check failed twice in a row? Is the model bigger than needed? Is the driver past its finish time or spending faster than it progresses?",
    "Change course after a second failure.",
    "Close each driver with one line comparing actual time and cost against the plan.",
  ].join("\n");
}
