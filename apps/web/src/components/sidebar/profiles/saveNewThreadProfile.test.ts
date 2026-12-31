import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProfile } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { saveNewThreadProfile } from "./saveNewThreadProfile";

const environmentId = EnvironmentId.make("home");
const threadId = ThreadId.make("new-chat");

const profile = (id: string): SidebarProfile => ({
  id,
  name: id,
  icon: "house",
  iconColor: "violet",
  theme: null,
  environmentIds: [],
  coordinatorEnvironmentId: null,
});
const profiles = [profile("personal"), profile("work")];

function recordSetTag(result: AsyncResult.AsyncResult<unknown, unknown>) {
  const calls: unknown[] = [];
  return {
    calls,
    setTag: async (target: unknown) => {
      calls.push(target);
      return result;
    },
  };
}

const tagged = (tag: string) => ({ environmentId, input: { threadId, tag, tagged: true } });

describe("saving a new chat in a workspace", () => {
  it.each([
    ["the workspace open at send", profiles, "work", [tagged("profile:work")]],
    ["no workspaces set up", [], "work", []],
    ["no open workspace", profiles, null, []],
  ])("with %s", async (_name, list, activeProfileId, expected) => {
    const { calls, setTag } = recordSetTag(AsyncResult.success({ sequence: 1 }));
    await saveNewThreadProfile({
      environmentId,
      threadId,
      activeProfileId,
      profiles: list,
      setTag,
    });
    expect(calls).toEqual(expected);
  });

  it("resolves when the tag is refused, without trying again", async () => {
    const { calls, setTag } = recordSetTag(AsyncResult.failure(Cause.fail(new Error("refused"))));
    await expect(
      saveNewThreadProfile({
        environmentId,
        threadId,
        activeProfileId: "work",
        profiles,
        setTag,
      }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([tagged("profile:work")]);
  });
});
