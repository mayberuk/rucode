import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import {
  environmentDisplayLabel,
  groupEnvironmentsByMachine,
  writtenMachineNames,
} from "./machineIdentity.ts";

const personal = {
  environmentId: EnvironmentId.make("personal"),
  label: "Personal server",
  machineKey: "devbox-key",
  machineLabel: "devbox",
  login: "biruk",
  devServer: false,
};
const work = {
  ...personal,
  environmentId: EnvironmentId.make("work"),
  label: "Work server",
  login: "work",
};
const dev = {
  ...personal,
  environmentId: EnvironmentId.make("dev"),
  label: "Dev server",
  devServer: true,
};
const other = {
  ...personal,
  environmentId: EnvironmentId.make("other"),
  label: "Other server",
  machineKey: "other-key",
  machineLabel: "otherbox",
};

describe("writtenMachineNames", () => {
  it("means the chat's own login, and leaves out a machine with several logins elsewhere", () => {
    const named = (entry: typeof personal) => ({
      environmentId: entry.environmentId,
      label: entry.machineLabel,
    });
    const all = [personal, work, other];
    expect(writtenMachineNames(all, work.environmentId)).toEqual([named(work), named(other)]);
    expect(writtenMachineNames(all, other.environmentId)).toEqual([named(other)]);
  });
});

describe("environmentDisplayLabel", () => {
  it("uses the machine and each login for two known non-dev siblings", () => {
    expect(environmentDisplayLabel(personal, [personal, work])).toBe("devbox · biruk");
    expect(environmentDisplayLabel(work, [work, personal])).toBe("devbox · work");
  });

  it.each([
    { name: "no known entries", entry: personal, all: [], expected: "Personal server" },
    { name: "only itself", entry: personal, all: [personal], expected: "Personal server" },
    {
      name: "a duplicate of itself",
      entry: personal,
      all: [personal, { ...personal }],
      expected: "Personal server",
    },
    {
      name: "a different machine",
      entry: personal,
      all: [personal, other],
      expected: "Personal server",
    },
    {
      name: "only a dev sibling",
      entry: personal,
      all: [personal, dev],
      expected: "Personal server",
    },
    {
      name: "the dev server itself",
      entry: dev,
      all: [dev, personal, work],
      expected: "Dev server",
    },
    {
      name: "shared null keys",
      entry: { ...personal, machineKey: null },
      all: [{ ...work, machineKey: null }],
      expected: "Personal server",
    },
    {
      name: "a missing login",
      entry: { ...personal, login: null },
      all: [work],
      expected: "Personal server",
    },
    {
      name: "a missing machine label",
      entry: { ...personal, machineLabel: null },
      all: [work],
      expected: "Personal server",
    },
    {
      name: "a known sibling awaiting its login",
      entry: personal,
      all: [{ ...work, login: null }],
      expected: "devbox · biruk",
    },
  ])("returns $expected with $name", ({ entry, all, expected }) => {
    expect(environmentDisplayLabel(entry, all)).toBe(expected);
  });
});

describe("groupEnvironmentsByMachine", () => {
  it("returns no groups for an empty catalog", () => {
    expect(groupEnvironmentsByMachine([])).toEqual([]);
  });

  it("keeps dev and non-dev entries under their machine and preserves discovery order", () => {
    expect(groupEnvironmentsByMachine([dev, other, personal, work])).toEqual([
      { machineKey: "devbox-key", machineLabel: "devbox", logins: [dev, personal, work] },
      { machineKey: "other-key", machineLabel: "otherbox", logins: [other] },
    ]);
  });

  it("keeps entries with null keys in their own groups even when their labels match", () => {
    const first = { ...personal, machineKey: null };
    const second = { ...work, machineKey: null };
    expect(groupEnvironmentsByMachine([first, personal, second, work])).toEqual([
      { machineKey: null, machineLabel: "devbox", logins: [first] },
      { machineKey: "devbox-key", machineLabel: "devbox", logins: [personal, work] },
      { machineKey: null, machineLabel: "devbox", logins: [second] },
    ]);
  });

  it("uses the environment label if no member has a machine label", () => {
    const legacy = { ...personal, machineKey: null, machineLabel: null, login: null };
    expect(groupEnvironmentsByMachine([legacy])).toEqual([
      { machineKey: null, machineLabel: "Personal server", logins: [legacy] },
    ]);
  });

  it("uses a known machine label when the first member has none", () => {
    const missing = { ...personal, machineLabel: null };
    expect(groupEnvironmentsByMachine([missing, work])).toEqual([
      { machineKey: "devbox-key", machineLabel: "devbox", logins: [missing, work] },
    ]);
  });
});
