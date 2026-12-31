import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import { agentRun, ROLE_SETUP, threadRole, type RoleThread } from "./ThreadRole.ts";

const chiefThreadId = ThreadId.make("chief");
const coordinatorThreadId = ThreadId.make("coordinator");
const id = ThreadId.make("thread");
const thread: RoleThread = {
  id,
  createdBy: "agent",
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
};
const delegated: RoleThread = {
  ...thread,
  lineage: {
    rootThreadId: coordinatorThreadId,
    parentThreadId: coordinatorThreadId,
    relationshipToParent: "subagent",
  },
};

describe("threadRole", () => {
  it.each([
    {
      name: "Chief also selected as coordinator",
      input: { ...delegated, id: chiefThreadId },
      coordinator: chiefThreadId,
      person: true,
      expected: "chief",
    },
    {
      name: "coordinator with delegated lineage",
      input: { ...delegated, id: coordinatorThreadId },
      coordinator: coordinatorThreadId,
      person: true,
      expected: "coordinator",
    },
    {
      name: "local delegated helper",
      input: delegated,
      coordinator: coordinatorThreadId,
      person: true,
      expected: "helper",
    },
    {
      name: "linked delegated helper",
      input: {
        ...thread,
        delegatedFrom: {
          environmentId: EnvironmentId.make("linked"),
          threadId: coordinatorThreadId,
          title: "Parent",
        },
      },
      coordinator: coordinatorThreadId,
      person: true,
      expected: "helper",
    },
    {
      name: "system evidence helper with a parent",
      input: {
        ...thread,
        createdBy: "system",
        lineage: { ...thread.lineage, parentThreadId: coordinatorThreadId },
      },
      coordinator: coordinatorThreadId,
      person: true,
      expected: "helper",
    },
    {
      name: "person's fork with a parent",
      input: {
        ...thread,
        createdBy: "user",
        lineage: { ...delegated.lineage, relationshipToParent: "fork" },
      },
      coordinator: coordinatorThreadId,
      person: true,
      expected: "own-chat",
    },
    { name: "agent chat", input: thread, coordinator: null, person: false, expected: "agent-chat" },
  ] as const)("classifies $name", ({ input, coordinator, person, expected }) => {
    expect(
      threadRole(input, {
        chiefThreadId,
        coordinatorThreadId: coordinator,
        startedByPerson: person,
      }),
    ).toBe(expected);
  });

  it.each([
    {
      role: "chief",
      restartTokens: 400000,
      keepLarger: false,
      disallowedTools: [],
      skillListChars: null,
      runsAsAgent: false,
    },
    {
      role: "own-chat",
      restartTokens: 400000,
      keepLarger: true,
      disallowedTools: [],
      skillListChars: null,
      runsAsAgent: false,
    },
    {
      role: "coordinator",
      restartTokens: 333000,
      keepLarger: false,
      disallowedTools: ["Workflow", "ReportFindings"],
      skillListChars: 8000,
      runsAsAgent: true,
    },
    {
      role: "agent-chat",
      restartTokens: 333000,
      keepLarger: false,
      disallowedTools: ["Workflow", "ReportFindings"],
      skillListChars: 8000,
      runsAsAgent: true,
    },
    {
      role: "helper",
      restartTokens: 300000,
      keepLarger: false,
      disallowedTools: ["Workflow", "ReportFindings", "ScheduleWakeup"],
      skillListChars: 8000,
      runsAsAgent: true,
    },
  ] as const)("sets up $role", ({ role, runsAsAgent, ...setup }) => {
    expect(ROLE_SETUP[role]).toEqual(setup);
    expect(agentRun(role)).toBe(runsAsAgent);
  });
});
