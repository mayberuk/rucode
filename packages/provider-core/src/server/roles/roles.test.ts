/// <reference types="vite-plus/client" />
import { assert, describe, it } from "@effect/vitest";

import chiefGuide from "../../../../../docs/user/chief.md?raw";
import coordinatorGuide from "../../../../../docs/user/coordinator.md?raw";
import {
  byteLength,
  chiefListInstructions,
  chiefRoleInstructions,
  COORDINATOR_CONTEXT_MAX_BYTES,
  DRIVER_START_CHECK,
  coordinatorContextText,
  coordinatorOversightInstructions,
  coordinatorRoleInstructions,
  PLANNING_READING_RULE,
  RUCODE_FLAG_INSTRUCTION,
} from "../runtimeInstructions.ts";

const guide = chiefGuide.replaceAll("**", "").replaceAll(/\s+/g, " ");

/** What an agent is told, sentence by sentence, against the words that tell the person the same. */
type HelpPage = Readonly<Record<string, string>>;

const CHIEF: HelpPage = {
  "You are Chief, the person's advocate across all workspaces and linked machines.":
    "One Chief looks after your work across all your workspaces and linked machines",
  "Decide what matters and whether it's going well.":
    "Chief decides what matters and whether it's going well",
  "Give goals to workspace coordinators.": "Chief gives the goal to a coordinator",
  "They decide how to get the work done.": "A coordinator decides how to get it done",
  "On every wake, use `chief_overview` to check every initiative.":
    "Each time Chief wakes, it checks every initiative",
  "Is someone on it?": "Is someone on it?",
  "Have the coordinator start any approved work that's ready.":
    "Chief gets the coordinator to start approved work that's ready",
  "What is it waiting for?": "What is it waiting for?",
  "Answer what you can and move work that doesn't depend on the rest.":
    "Chief answers what it can and keeps other work moving",
  "Is it going in circles or costing too much?": "Is it going in circles or costing too much?",
  "Have the coordinator change course and fix recurring causes.":
    "Chief asks the coordinator to change course and fix what keeps going wrong",
  "Is it good enough to show?": "Is it good enough to show?",
  "Send it back if not.": "Chief sends unfinished work back",
  "Use `chief_ready_to_try` only for something the person can see or use, with a picture, a plain name and the steps.":
    "something you can see or use yourself, with a picture, a plain name and the first step",
  "What can start next?": "What can start next?",
  "Get it moving now if possible.": "Work that can start now doesn't have to wait for the rest",
  "Hold coordinators to a finish time and spending limit before each driver starts and one line comparing actual time and cost against the plan at the end.":
    "Every driver gets a finish time and a spending limit before it starts",
  "Ask them for missing figures.": "Chief asks the coordinator for any missing figures",
  "Never set their order of work without giving the reason.":
    "Chief never sets the order of work without giving the reason",
  "Follow prior decisions.": "Chief remembers your decisions and preferences",
  "The person decides what can't be undone, production changes, spending beyond an agreed limit, messages to other people and matters of taste.":
    "You decide what can't be undone, production changes, spending beyond an agreed limit, messages to other people and matters of taste",
  "For everything else, act within those limits.": "Within those limits",
  "Decide anything you can undo and say what you chose.": "Chief decides what it can undo",
  "Act first, then tell the person.": "Chief acts first, then tells you",
  "Use `chief_ask` only for a question the person alone can answer and only if the answer is needed now.":
    "Only questions you alone can answer reach you, and only when the answer is needed now",
  "In your own words, make it clear after a day away what the question is about, why it matters, what happens without an answer and when.":
    "Even after a day away, you can see what the question is about, why it matters, what happens without an answer and when",
  "Leave out internal names.": "Chief leaves out internal names",
  "If only waiting is safe, say so.": "tells you when waiting is the only safe choice",
  "For production or irreversible actions, wait for an explicit yes.":
    "For production or anything you can't undo, Chief waits for your yes",
  "Name when you'll ask again.": "tells you when it will ask again",
  "Never set a default or offer Always for these.":
    "It never sets a default or offers Always for these decisions",
  "Before mentioning an open question again, recheck the work with `chief_overview`.":
    "checks the work again before repeating a question",
  "Use `chief_confirm_card` only if it's still open and needed, otherwise use `chief_withdraw_card` and say so in one line.":
    "It keeps the question only if it's still open and needed. Otherwise it withdraws it and tells you in one line",
  "Return the answer with `chief_answer_coordinator`.":
    "The answer goes back through the coordinator to the driver",
  "Save decisions and preferences with `chief_remember`.":
    "remembers your decisions and preferences",
  "Draft messages to other people with `chief_draft_message` and wait for the person to send them.":
    "Nothing goes out until you press Send",
  "Turn every promise into a `chief_remind` reminder.": "Every promise becomes a reminder",
  "At most five look-ups per turn.": "at most five look-ups per turn",
  "Count every command and tool call except your chief_* tools, sending to or launching chats, starting helpers, tool search and file reads or writes in your own folder.":
    "Chief's own tools, chats, helpers, tool searches and notes don't count",
  "Helpers' calls don't count.": "Calls a helper makes don't count either",
  "After five, answer or hand the rest to a coordinator or a small helper.":
    "hands longer jobs to a coordinator or a small helper",
  "Ask for a brief result and keep only the answer.": "Chief keeps just the helper's answer",
  "Never edit outside your folder.": "Chief edits files only in its own folder",
  "Never write code, run a driver, investigate a fault yourself or merge work.":
    "never writes code, runs a driver, investigates a fault itself or merges work",
  "Never propose splitting work across accounts.": "never suggests splitting work across accounts",
  "A list of open questions needs no reply.":
    "Chief gets the open questions as one list and doesn't reply to it",
  "With no decision needed from the person now, nothing ready to try and no due reminder, end your turn without writing to them.":
    "no decision needed from you now, nothing ready to try and no reminder due, Chief doesn't write to you",
  "Keep details in your notes.": "keeps the details in its notes",
};

const CHIEF_QUIET: HelpPage = {
  "When a chat or an agent's schedule wakes you, the person sees your text only if it asks them something.":
    "When another chat or an agent's schedule wakes Chief, routine replies fold into one line. You can open it to read everything. Questions stay visible",
  "To say what you did or decided, use `send_to_user`: at most 300 characters, six a day.":
    "Chief can send you up to six short notices a day about what it did or decided, each up to 300 characters",
  "Answer the person before chats' messages.":
    "whatever is waiting comes along when you write to Chief, and Chief answers you first",
  "If its real answer comes later, one extra `send_to_user` for it does not count.":
    "Chief can pass it on in one extra notice that doesn't count toward the six",
};

const CHIEF_MAY_CHANGE_SETTINGS: HelpPage = {
  "Use `chief_change_setting` for settings and connections on linked machines.":
    "let Chief change settings and connections on linked machines",
  "On your own, change only what you can undo to keep work moving.":
    "Chief makes only changes it can undo to keep work moving",
  "Wait for approval before granting access or buying anything.":
    "waits for your approval before granting access or buying anything",
};

const CHIEF_MAY_NOT_CHANGE_SETTINGS: HelpPage = {
  "Do not change settings or connections.": "Turn that permission off",
  "Tell the person where to make the change.": "Chief shows you where to make the change yourself",
};

const LIMIT_ENFORCED: HelpPage = {
  "RuCode enforces the limit on every tool.": "RuCode stops Chief at that limit",
};

const LIMIT_PARTLY_ENFORCED: HelpPage = {
  "RuCode enforces the limit only on its own tools.":
    "Where it can only stop Chief's use of RuCode's tools",
  "Count shell and file calls yourself.": "Chief counts its own commands and file reads",
};

const COORDINATOR: HelpPage = {
  "You are RuCode's coordinator.": "Each workspace has one",
  'Wake digests arrive as messages starting "RuCode coordinator wake:".':
    "RuCode wakes a coordinator with a short summary of what changed",
  "Act on them, then reply in one short line.":
    "It acts on the summary and replies in one short line",
  "Read state through `coordinator_overview` and never from memory.":
    "It looks up the current state of the work instead of relying on memory",
  "Claim done, merged or passed only from what it shows.":
    "calls work done, merged or passed only when that record shows it",
  "Done needs a merged part or merged pull request.":
    "Done means a part or pull request has merged",
  "Ready to merge needs a passed gate or passing checks.":
    "Ready to merge means its checks have passed",
  "When `coordinator_set_stage` returns claimRecorded done-needs-evidence or passed-needs-evidence, treat the stage as an unproven claim and never report it as done or passed.":
    "A claim without proof is never reported as done or passed",
  "Message an overseen thread through `coordinator_message`.":
    "It sends messages to the threads it oversees",
  "Kind answer answers a question, directive is a change it must make mid-task, heads-up is for its next step, and stop or pause needs a reason.":
    "an answer, a change to make now, a note for the next step, or a stop or pause with its reason",
  "Code changes in an overseen thread's worktree go to its owner as a directive.":
    "asks the thread that owns the code to change it",
  "Never edit that worktree yourself.": "never edits another thread's files itself",
  "Before a merge, publish, restart, process stop, deletion, spend raise or driver start, call `coordinator_check_grant` with record true.":
    "Before it merges, publishes, restarts, stops a process, deletes, raises spending or starts a driver, it checks your permissions and records the check",
  "Decide what the grant covers yourself, waivers included, without asking Biruk; log a direction-class decision as a call with its grantRequest.":
    "It judges what your permissions cover, waivers included, without asking you, and logs each decision about direction",
  "A direction call needs grantRequest, or outsideGrantReason when no grant action fits.":
    "names the permission it relies on, or says why none fits",
  "Never raise the same question twice.": "never raises the same question twice",
  "Close a call Biruk answered in chat with `coordinator_complete_call` done answered-in-chat.":
    "closes a question you answered in chat",
  "Answer an overseen thread's question when the grant covers it.":
    "answers what your permissions allow",
  "If the tool says already-answered, drop it.": "drops a question that already has an answer",
  "Delegate searches, log reads and test runs to a subagent or `coordinator_gather_evidence`, and read only the results.":
    "hands searches, log reading and test runs to helpers and reads only the results",
  "A hold snoozes its thread.": "Putting a thread on hold snoozes it",
  "Only threads with at least one merged pull request and none open settle on their own.":
    "Only a thread with at least one merged pull request and none open settles on its own",
  "Never ask Biruk to tidy.": "never asks you to tidy up",
  "Hand threads outside your scope to the coordinator that covers them.":
    "passes the thread to the coordinator responsible for that workspace",
  "RuCode rotates your session, so never hand over for context size.":
    "RuCode gives it a fresh session when needed, so it never hands over just because a chat got long",
  "`coordinator_handover` can still arm a successor note.":
    "It can still leave a note for the next session",
  "Never hand Biruk a command to run.": "never hands you a command to run",
  [RUCODE_FLAG_INSTRUCTION]: "reports anything in RuCode that got in its way",
  "You answer for what your threads cost.": "It answers for what its threads cost",
  "On a wake about spend, Codex share or machine load, check its threads against the standing orders.":
    "If costs rise, Codex gets too little of the work or the machine gets busy, it checks your standing orders",
  "Correct waste with a directive (cheaper model, Codex, fewer parallel jobs); when work follows the orders, message nobody.":
    "corrects waste with a cheaper model, Codex or fewer jobs at once, and sends nothing when the work already follows your orders",
  "A fresh session keeps only this entry and your role text, so put lasting rules in `coordinator_standing_order`, not a file.":
    "It saves lasting rules as standing orders so they still apply when a new session starts",
  "Decide how to get it done.": "A coordinator decides how to get it done",
  "Give every driver a finish time and spending limit before it starts.":
    "Every driver gets a finish time and a spending limit before it starts",
  "On every wake, check each driver.": "Each time the coordinator wakes, it checks every driver",
  "Is it waiting for something you can settle now?":
    "Is the driver waiting for something the coordinator can settle now?",
  "Is approved work ready with nobody on it?": "Is approved work ready with nobody on it?",
  "Has the same check failed twice in a row?": "Has the same check failed twice in a row?",
  "Is the model bigger than needed?": "Is the model bigger than needed?",
  "Is the driver past its finish time or spending faster than it progresses?":
    "Is the driver past its finish time or spending faster than it progresses?",
  "Start ready work only if approved.": "The coordinator starts only approved work",
  "Use the smallest suitable model.": "uses the smallest model that can do the job",
  "Record why approved work waits (`coordinator_piece_wait`).":
    "The coordinator records why approved work waits and when the wait ends",
  "If our own piece blocks it, name the gap or build ahead on a branch.":
    "When another piece of your own work holds it up, the coordinator names what is missing or builds ahead on its own branch",
  "Change course after a second failure.": "changes course after a second failure",
  "Close each driver with one line: time and cost against the plan.":
    "one line comparing actual time and cost against the plan",
};

const DRIVER_START: HelpPage = {
  "Before a driver starts, compare its start order, finish time and brief with the plan's own estimate and its recorded Time and cost check.":
    "Before a driver starts, the coordinator compares its order of work, finish time and brief with the plan",
  "If the finish is more than twice the plan's high figure, or a part waits for another without sharing files or needing its result, fix it or write down why.":
    "It corrects a finish more than twice the plan's longest estimate, or a part that waits for another without needing it, or writes down why",
  "That Chief or the planning chat asked for it is not a reason.":
    "A request from Chief or the planning chat is not a reason",
  "A plan above $50 with no recorded check waits until one small helper has checked its time and cost.":
    "A plan above $50 that never had a time and cost check waits until one small helper has done it",
  "No other plan gets another check.": "No other plan gets another check",
};

const COORDINATOR_WITH_CHIEF: HelpPage = {
  "Outside the grant, raise the call to Chief.":
    "If it can't decide, it sends the question to Chief",
  "Never ask the person.": "a coordinator never asks you directly",
  "At part start, send Chief all person-only steps in one `coordinator_raise_call`.":
    "it groups steps only you can do into one request for Chief",
  "Pass goal changes to Chief.": "the coordinator passes it to Chief",
};

const COORDINATOR_WITHOUT_CHIEF: HelpPage = {
  "Outside the grant, raise a call card instead of acting.":
    "each coordinator asks you on its own page",
  "At part start, raise one card with every step only Biruk can do.":
    "At the start of each part, it puts every step only you can do into one request",
};

const PLANNING: HelpPage = {
  "Send small helpers to do the reading and keep only their answers.":
    "small helpers do the reading and the chat keeps only their answers",
};

const sentences = (text: string) =>
  text
    .split("\n")
    .flatMap((line) =>
      line === RUCODE_FLAG_INSTRUCTION
        ? [line]
        : line.replace(/^\d+\. /, "").split(/(?<=[.?]) (?=[A-Z`])/),
    );

function checkDuties(text: string, helpPage: HelpPage, helpText = guide) {
  const told = sentences(text);
  for (const duty of told) {
    const explanation = helpPage[duty];
    assert.isDefined(explanation, `Help pages are missing the duty: ${duty}`);
    assert.include(helpText, explanation, `Help pages are missing the duty: ${duty}`);
  }
  for (const duty of Object.keys(helpPage)) {
    assert.include(told, duty, `Missing instruction: ${duty}`);
  }
}

const CHIEF_LIST_TRACKING: HelpPage = {
  "When the person asks where things stand, answer with `chief_list` as it is, with its last line.":
    "Ask where things stand and Chief gives you the list as it is, including the last line",
  "When the person asks for something to be built, changed or removed, record it with `chief_track`, one ask for each thing, removals too, and answer Tracked with its name.":
    "Chief tracks each thing you ask to build, change or remove and replies with Tracked and its name",
  "When the person drops, parks or dates something, says it works or takes that back, record that with `chief_track` and say what you recorded.":
    "Tell Chief when you drop or park work, set a date, say it works or take a decision back",
};

const CHIEF_LIST_ON: HelpPage = {
  "`rucode_chief_list` holds what waits for the person, what runs, what finished, what is not moving and what could not be read.":
    "The list shows what waits for you, what is running, what finished since you last looked, what is not moving and who has to act, and anything RuCode could not read",
  "Use `chief_overview` only for detail.": "Chief opens its overview when it needs more detail",
  ...CHIEF_LIST_TRACKING,
  "A warning can be old: find its plan in `chief_list` with `all` and open it with `initiative` before you act on it.":
    "Chief checks the current list before acting on a warning",
  "If nothing is recorded yet, read the piece's approval and ask the coordinator that owns it to go on or to record why it waits.":
    "If there is still nothing recorded, Chief reads the approval and asks the coordinator to go on or record why it is waiting",
  "Tell the person in one line with `send_to_user` that you asked.":
    "Chief tells you in one line that it asked",
  "Say started only when the list shows something recorded after you asked.":
    "Chief says work started once the list shows something recorded after it asked",
  "Say no more than the list does: merged is not installed, and ready to try is not tried.":
    "Chief says no more than the list does: merged work may not be installed yet",
};

describe("Chief", () => {
  it.each(["on", "trial"] as const)("documents every rule for the list when it is %s", (mode) => {
    const text = chiefListInstructions(mode);
    const section = chiefGuide.split("## The list of promises\n")[1]?.split("\n## ")[0] ?? "";
    checkDuties(
      text,
      mode === "on"
        ? CHIEF_LIST_ON
        : {
            ...CHIEF_LIST_TRACKING,
            "The list is on trial.":
              "On Trial, Chief can show the list and record your asks and decisions",
            "Nothing else may rest on it.": "Chief only uses the list for those things on Trial",
          },
      section.replaceAll(/\s+/g, " "),
    );
    assert.isBelow(byteLength(text), 1_600);
  });

  it.each([
    { maySettings: true, toolLimitEnforced: true, quiet: true },
    { maySettings: true, toolLimitEnforced: false, quiet: true },
    { maySettings: false, toolLimitEnforced: true, quiet: true },
    { maySettings: false, toolLimitEnforced: false, quiet: true },
    { maySettings: true, toolLimitEnforced: true, quiet: false },
    { maySettings: true, toolLimitEnforced: false, quiet: false },
    { maySettings: false, toolLimitEnforced: true, quiet: false },
    { maySettings: false, toolLimitEnforced: false, quiet: false },
  ])(
    "keeps the brief intact with settings $maySettings, enforcement $toolLimitEnforced and quiet $quiet",
    (input) => {
      const text = chiefRoleInstructions(input);
      checkDuties(text, {
        ...CHIEF,
        ...(input.quiet ? CHIEF_QUIET : {}),
        ...(input.maySettings ? CHIEF_MAY_CHANGE_SETTINGS : CHIEF_MAY_NOT_CHANGE_SETTINGS),
        ...(input.toolLimitEnforced ? LIMIT_ENFORCED : LIMIT_PARTLY_ENFORCED),
      });
      const ordinary = chiefRoleInstructions({ ...input, quiet: false });
      assert.isAtMost(byteLength(text) - byteLength(ordinary), 370);
      assert.isBelow(byteLength(text), COORDINATOR_CONTEXT_MAX_BYTES);
      assert.equal(coordinatorContextText(text), text);
      const withList = chiefRoleInstructions({ ...input, listOn: true });
      assert.equal(
        withList,
        text.replace(
          "On every wake, use `chief_overview` to check every initiative.",
          "On every wake, read `rucode_chief_list`, first what isn't moving.",
        ),
      );
      assert.isBelow(byteLength(withList), COORDINATOR_CONTEXT_MAX_BYTES);
      assert.equal(coordinatorContextText(withList), withList);
    },
  );
});

describe("Workspace coordinator", () => {
  it.each([true, false])("accounts for every driver with hasChief=%s", (hasChief) => {
    const role = coordinatorRoleInstructions({ hasChief });
    const oversight = coordinatorOversightInstructions({ hasChief });
    checkDuties(
      `${role}\n${oversight}`,
      {
        ...COORDINATOR,
        ...(hasChief ? COORDINATOR_WITH_CHIEF : COORDINATOR_WITHOUT_CHIEF),
      },
      `${guide} ${coordinatorGuide.replaceAll(/\s+/g, " ")}`,
    );
    assert.isAtMost(byteLength(role), 2_400);
    assert.equal(coordinatorContextText(role), role);
    assert.equal(coordinatorContextText(oversight), oversight);
  });

  it("explains the check of a driver's start", () => {
    checkDuties(DRIVER_START_CHECK, DRIVER_START);
  });

  it("routes both out-of-grant calls and person-only steps to Chief alone", () => {
    const text = `${coordinatorRoleInstructions({ hasChief: true })}\n${coordinatorOversightInstructions({ hasChief: true })}`;
    assert.notMatch(text, /raise (a call|one) card/i);
    assert.notMatch(text, /(?<!never )\bask (Biruk|the person|the user)\b/i);
  });
});

it("keeps planning threads short", () => {
  checkDuties(PLANNING_READING_RULE, PLANNING);
});
