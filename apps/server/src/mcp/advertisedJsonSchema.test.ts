import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { CoordinatorToolkit } from "./toolkits/coordinator/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { UsageToolkit } from "./toolkits/usage/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

const advertisedOptions = (
  tool: Parameters<typeof advertisedJsonSchema>[0],
  path: ReadonlyArray<string>,
) => {
  let node: unknown = advertisedJsonSchema(tool);
  for (const key of path) {
    node =
      typeof node === "object" && node !== null && "properties" in node
        ? (node as { properties?: Record<string, unknown> }).properties?.[key]
        : undefined;
  }
  return node;
};

const optionObjectMap = {
  type: "object",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
};

it("advertises target.options and modelSelection.options as an object map, not an array-or-object union", () => {
  const delegate = advertisedOptions(OrchestratorToolkit.tools.delegate_task, [
    "target",
    "options",
  ]);
  expect(delegate).toEqual({
    description:
      "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    ...optionObjectMap,
  });
  expect(delegate).not.toHaveProperty("anyOf");

  for (const tool of [
    ProjectToolkit.tools.t3_thread_launch,
    ThreadToolkit.tools.t3_thread_configure,
  ]) {
    const options = advertisedOptions(tool, ["modelSelection", "options"]);
    expect(options, tool.name).toMatchObject({ type: "object" });
    expect(options, tool.name).not.toHaveProperty("anyOf");
    expect(options, tool.name).not.toHaveProperty("items");
  }
});

it("advertises instanceId as a required string wherever an agent picks a model", () => {
  for (const [tool, key] of [
    [ProjectToolkit.tools.t3_thread_launch, "modelSelection"],
    [ThreadToolkit.tools.t3_thread_configure, "modelSelection"],
    [ProjectToolkit.tools.t3_project_create, "defaultModelSelection"],
    [ProjectToolkit.tools.t3_project_update, "defaultModelSelection"],
  ] as const) {
    const selection = advertisedOptions(tool, [key]);
    expect(selection, tool.name).toMatchObject({
      properties: { instanceId: { type: "string" }, model: { type: "string" } },
      required: ["instanceId", "model"],
    });
    expect(selection, tool.name).not.toHaveProperty("properties.provider");

    const fields: Record<string, Schema.Codec<unknown, unknown>> = tool.parametersSchema.fields;
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(fields[key]!));
    expect(decode({ provider: "codex", model: "gpt-6-astra" }), tool.name).toEqual({
      instanceId: "codex",
      model: "gpt-6-astra",
    });
  }
});

it("tells agents which attachment ids t3_thread_launch accepts", () => {
  expect(advertisedOptions(ProjectToolkit.tools.t3_thread_launch, ["attachments"])).toMatchObject({
    description: expect.stringContaining("t3_attachment_prepare_upload"),
  });
});

it("advertises null for t3_queue beforeRunId, which moves a queued message to the end", () => {
  const schema = advertisedJsonSchema(ThreadToolkit.tools.t3_queue) as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties.beforeRunId).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
});

it("merges an untagged object union whose shared properties agree, requiring only what every branch requires", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      value: Schema.Union([
        Schema.Struct({ id: Schema.String, until: Schema.String, reason: Schema.String }),
        Schema.Struct({ id: Schema.String, clear: Schema.Literal(true) }),
      ]),
    }),
  });

  const { properties } = advertisedJsonSchema(tool) as {
    properties: Record<string, unknown>;
  };
  expect(properties.value).toEqual({
    type: "object",
    properties: {
      id: { type: "string" },
      until: { type: "string" },
      reason: { type: "string" },
      clear: { type: "boolean" },
    },
    required: ["id"],
  });
});

it("leaves an untagged object union as anyOf when a shared property differs between branches", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      value: Schema.Union([
        Schema.Struct({ id: Schema.String, text: Schema.String }),
        Schema.Struct({ id: Schema.Int, retire: Schema.String }),
      ]),
    }),
  });

  const { properties } = advertisedJsonSchema(tool) as {
    properties: Record<string, Record<string, unknown>>;
  };
  expect(properties.value).not.toHaveProperty("properties");
  expect(properties.value?.anyOf).toMatchObject([
    { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } },
    { type: "object", properties: { id: { type: "integer" }, retire: { type: "string" } } },
  ]);
});

const advertisedShape = (tool: Parameters<typeof advertisedJsonSchema>[0]) => {
  const schema = advertisedJsonSchema(tool) as {
    properties: Record<string, unknown>;
    required?: ReadonlyArray<string>;
  };
  return { properties: Object.keys(schema.properties).toSorted(), required: schema.required };
};

it("advertises each coordinator union tool as one object listing every branch's properties", () => {
  expect(advertisedShape(CoordinatorToolkit.tools.coordinator_piece_wait)).toEqual({
    properties: [
      "action",
      "initiative",
      "need",
      "nextCheckAt",
      "part",
      "person",
      "reason",
      "until",
    ],
    required: ["action", "initiative", "part"],
  });
  expect(advertisedShape(CoordinatorToolkit.tools.coordinator_set_hold)).toEqual({
    properties: ["clear", "reason", "threadId", "until", "waitsFor"],
    required: ["threadId"],
  });
  expect(advertisedShape(CoordinatorToolkit.tools.coordinator_complete_call)).toEqual({
    properties: ["answerWhy", "callId", "done", "note", "optionId", "replacedBy"],
    required: ["callId"],
  });
  expect(advertisedShape(CoordinatorToolkit.tools.coordinator_standing_order)).toEqual({
    properties: ["codexShare", "forPerson", "retire", "scope", "text"],
    required: [],
  });
});

it("advertises the usage tool's five arguments, all of them optional", () => {
  expect(advertisedShape(UsageToolkit.tools.usage_read)).toEqual({
    properties: ["burning", "headroomPercent", "pool", "spend", "threadId"],
    required: undefined,
  });
  expect(advertisedJsonSchema(UsageToolkit.tools.usage_read)).toMatchObject({
    properties: {
      spend: {
        properties: {
          groupBy: {
            enum: [
              "account",
              "model",
              "machine",
              "project",
              "thread",
              "initiative",
              "source",
              "day",
            ],
          },
          range: { enum: ["5h", "24h", "7d", "30d"] },
        },
        required: ["groupBy", "range"],
      },
    },
  });
});

it("advertises null for the nested model selection ids t3_thread_import accepts as null", () => {
  expect(
    advertisedOptions(ProjectToolkit.tools.t3_thread_import, ["modelSelection"]),
  ).toMatchObject({
    properties: {
      provider: { anyOf: [{ type: "string" }, { type: "null" }] },
      instanceId: { anyOf: [{ type: "string" }, { type: "null" }] },
      model: { type: "string" },
    },
    required: ["model"],
  });
});
