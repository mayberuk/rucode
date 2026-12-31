import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, expect, it } from "@effect/vitest";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstallationGate from "../../../../apps/server/src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../../../apps/server/src/provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../../../apps/server/src/serverSettings.ts";
import * as SourceControlProviderRegistry from "../../../../apps/server/src/sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../../../apps/server/src/textGeneration/TextGeneration.ts";
import * as TextGenerators from "../../../../apps/server/src/textGeneration/TextGenerators.ts";
import type { ProviderInstance } from "./driver.ts";
import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";
import { ProjectActionsOutput } from "./textGenerationPrompts.ts";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

const recapInput = {
  cwd: process.cwd(),
  modelSelection: { instanceId: ProviderInstanceId.make("acme-provider"), model: "acme-model" },
  context: "USER:\nAdd a recap\n\nASSISTANT:\nWhere should it appear?",
  includedMessageCount: 2,
  totalMessageCount: 2,
};

it.effect("sends the recap context and normalizes the runner's reply", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) => {
      assert.strictEqual(request.operation, "generateThreadRecap");
      assert.include(request.prompt, recapInput.context);
      return decodeJsonReply(
        request,
        "Stub",
        JSON.stringify({
          about: "  Add a thread recap.  ",
          decided: [
            "  Use plain language  ",
            "  ",
            "  Keep it short  ",
            "  Include the latest ask  ",
            "  Extra decision  ",
          ],
          open: [
            "  Where to show it?  ",
            "\t",
            "  When to refresh it?  ",
            "  Who can see it?  ",
            "  Extra question  ",
          ],
          lastAsk: "  Add a recap.  ",
          lastReply: "  Where should\nit appear?  ",
        }),
      );
    });

    const recap = yield* textGeneration.generateThreadRecap(recapInput);

    assert.deepEqual(recap, {
      about: "Add a thread recap.",
      decided: ["Use plain language", "Keep it short", "Include the latest ask"],
      open: ["Where to show it?", "When to refresh it?", "Who can see it?"],
      lastAsk: "Add a recap.",
      lastReply: "Where should it appear?",
    });
  }),
);

it.effect.each([
  {
    field: "decided",
    lists: {
      decided: [
        "  Use plain language  ",
        "  ",
        "  Keep it short  ",
        "  Include the latest ask  ",
        "  Extra decision  ",
      ],
      open: [],
    },
    expected: {
      decided: ["Use plain language", "Keep it short", "Include the latest ask"],
      open: [],
    },
  },
  {
    field: "open",
    lists: {
      decided: ["Use plain language"],
      open: [
        "  Where to show it?  ",
        "\t",
        "  When to refresh it?  ",
        "  Who can see it?  ",
        "  Extra question  ",
      ],
    },
    expected: {
      decided: ["Use plain language"],
      open: ["Where to show it?", "When to refresh it?", "Who can see it?"],
    },
  },
])("normalizes a recap with only $field over the cap", ({ lists, expected }) =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(
        request,
        "Stub",
        JSON.stringify({ about: "", ...lists, lastAsk: "", lastReply: "" }),
      ),
    );

    const { decided, open } = yield* textGeneration.generateThreadRecap(recapInput);

    assert.deepEqual({ decided, open }, expected);
  }),
);

const projectActionsInput = {
  cwd: "/home/user/acme/app",
  projectName: "acme-app",
  projectContext: "package.json scripts\ndev: acme-dev\ntest: acme-test\nbuild: acme-build",
  existingCommands: ["pnpm run lint"],
  modelSelection: { instanceId: ProviderInstanceId.make("acme-provider"), model: "acme-model" },
};

it.effect.each([
  { name: "default deadline", responseTimeout: "1 second", timesResponse: undefined, fails: true },
  { name: "zero deadline", responseTimeout: "0 seconds", timesResponse: false, fails: true },
  {
    name: "answer before deadline",
    responseTimeout: "3 seconds",
    timesResponse: false,
    fails: false,
  },
  { name: "no deadline", responseTimeout: undefined, timesResponse: undefined, fails: false },
  { name: "runner owns deadline", responseTimeout: "1 second", timesResponse: true, fails: false },
] as const)("generates a branch name with $name", ({ responseTimeout, timesResponse, fails }) =>
  Effect.gen(function* () {
    const textGeneration = fromRunner(
      "Stub",
      (request) =>
        Effect.sleep("2 seconds").pipe(
          Effect.andThen(decodeJsonReply(request, "Stub", '{"branch":"feature/add-check"}')),
        ),
      timesResponse === undefined ? undefined : { timesResponse },
    );
    const fiber = yield* Effect.forkChild(
      textGeneration
        .generateBranchName({
          cwd: projectActionsInput.cwd,
          message: "Add a check",
          modelSelection: projectActionsInput.modelSelection,
          responseTimeout,
        })
        .pipe(Effect.result),
    );
    yield* TestClock.adjust("2 seconds");
    const result = yield* Fiber.join(fiber);

    if (fails) {
      assert(result._tag === "Failure");
      assert.instanceOf(result.failure, TextGenerationError);
      assert.strictEqual(result.failure.operation, "generateBranchName");
      assert.strictEqual(result.failure.detail, `Timed out after ${responseTimeout}.`);
    } else {
      assert(result._tag === "Success");
      assert.deepEqual(result.success, { branch: "feature/add-check" });
    }
  }),
);

it.effect("sends the project actions request once and trims both ends of every field", () =>
  Effect.gen(function* () {
    let requests = 0;
    const textGeneration = fromRunner("TextGenerator", (request) => {
      requests += 1;
      assert.strictEqual(request.operation, "generateProjectActions");
      assert.strictEqual(request.cwd, "/home/user/acme/app");
      assert.deepEqual(request.modelSelection, {
        instanceId: ProviderInstanceId.make("acme-provider"),
        model: "acme-model",
      });
      assert.include(
        request.prompt,
        "BEGIN PROJECT CONTEXT\npackage.json scripts\ndev: acme-dev\ntest: acme-test\nbuild: acme-build\nEND PROJECT CONTEXT",
      );
      assert.include(request.prompt, '"pnpm run lint"');
      assert.strictEqual<unknown>(request.outputSchema, ProjectActionsOutput);
      return decodeJsonReply(
        request,
        "Stub",
        '{"actions":[{"name":"  Start App  ","command":"  pnpm run dev  ","icon":"  play  "},{"name":"  Run Tests  ","command":"  pnpm run test  ","icon":"  test  "},{"name":"  Build App  ","command":"  pnpm run build  ","icon":"  build  "}]}',
      );
    });

    assert.deepEqual(yield* textGeneration.generateProjectActions(projectActionsInput), {
      actions: [
        { name: "Start App", command: "pnpm run dev", icon: "play" },
        { name: "Run Tests", command: "pnpm run test", icon: "test" },
        { name: "Build App", command: "pnpm run build", icon: "build" },
      ],
    });
    assert.strictEqual(requests, 1);
  }),
);

it.effect("returns an empty action list from a valid reply", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("TextGenerator", (request) =>
      decodeJsonReply(request, "Stub", '{"actions":[]}'),
    );

    assert.deepEqual(yield* textGeneration.generateProjectActions(projectActionsInput), {
      actions: [],
    });
  }),
);

it.effect("preserves all four schema-valid entries including duplicate and unknown icons", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("TextGenerator", (request) =>
      decodeJsonReply(
        request,
        "Stub",
        '{"actions":[{"name":"Run Tests","command":"make test","icon":"test"},{"name":"Run Tests","command":"make test","icon":"test"},{"name":"Lint App","command":"make lint","icon":"unknown"},{"name":" ","command":" ","icon":" "}]}',
      ),
    );

    assert.deepEqual(yield* textGeneration.generateProjectActions(projectActionsInput), {
      actions: [
        { name: "Run Tests", command: "make test", icon: "test" },
        { name: "Run Tests", command: "make test", icon: "test" },
        { name: "Lint App", command: "make lint", icon: "unknown" },
        { name: "", command: "", icon: "" },
      ],
    });
  }),
);

it.effect(
  "sends repeated concurrent project actions requests independently through the runner",
  () =>
    Effect.gen(function* () {
      let requests = 0;
      const textGeneration = fromRunner("TextGenerator", (request) => {
        requests += 1;
        return decodeJsonReply(
          request,
          "Stub",
          '{"actions":[{"name":"Start App","command":"pnpm run dev","icon":"play"}]}',
        );
      });

      assert.deepEqual(
        yield* Effect.all(
          [
            textGeneration.generateProjectActions(projectActionsInput),
            textGeneration.generateProjectActions(projectActionsInput),
          ],
          { concurrency: 2 },
        ),
        [
          { actions: [{ name: "Start App", command: "pnpm run dev", icon: "play" }] },
          { actions: [{ name: "Start App", command: "pnpm run dev", icon: "play" }] },
        ],
      );
      assert.strictEqual(requests, 2);
    }),
);

it.effect.each([
  ["non-JSON text", "No structured reply"],
  ["empty text", ""],
  ["broken JSON", '{"actions":[}'],
  ["missing actions", "{}"],
  ["non-array actions", '{"actions":{}}'],
  ["missing name", '{"actions":[{"command":"make test","icon":"test"}]}'],
  ["missing command", '{"actions":[{"name":"Run Tests","icon":"test"}]}'],
  ["missing icon", '{"actions":[{"name":"Run Tests","command":"make test"}]}'],
  ["non-string name", '{"actions":[{"name":3,"command":"make test","icon":"test"}]}'],
  ["non-string command", '{"actions":[{"name":"Run Tests","command":false,"icon":"test"}]}'],
  ["non-string icon", '{"actions":[{"name":"Run Tests","command":"make test","icon":null}]}'],
] as const)("rejects a project actions reply with %s", ([, reply]) =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("TextGenerator", (request) =>
      decodeJsonReply(request, "Stub", reply),
    );

    const error = yield* Effect.flip(textGeneration.generateProjectActions(projectActionsInput));

    assert.instanceOf(error, TextGenerationError);
    assert.strictEqual(error.operation, "generateProjectActions");
  }),
);

it.effect.each([false, true])("server project actions with provider support %s", (supported) =>
  Effect.gen(function* () {
    let modelCalls = 0;
    const { generateProjectActions, ...otherOperations } = fromRunner(
      "TextGenerator",
      (request) => {
        modelCalls += 1;
        return decodeJsonReply(
          request,
          "Stub",
          '{"actions":[{"name":"Run Tests","command":"make test","icon":"test"}]}',
        );
      },
    );
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([]),
            getInstance: (id) => {
              assert.strictEqual(id, ProviderInstanceId.make("acme-provider"));
              return Effect.succeed({
                textGeneration: {
                  ...otherOperations,
                  ...(supported ? { generateProjectActions } : {}),
                },
              } as ProviderInstance);
            },
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({}),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () =>
              Effect.die("Project actions should not resolve source control links"),
          }),
          Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
          ProviderInstallationGate.layer,
        ),
      ),
    );
    if (!service.generateProjectActions) {
      return yield* Effect.die("The server must implement generateProjectActions");
    }
    const result = service.generateProjectActions(projectActionsInput);

    if (supported) {
      assert.deepEqual(yield* result, {
        actions: [{ name: "Run Tests", command: "make test", icon: "test" }],
      });
      assert.strictEqual(modelCalls, 1);
    } else {
      const error = yield* Effect.flip(result);
      assert.instanceOf(error, TextGenerationError);
      assert.strictEqual(error.operation, "generateProjectActions");
      assert.strictEqual(
        error.detail,
        "This model's provider cannot suggest project actions. Choose another model for generated text in Settings.",
      );
      assert.strictEqual(modelCalls, 0);
    }
  }),
);

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

const noteInput = {
  cwd: "/home/user/acme/app",
  said: "the sidebar flickers when I switch threads",
  flag: false,
  today: "2026-12-25",
  threadTitle: null,
  threadContext: null,
  repository: null,
  repositories: [],
  candidates: [
    { id: "note-1", title: "Copy button does nothing", said: "copy is broken" },
    { id: "note-2", title: "Sidebar blinks", said: "the list blinks" },
  ],
  modelSelection: { instanceId: ProviderInstanceId.make("acme-provider"), model: "acme-model" },
};

const noteReply = {
  title: "Sidebar flickers when switching threads",
  kind: "problem",
  gist: "The thread list goes blank for a moment.",
  want: "The list stays still.",
  where: "The left sidebar",
  done: ["Nothing blinks.", "The list keeps its place."],
  ask: null,
  blocks: null,
  repository: null,
  repeatOf: null,
};

const phoneAsk = {
  question: "Does it happen on your phone too?",
  line: "where",
  answers: [
    { label: "Yes", sentence: "The sidebar on laptop and phone." },
    { label: "No", sentence: "The sidebar on the laptop only." },
  ],
};

const writeUpFrom = (reply: string) =>
  fromRunner("Stub", (request) => {
    assert.strictEqual(request.operation, "generateNoteWriteUp");
    assert.strictEqual(request.cwd, noteInput.cwd);
    assert.deepEqual(request.modelSelection, noteInput.modelSelection);
    assert.include(request.prompt, noteInput.said);
    return decodeJsonReply(request, "Stub", reply);
  }).generateNoteWriteUp(noteInput);

it.effect("trims a note write-up and cuts it to its limits", () =>
  Effect.gen(function* () {
    const writeUp = yield* writeUpFrom(
      JSON.stringify({
        title: `  ${"T".repeat(100)}  `,
        kind: "idea",
        gist: "  A list that\nstays still.  ",
        want: "  No blinking.  ",
        where: "  The sidebar  ",
        done: [" One. ", "  ", " Two. ", " Three. ", " Four. "],
        ask: {
          question: "  Where?  ",
          line: "where",
          answers: [
            { label: " A ", sentence: " First. " },
            { label: " B ", sentence: " Second. " },
            { label: " C ", sentence: " Third. " },
            { label: " D ", sentence: " Fourth. " },
          ],
        },
        blocks: "  Recap 2  ",
        repository: { name: " acme/storefront ", quote: " the\nshop " },
        repeatOf: " note-2 ",
      }),
    );

    assert.deepEqual(writeUp, {
      title: "T".repeat(80),
      kind: "idea",
      gist: "A list that stays still.",
      want: "No blinking.",
      where: "The sidebar",
      done: ["One.", "Two.", "Three."],
      ask: {
        question: "Where?",
        line: "where",
        answers: [
          { label: "A", sentence: "First." },
          { label: "B", sentence: "Second." },
          { label: "C", sentence: "Third." },
        ],
      },
      blocks: "Recap 2",
      repository: { name: "acme/storefront", quote: "the shop" },
      repeatOf: "note-2",
    });
  }),
);

it.effect.each([
  { name: "a repeat that was not a candidate", field: { repeatOf: "note-3" } },
  { name: "an empty repeat", field: { repeatOf: "" } },
  { name: "a blank blocked job", field: { blocks: "  " } },
  {
    name: "a repository without its quote",
    field: { repository: { name: "acme/app", quote: " " } },
  },
  {
    name: "a question with one answer",
    field: { ask: { ...phoneAsk, answers: phoneAsk.answers.slice(0, 1) } },
  },
  {
    name: "a question with a blank answer label",
    field: {
      ask: { ...phoneAsk, answers: [phoneAsk.answers[0], { label: " ", sentence: "Only." }] },
    },
  },
  {
    name: "a question with a blank answer sentence",
    field: {
      ask: { ...phoneAsk, answers: [phoneAsk.answers[0], { label: "No", sentence: " " }] },
    },
  },
  { name: "a blank question", field: { ask: { ...phoneAsk, question: " " } } },
])("returns null for $name", ({ field }) =>
  Effect.gen(function* () {
    const writeUp = yield* writeUpFrom(JSON.stringify({ ...noteReply, ...field }));

    assert.deepEqual<unknown>(writeUp, noteReply);
  }),
);

it.effect("keeps a write-up that names no place and holds one check", () =>
  Effect.gen(function* () {
    const thin = { ...noteReply, where: "", done: ["Only."] };
    const writeUp = yield* writeUpFrom(JSON.stringify(thin));

    assert.deepEqual<unknown>(writeUp, thin);
  }),
);

it.effect("keeps a question with two answers", () =>
  Effect.gen(function* () {
    const writeUp = yield* writeUpFrom(JSON.stringify({ ...noteReply, ask: phoneAsk }));

    assert.deepEqual<unknown>(writeUp, { ...noteReply, ask: phoneAsk });
  }),
);

it.effect.each([
  { name: "no JSON", reply: "No structured reply" },
  { name: "a missing title", reply: JSON.stringify({ ...noteReply, title: undefined }) },
  { name: "an unknown kind", reply: JSON.stringify({ ...noteReply, kind: "task" }) },
  {
    name: "a question about an unknown line",
    reply: JSON.stringify({ ...noteReply, ask: { ...phoneAsk, line: "title" } }),
  },
  { name: "a blank title", reply: JSON.stringify({ ...noteReply, title: " " }) },
  { name: "a blank gist", reply: JSON.stringify({ ...noteReply, gist: " " }) },
  { name: "a blank want", reply: JSON.stringify({ ...noteReply, want: " " }) },
  { name: "no checks", reply: JSON.stringify({ ...noteReply, done: [" "] }) },
])("fails a note write-up reply with $name", ({ reply }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(writeUpFrom(reply));

    assert.instanceOf(error, TextGenerationError);
    assert.strictEqual(error.operation, "generateNoteWriteUp");
  }),
);

const repeatInput = {
  cwd: "/home/user/acme/app",
  report: { said: "the sidebar flickers again", at: "2026-12-25T10:00:00Z" },
  fixed: {
    title: "Sidebar flickers",
    said: "the sidebar flickers",
    gist: "The list blinks.",
    want: "It stays still.",
    where: "The sidebar",
    done: ["Nothing blinks."],
    closedAt: "2026-12-20T10:00:00Z",
  },
  built: {
    label: "#12",
    title: "Keep the list mounted",
    description: "The list is no longer remounted.",
    files: ["apps/web/src/Sidebar.tsx"],
  },
  modelSelection: { instanceId: ProviderInstanceId.make("acme-provider"), model: "acme-model" },
};

const repeatReply = {
  verdict: "same",
  reason: "The list blinks again where it was fixed.",
  tryIt: "Run the sidebar test.",
};

const repeatCheckFrom = (reply: string) =>
  fromRunner("Stub", (request) => {
    assert.strictEqual(request.operation, "checkNoteRepeat");
    assert.strictEqual(request.cwd, repeatInput.cwd);
    assert.deepEqual(request.modelSelection, repeatInput.modelSelection);
    assert.include(request.prompt, repeatInput.report.said);
    assert.include(request.prompt, repeatInput.built.description);
    return decodeJsonReply(request, "Stub", reply);
  }).checkNoteRepeat(repeatInput);

it.effect.each([
  { name: "keeps a way to try the same fault", field: {}, expected: {} },
  {
    name: "trims the reason and the way to try it",
    field: { reason: "  It blinks.  ", tryIt: "  Run it.  " },
    expected: { reason: "It blinks.", tryIt: "Run it." },
  },
  {
    name: "cuts the reason and the way to try it to 400 characters",
    field: { reason: "r".repeat(401), tryIt: "t".repeat(401) },
    expected: { reason: "r".repeat(400), tryIt: "t".repeat(400) },
  },
  {
    name: "drops an emoji that the 400 character cut would split",
    field: { reason: `${"r".repeat(399)}😀` },
    expected: { reason: "r".repeat(399) },
  },
  { name: "has no way to try when it is empty", field: { tryIt: "" }, expected: { tryIt: null } },
  { name: "has no way to try when it is blank", field: { tryIt: "  " }, expected: { tryIt: null } },
  { name: "has no way to try when it is null", field: { tryIt: null }, expected: { tryIt: null } },
  {
    name: "has no way to try a different fault",
    field: { verdict: "different" },
    expected: { verdict: "different", tryIt: null },
  },
  {
    name: "has no way to try an unsettled report",
    field: { verdict: "unsure" },
    expected: { verdict: "unsure", tryIt: null },
  },
])("a note repeat check $name", ({ field, expected }) =>
  Effect.gen(function* () {
    const check = yield* repeatCheckFrom(JSON.stringify({ ...repeatReply, ...field }));

    assert.deepEqual<unknown>(check, { ...repeatReply, ...expected });
  }),
);

it.effect.each([
  { name: "no JSON", reply: "No structured reply" },
  { name: "another verdict", reply: JSON.stringify({ ...repeatReply, verdict: "maybe" }) },
  { name: "no reason", reply: JSON.stringify({ ...repeatReply, reason: undefined }) },
  { name: "a blank reason", reply: JSON.stringify({ ...repeatReply, reason: " " }) },
])("fails a note repeat check reply with $name", ({ reply }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(repeatCheckFrom(reply));

    assert.instanceOf(error, TextGenerationError);
    assert.strictEqual(error.operation, "checkNoteRepeat");
  }),
);

const planInput = {
  plan: "Invoice list, after Copy changes",
  estimate: { v: 1, type: "plan-estimate", planDigest: "9f2c4e1ab03d", likelyMinutes: 290 },
  otherWork: "Move billing to its own database",
  modelSelection: { instanceId: ProviderInstanceId.make("acme-provider"), model: "acme-model" },
} as const;

const finding = {
  question: 2,
  found: "Invoice list waits for Copy changes.",
  change: "Start Invoice list first.",
  saves: { minutes: 40, dollars: 2.5 },
};

const planCheckFrom = (reply: string) =>
  fromRunner("Stub", (request) => {
    assert.strictEqual(request.operation, "checkPlan");
    assert.strictEqual(request.responseTimeout, "3 minutes");
    assert.deepEqual(request.modelSelection, planInput.modelSelection);
    assert.include(request.prompt, planInput.plan);
    assert.include(request.prompt, JSON.stringify(planInput.estimate));
    assert.include(request.prompt, planInput.otherWork);
    return decodeJsonReply(request, "Stub", reply);
  }).checkPlan(planInput);

it.effect("runs a plan check without a cwd in a fresh directory and removes it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let cwd: string | undefined;
    const textGeneration = fromRunner("Stub", (request) =>
      Effect.gen(function* () {
        cwd = request.cwd;
        assert.notStrictEqual(cwd, process.cwd());
        assert.deepEqual(yield* fs.readDirectory(cwd).pipe(Effect.orDie), []);
        return yield* decodeJsonReply(request, "Stub", '{"findings":[]}');
      }),
    );

    yield* textGeneration.checkPlan(planInput);

    assert.isDefined(cwd);
    assert.isFalse(yield* fs.exists(cwd));
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect.each([
  { name: "has no findings when nothing should change", findings: [], expected: [] },
  { name: "keeps a whole finding", findings: [finding], expected: [finding] },
  {
    name: "drops only the finding whose change is missing",
    findings: [
      { ...finding, question: 1 },
      { ...finding, change: undefined },
      { ...finding, question: 5 },
    ],
    expected: [
      { ...finding, question: 1 },
      { ...finding, question: 5 },
    ],
  },
  {
    name: "drops only the finding whose change is null",
    findings: [finding, { ...finding, change: null }],
    expected: [finding],
  },
  {
    name: "drops only the finding whose change is blank",
    findings: [{ ...finding, change: " \n " }, finding],
    expected: [finding],
  },
  {
    name: "has null for savings that were not guessed",
    findings: [
      { ...finding, saves: { minutes: null, dollars: 3 } },
      { ...finding, saves: { minutes: 15 } },
      { ...finding, saves: undefined },
    ],
    expected: [
      { ...finding, saves: { minutes: null, dollars: 3 } },
      { ...finding, saves: { minutes: 15, dollars: null } },
      { ...finding, saves: { minutes: null, dollars: null } },
    ],
  },
  {
    name: "puts each text on one line that a recorded check can hold",
    findings: [{ ...finding, found: " It waits.\nIt need not. ", change: "c".repeat(1_001) }],
    expected: [{ ...finding, found: "It waits. It need not.", change: "c".repeat(1_000) }],
  },
])("a plan check $name", ({ findings, expected }) =>
  Effect.gen(function* () {
    const check = yield* planCheckFrom(JSON.stringify({ findings }));

    assert.deepEqual<unknown>(check, { findings: expected });
  }),
);

it.effect.each([
  { name: "no JSON", reply: "The plan looks fine." },
  { name: "no findings field", reply: "{}" },
  { name: "a non-list findings field", reply: '{"findings":null}' },
  { name: "a zero question", reply: JSON.stringify({ findings: [{ ...finding, question: 0 }] }) },
  {
    name: "a sixth question",
    reply: JSON.stringify({ findings: [{ ...finding, question: 6 }] }),
  },
  {
    name: "a saving in words",
    reply: JSON.stringify({ findings: [{ ...finding, saves: { minutes: "an hour" } }] }),
  },
])("fails a plan check reply with $name", ({ reply }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(planCheckFrom(reply));

    assert.instanceOf(error, TextGenerationError);
    assert.strictEqual(error.operation, "checkPlan");
    assert.strictEqual(error.detail, "Stub returned invalid structured output.");
  }),
);

it.effect.each([
  { name: "accepts a reply just before three minutes", replies: true },
  { name: "times out at three minutes", replies: false },
])("a plan check $name", ({ replies }) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const input = { ...planInput, cwd: "/home/user/acme/app" };
    const textGeneration = fromRunner("Stub", (request) => {
      assert.strictEqual(request.operation, "checkPlan");
      assert.strictEqual(request.cwd, input.cwd);
      assert.deepEqual(request.modelSelection, input.modelSelection);
      return Deferred.await(release).pipe(
        Effect.andThen(decodeJsonReply(request, "Stub", '{"findings":[]}')),
      );
    });
    const fiber = yield* Effect.forkChild(textGeneration.checkPlan(input).pipe(Effect.result));
    yield* TestClock.adjust(179_999);
    assert.isUndefined(fiber.pollUnsafe());
    if (replies) {
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(fiber);
      assert(result._tag === "Success");
      assert.deepEqual(result.success, { findings: [] });
    } else {
      yield* TestClock.adjust(1);
      assert.isDefined(fiber.pollUnsafe());
      const result = yield* Fiber.join(fiber);
      assert(result._tag === "Failure");
      assert.instanceOf(result.failure, TextGenerationError);
      assert.strictEqual(result.failure.operation, "checkPlan");
      assert.strictEqual(result.failure.detail, "Timed out after 3 minutes.");
    }
  }),
);
