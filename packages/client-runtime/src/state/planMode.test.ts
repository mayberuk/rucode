import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { leavePlanMode, sendModes } from "./planMode.ts";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");

async function leave(result: AsyncResult.Success<void> | AsyncResult.Failure<void, Error>) {
  const requests: unknown[] = [];
  const errors: Array<string | null> = [];
  await leavePlanMode({
    environmentId,
    threadId,
    setInteractionMode: async (request) => {
      requests.push(request);
      return result;
    },
    resolve: mSource,
    onError: (detail) => errors.push(detail),
  });
  return { requests, errors };
}

describe("sendModes", () => {
  it("keeps a plan thread in Plan mode, whatever permissions were picked", () => {
    const thread = { runtimeMode: "full-access", interactionMode: "plan" } as const;
    expect(sendModes(thread, {})).toEqual(thread);
    expect(sendModes(thread, { runtimeMode: "approval-required" })).toEqual({
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  });
});

describe("leavePlanMode", () => {
  it("switches the thread back to the default mode", async () => {
    expect(await leave(AsyncResult.success(undefined))).toEqual({
      requests: [{ environmentId, input: { threadId, interactionMode: "default" } }],
      errors: [],
    });
  });

  it("reports a failed command, but not an interrupted one", async () => {
    const failed = await leave(AsyncResult.failure(Cause.fail(new Error("Offline."))));
    expect(failed.errors).toEqual(["Offline."]);
    const interrupted = await leave(AsyncResult.failure(Cause.interrupt()));
    expect(interrupted.errors).toEqual([]);
  });
});
