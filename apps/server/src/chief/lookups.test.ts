import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { classifyLookup } from "./lookups.ts";

it.effect("classifies the tool names Claude and RuCode actually send", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    for (const toolName of [
      "Agent",
      "Task",
      "ToolSearch",
      "mcp__t3-code__tool_search",
      "tool_search",
      "mcp__t3-code__chief_overview",
      "mcp__t3-code__t3_thread_send",
      "t3_thread_send_attachments",
      "mcp__t3-code__t3_thread_launch",
      "create_threads",
      "mcp__t3-code__delegate_task",
      "send_to_user",
      "mcp__t3-code__send_to_user",
    ]) {
      expect(
        yield* classifyLookup(path, fs, null, { toolName, toolInput: {}, fromHelper: false }),
      ).toBe("free");
    }
    for (const toolName of [
      "Bash",
      "Glob",
      "Grep",
      "WebSearch",
      "mcp__t3-code__t3_thread_read",
      "mcp__other__chief_overview",
    ]) {
      expect(
        yield* classifyLookup(path, fs, null, { toolName, toolInput: {}, fromHelper: false }),
      ).toBe("counted");
    }
    expect(
      yield* classifyLookup(path, fs, null, {
        toolName: "Read",
        toolInput: { file_path: "/elsewhere/file" },
        fromHelper: true,
      }),
    ).toBe("free");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("checks existing targets and new files through symlinks before allowing writes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dir = yield* fs.makeTempDirectoryScoped();
    const folder = path.join(dir, "chief");
    const outside = path.join(dir, "chief-other");
    yield* fs.makeDirectory(folder);
    yield* fs.makeDirectory(outside);
    yield* fs.writeFileString(path.join(folder, "notes"), "");
    yield* fs.writeFileString(path.join(outside, "notes"), "");
    yield* fs.symlink(outside, path.join(folder, "escape"));
    yield* fs.symlink(path.join(outside, "missing"), path.join(folder, "dangling"));
    yield* fs.symlink(path.join(folder, "notes"), path.join(folder, "alias"));

    const call = (toolName: string, file: string, fromHelper = false) =>
      classifyLookup(path, fs, folder, {
        toolName,
        toolInput: toolName === "NotebookEdit" ? { notebook_path: file } : { file_path: file },
        fromHelper,
      });

    expect(yield* call("Read", "alias")).toBe("free");
    expect(yield* call("Read", "escape/notes")).toBe("counted");
    expect(yield* call("Edit", "alias")).toBe("free");
    expect(yield* call("Write", "new/subdir/notes")).toBe("free");
    expect(yield* call("Edit", path.join(outside, "notes"))).toBe("refused");
    expect(yield* call("MultiEdit", "escape/notes")).toBe("refused");
    expect(yield* call("Write", "escape/new/subdir/notes")).toBe("refused");
    expect(yield* call("Write", "dangling")).toBe("refused");
    expect(yield* call("NotebookEdit", "../chief-other/notebook.ipynb")).toBe("refused");
    expect(yield* call("Edit", "escape/notes", true)).toBe("refused");
  }).pipe(Effect.provide(NodeServices.layer)),
);
