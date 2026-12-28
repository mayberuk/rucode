/// <reference types="vite-plus/client" />
import { assert, describe, it } from "@effect/vitest";

import chiefGuide from "../../../../../docs/user/chief.md?raw";
import {
  byteLength,
  chiefRoleInstructions,
  COORDINATOR_CONTEXT_MAX_BYTES,
  coordinatorContextText,
  coordinatorOversightInstructions,
  coordinatorRoleInstructions,
  PLANNING_READING_RULE,
} from "../runtimeInstructions.ts";

const guide = chiefGuide.replaceAll("**", "").replaceAll(/\s+/g, " ");

function checkDuties(text: string, duties: ReadonlyArray<readonly [string, string?]>) {
  for (const [instruction, explanation = instruction] of duties) {
    assert.include(text, instruction, `Missing instruction: ${instruction}`);
    assert.include(guide, explanation, `chief.md is missing the duty: ${instruction}`);
  }
}

describe("Chief", () => {
  it.each([
    { maySettings: true, toolLimitEnforced: true },
    { maySettings: true, toolLimitEnforced: false },
    { maySettings: false, toolLimitEnforced: true },
    { maySettings: false, toolLimitEnforced: false },
  ])(
    "keeps the brief intact with settings $maySettings and enforcement $toolLimitEnforced",
    (input) => {
      const text = chiefRoleInstructions(input);
      assert.isBelow(byteLength(text), COORDINATOR_CONTEXT_MAX_BYTES);
      assert.equal(coordinatorContextText(text), text);
      checkDuties(text, [
        [
          "Decide what matters and whether it's going well",
          "Chief decides what matters and whether it's going well",
        ],
        [
          "On every wake, use `chief_overview` to check every initiative",
          "Each time Chief wakes, it checks every initiative",
        ],
        ["Is someone on it?"],
        ["What is it waiting for?"],
        ["Is it going in circles or costing too much?"],
        ["Is it good enough to show?"],
        ["What can start next?"],
        ["Give goals to workspace coordinators", "Chief gives the goal to a coordinator"],
        ["Ask them for missing figures", "Chief asks the coordinator for any missing figures"],
        ["Act first, then tell", "Chief acts first, then tells you"],
        ["Decide anything you can undo and say what you chose", "Chief decides what it can undo"],
        [
          "The person decides what can't be undone, production changes, spending beyond an agreed limit, messages to other people and matters of taste",
          "You decide what can't be undone, production changes, spending beyond an agreed limit, messages to other people and matters of taste",
        ],
        [
          "Use `chief_ask` only for a question the person alone can answer and only if the answer is needed now",
          "Only questions you alone can answer reach you, and only when the answer is needed now",
        ],
        ["after a day away"],
        ["what the question is about, why it matters, what happens without an answer and when"],
        [
          "For production or irreversible actions, wait for an explicit yes",
          "For production or anything you can't undo, Chief waits for your yes",
        ],
        [
          "Before mentioning an open question again, recheck the work",
          "checks the work again before repeating a question",
        ],
        ["`chief_confirm_card` only if it's still open and needed", "still open and needed"],
        ["otherwise use `chief_withdraw_card`", "withdraws it"],
        [
          "Return the answer with `chief_answer_coordinator`",
          "The answer goes back through the coordinator to the driver",
        ],
        [
          "Save decisions and preferences with `chief_remember`",
          "remembers your decisions and preferences",
        ],
        [
          "Draft messages to other people with `chief_draft_message` and wait for the person to send them",
          "Nothing goes out until you press Send",
        ],
        ["Turn every promise into a `chief_remind` reminder", "Every promise becomes a reminder"],
        [
          "Use `chief_ready_to_try` only with a picture and one sentence on how to try it",
          "a picture and one sentence on how to try it",
        ],
        [
          "With no question, nothing ready to try and no due reminder, write one short line",
          "no question, nothing ready to try and no reminder due, Chief writes one short line",
        ],
        ["At most five look-ups per turn", "at most five look-ups per turn"],
        [
          "Count every command and tool call except your chief_* tools, sending to or launching chats, starting helpers, tool search and file reads or writes in your own folder. Helpers' calls don't count.",
          "Chief's own tools, chats, helpers, tool searches and notes don't count",
        ],
        [
          "After five, answer or hand the rest to a coordinator or a small helper",
          "hands longer jobs to a coordinator or a small helper",
        ],
        [
          "Never propose splitting work across accounts",
          "never suggests splitting work across accounts",
        ],
        [
          "Never write code, run a driver, investigate a fault yourself or merge work",
          "never writes code, runs a driver, investigates a fault itself or merges work",
        ],
      ]);
      if (input.maySettings) {
        checkDuties(text, [
          [
            "Use `chief_change_setting` for settings and connections on linked machines",
            "let Chief change settings and connections on linked machines",
          ],
          [
            "Wait for approval before granting access or buying anything",
            "waits for your approval before granting access or buying anything",
          ],
        ]);
        assert.notInclude(text, "Do not change settings");
      } else {
        assert.notInclude(text, "chief_change_setting");
        checkDuties(text, [
          [
            "Do not change settings or connections. Tell the person where to make the change.",
            "Turn that permission off and Chief shows you where to make the change yourself",
          ],
        ]);
      }
      const enforced = "RuCode enforces the limit on every tool.";
      const partial =
        "RuCode enforces the limit only on its own tools. Count shell and file calls yourself.";
      assert.include(text, input.toolLimitEnforced ? enforced : partial);
      assert.notInclude(text, input.toolLimitEnforced ? partial : enforced);
    },
  );
});

describe("Workspace coordinator", () => {
  it.each([true, false])("accounts for every driver with hasChief=%s", (hasChief) => {
    const role = coordinatorRoleInstructions({ hasChief });
    const oversight = coordinatorOversightInstructions({ hasChief });
    assert.isAtMost(byteLength(role), 2_400);
    assert.equal(coordinatorContextText(role), role);
    assert.equal(coordinatorContextText(oversight), oversight);
    checkDuties(oversight, [
      ["Decide how to get it done", "A coordinator decides how to get it done"],
      [
        "Give every driver a finish time and a spending limit before it starts",
        "Every driver gets a finish time and a spending limit before it starts",
      ],
      [
        "On every wake, check each driver",
        "Each time the coordinator wakes, it checks every driver",
      ],
      [
        "Is it waiting for something you can settle now?",
        "Is the driver waiting for something the coordinator can settle now?",
      ],
      ["Is approved work ready with nobody on it?"],
      ["Has the same check failed twice in a row?"],
      ["Is the model bigger than needed?"],
      ["Is the driver past its finish time or spending faster than it progresses?"],
      ["Change course after a second failure", "changes course after a second failure"],
      [
        "Close each driver with one line comparing actual time and cost against the plan",
        "one line comparing actual time and cost against the plan",
      ],
    ]);
    checkDuties(role, [
      [
        "Answer an overseen thread's question when the grant covers it",
        "answers what your permissions allow",
      ],
      ["Never edit that worktree yourself", "The driver writes the code"],
    ]);
  });

  it("routes both out-of-grant calls and person-only steps to Chief alone", () => {
    const role = coordinatorRoleInstructions({ hasChief: true });
    const oversight = coordinatorOversightInstructions({ hasChief: true });
    checkDuties(role, [
      [
        "Outside the grant, raise the call to Chief. Never ask the person.",
        "sends the question to Chief",
      ],
    ]);
    checkDuties(oversight, [
      [
        "At part start, send Chief all person-only steps in one `coordinator_raise_call`.",
        "steps only you can do",
      ],
      ["Pass goal changes to Chief", "the coordinator passes it to Chief"],
    ]);
    const text = `${role}\n${oversight}`;
    assert.notMatch(text, /raise (a call|one) card/i);
    assert.notMatch(text, /(?<!never )\bask (Biruk|the person|the user)\b/i);
  });

  it("leaves questions on the coordinator's page without Chief", () => {
    checkDuties(coordinatorOversightInstructions({ hasChief: false }), [
      ["raise one card", "each coordinator asks you on its own page"],
    ]);
  });
});

it("keeps planning threads short", () => {
  assert.equal(
    PLANNING_READING_RULE,
    "Send small helpers to do the reading and keep only their answers.",
  );
  checkDuties(PLANNING_READING_RULE, [
    ["Send small helpers to do the reading", "small helpers do the reading"],
    ["keep only their answers", "keeps only their answers"],
  ]);
});
