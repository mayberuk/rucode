import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { ProjectToolkit } from "../project/tools.ts";
import { OrchestratorToolkit } from "./tools.ts";

const decodeSend = Schema.decodeUnknownExit(OrchestratorToolkit.tools.t3_thread_send.successSchema);
it("only batched coordinator sends can omit the run and status", () => {
  const result = { threadId: "thread:coordinator", messageId: "message:1", note: "Queued" };
  expect(OrchestratorToolkit.tools.t3_thread_send.description).toMatch(/coordinator.*batched/i);
  expect(Exit.isSuccess(decodeSend({ ...result, delivery: "batched" }))).toBe(true);
  expect(Exit.isFailure(decodeSend({ ...result, delivery: "queued" }))).toBe(true);
});

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

// A model picks between the two handoffs by description alone, so each must name the other.
it("points t3_thread_handoff and t3_thread_fresh_handoff at each other", () => {
  const { t3_thread_handoff: move, t3_thread_fresh_handoff: fresh } = OrchestratorToolkit.tools;
  expect(fresh.description).toContain("t3_thread_handoff");
  expect(move.description).toContain("t3_thread_fresh_handoff");
  const schema = Tool.getJsonSchema(fresh) as {
    readonly required: ReadonlyArray<string>;
    readonly properties: Readonly<Record<string, unknown>>;
  };
  expect(schema.required).toEqual(["file"]);
  expect(Object.keys(schema.properties).toSorted()).toEqual([
    "account",
    "file",
    "pool",
    "targetEnvironmentId",
    "targetProjectId",
    "threadId",
    "title",
  ]);
});

it("refuses a t3_thread_fresh_handoff without a file", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_fresh_handoff.parametersSchema,
  );
  expect(Exit.isFailure(decode({}))).toBe(true);
  expect(Exit.isFailure(decode({ file: "  " }))).toBe(true);
  expect(Exit.isSuccess(decode({ file: "/tmp/handoff.md" }))).toBe(true);
});

it("asks for a model on delegate_task and on every create_threads entry", () => {
  const { delegate_task: delegate, create_threads: create } = OrchestratorToolkit.tools;
  expect(delegate.description).toContain("Needs `target.model` unless");
  expect(create.description).toContain("Each entry needs `target.model` unless");
});

it("accepts the same optional work and quoted model fields on launches and batch entries", () => {
  const decodeCreate = Schema.decodeUnknownSync(
    OrchestratorToolkit.tools.create_threads.parametersSchema,
  );
  const quote = "  Use Opus for this.  ";
  const threads = [
    { work: "agreed-plan" },
    { work: "analysis-or-decision", modelFromPerson: quote },
    {},
  ] as const;
  expect(decodeCreate({ threads }).threads).toEqual(threads);
  expect(decodeLaunch({ ...threads[1] })).toEqual(threads[1]);
  expect(() => decodeCreate({ threads: [{ work: "research" }] })).toThrow();
  expect(() => decodeLaunch({ modelFromPerson: "x".repeat(201) })).toThrow();
});

const decodeDelegate = Schema.decodeSync(OrchestratorToolkit.tools.delegate_task.parametersSchema);
const decodeLaunch = Schema.decodeSync(ProjectToolkit.tools.t3_thread_launch.parametersSchema);

it("decodes an account name and pool id on delegation and launch inputs", () => {
  const choice = { account: "Personal spare", pool: "pool-personal" };
  expect(
    decodeDelegate({
      task: "Check the report",
      target: JSON.stringify({ model: "gpt-5", ...choice }),
    }).target,
  ).toEqual({ model: "gpt-5", ...choice });
  expect(decodeLaunch({ title: "Report", ...choice })).toEqual({ title: "Report", ...choice });
});
