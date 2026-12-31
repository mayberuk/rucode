import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { leavePlanMode } from "./planMode.ts";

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
