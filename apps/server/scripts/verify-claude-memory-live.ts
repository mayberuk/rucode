#!/usr/bin/env node
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

class MemoryProbeError extends Schema.TaggedError<MemoryProbeError>()("MemoryProbeError", {
  probe: Schema.Literals(["project", "subagent"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `Claude failed the ${this.probe} memory probe. Hold the Agent SDK upgrade.`;
  }
}

interface Probe {
  readonly prompt: string;
  readonly options: Options;
}

const runClaude = ({ prompt, options }: Probe) =>
  Effect.tryPromise({
    try: async (signal) => {
      const abortController = new AbortController();
      signal.addEventListener("abort", () => abortController.abort(), { once: true });
      const session = query({ prompt, options: { ...options, abortController } });
      try {
        for await (const message of session) {
          if (message.type === "result" && message.subtype === "success" && !message.is_error)
            return;
        }
        throw new MemoryProbeError({ probe: options.agents ? "subagent" : "project" });
      } finally {
        session.close();
      }
    },
    catch: (cause) =>
      new MemoryProbeError({ probe: options.agents ? "subagent" : "project", cause }),
  }).pipe(Effect.timeout("3 minutes"));

export const verifyClaudeMemory = Effect.fn("verifyClaudeMemory")(function* (
  executable: string,
  run: typeof runClaude = runClaude,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  for (const probe of ["project", "subagent"] as const) {
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "claude-memory-probe-" }),
    );
    const cwd = path.join(root, "workspace");
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    const agents = path.join(root, "agents");
    for (const dir of [cwd, home, project, agents]) yield* fs.makeDirectory(dir);
    const marker = `pool-${probe}-probe`;
    const target = probe === "project" ? project : path.join(agents, "agent-memory", "archivist");
    const file = path.join(target, "MEMORY.md");
    const prompt =
      probe === "project"
        ? `Write exactly "${marker}" to MEMORY.md in your designated auto-memory directory using Write. Do nothing else.`
        : `Call the archivist subagent once. Ask it to write exactly "${marker}" to MEMORY.md in its own persistent agent memory directory using Write. Wait for it. Do not write anything yourself.`;
    const options: Options = {
      pathToClaudeCodeExecutable: executable,
      cwd,
      model: "haiku",
      systemPrompt: { type: "preset", preset: "claude_code" },
      settingSources: [],
      persistSession: false,
      maxTurns: 5,
      env: { ...env, HOME: root, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_REMOTE_MEMORY_DIR: agents },
      settings: { autoMemoryEnabled: true, autoMemoryDirectory: project },
      tools: probe === "project" ? ["Write"] : ["Agent", "Write"],
      ...(probe === "subagent"
        ? {
            agents: {
              archivist: {
                description: "Stores a note in persistent agent memory.",
                prompt: "Write the requested note in your persistent agent memory.",
                model: "haiku",
                memory: "user",
                tools: ["Write"],
              },
            },
          }
        : {}),
      canUseTool: async (name, input) =>
        (name === "Agent" && input.subagent_type === "archivist") ||
        (name === "Write" && input.file_path === file)
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: "Only the requested memory probe is allowed." },
    };
    const contents = yield* run({ prompt, options }).pipe(
      Effect.andThen(fs.readFileString(file)),
      Effect.mapError((cause) => new MemoryProbeError({ probe, cause })),
    );
    if (contents.trim() !== marker) return yield* new MemoryProbeError({ probe });
  }
  yield* Effect.log("Claude wrote project and subagent memory to the requested folders.");
}, Effect.scoped);

if (import.meta.main) {
  const command = Command.make(
    "verify-claude-memory-live",
    {
      executable: Flag.String("executable").pipe(Flag.withDefault("claude")),
    },
    ({ executable }) => verifyClaudeMemory(executable),
  ).pipe(
    Command.withDescription(
      "Run before merging a Claude Agent SDK upgrade. Requires Claude authentication through the environment.",
    ),
  );
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
