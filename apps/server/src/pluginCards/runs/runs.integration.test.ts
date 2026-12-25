import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { PluginLiveState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as PluginCards from "../core/PluginCards.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import * as ThreadCommands from "../core/threadCommands.ts";

const SLUG = "alpha-refactor";

interface Reply {
  readonly out: string;
  readonly code?: number;
}

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);
type Services = Layer.Success<typeof services>;

const index = Layer.succeed(
  PluginThreadIndex,
  PluginThreadIndex.of({
    threadForClaudeSession: () => Effect.succeed(null),
    threadsForDir: () => Effect.succeed([]),
    threadsByDir: Effect.succeed(new Map()),
    threadForPid: () => Effect.succeed(null),
    claudeTranscript: () => Effect.succeed(null),
    decisionLookup: Effect.succeed({
      checkouts: [],
      threadForClaudeSession: () => Effect.succeed(null),
    }),
    decisionMappingChanges: Stream.empty,
    checkouts: Effect.succeed([]),
  }),
);

const threadCommands = Layer.succeed(ThreadCommands.ThreadCommands, {
  list: () => Effect.succeed([]),
  revision: () => Effect.succeed(null),
  follow: () => Effect.succeed({ existing: [], completed: Stream.empty }),
});

// Writes are routed to their own fake dp directory, so their scripted replies are not consumed by
// the readiness reads made at the same time.
const ROUTING_DP = `#!/bin/sh
case "$1 $2" in
  "initiative show" | "initiative close") FAKE_DP_DIR="$FAKE_DP_DIR/writes" ;;
esac
export FAKE_DP_DIR
exec "$(dirname "$0")/fake-dp.sh" "$@"
`;

const setup = Effect.fn("RunsIntegrationTest.setup")(function* (
  options: {
    readonly dp?: "local-bin" | "missing";
    readonly writes?: ReadonlyArray<Reply>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-runs-integration-" }),
  );
  const home = path.join(root, "home");
  const localBin = path.join(home, ".local", "bin");
  const fakeDir = path.join(root, "fake");
  const writesDir = path.join(fakeDir, "writes");
  const initiativesRoot = path.join(root, "initiatives");
  for (const dir of [localBin, writesDir, initiativesRoot]) {
    yield* fs.makeDirectory(dir, { recursive: true });
  }
  if (options.dp !== "missing") {
    const fakeDp = path.join(localBin, "fake-dp.sh");
    yield* fs.copyFile(path.join(import.meta.dirname, "fixtures", "fake-dp.sh"), fakeDp);
    yield* fs.chmod(fakeDp, 0o755);
    yield* fs.writeFileString(path.join(localBin, "dp"), ROUTING_DP, { mode: 0o755 });
  }
  yield* fs.writeFileString(path.join(writesDir, "next"), "1\n");
  for (const [position, reply] of (options.writes ?? []).entries()) {
    yield* fs.writeFileString(path.join(writesDir, `${position + 1}.out`), reply.out);
    yield* fs.writeFileString(path.join(writesDir, `${position + 1}.code`), `${reply.code ?? 0}\n`);
  }

  const cards = yield* PluginCards.make({
    cardSources: [],
    liveSources: [],
    decisionSource: null,
    dispatch: { initiativesRoot },
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    // No dp on PATH: the only one is the installer's ~/.local/bin/dp.
    Effect.provideService(HostProcess.Environment, {
      PATH: "/usr/bin:/bin",
      FAKE_DP_DIR: fakeDir,
      DISPATCH_INITIATIVES_ROOT: initiativesRoot,
    }),
    Effect.provide(
      Layer.mergeAll(
        threadCommands,
        index,
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      ),
    ),
  );

  const callsIn = (dir: string) =>
    fs.readFileString(path.join(dir, "calls.log")).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((log) =>
        log
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => line.split("\t")),
      ),
    );

  return {
    cards,
    home,
    reads: callsIn(fakeDir),
    writes: callsIn(writesDir),
    liveState: cards.subscribeLive.pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
  };
});

const live = <E>(name: string, body: () => Effect.Effect<void, E, Scope.Scope | Services>) =>
  it.live(name, () => body().pipe(Effect.provide(services)));

const encodeLiveState = Schema.encodeEffect(PluginLiveState);
const decodeLiveState = Schema.decodeEffect(PluginLiveState);

describe("dispatch commands through PluginCards", () => {
  live("publishes dispatch readiness, finding dp in ~/.local/bin", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const state = yield* h.liveState;
      const decoded = yield* decodeLiveState(yield* encodeLiveState(state));

      expect(decoded.dispatch?.dp).toEqual({
        status: "ok",
        path: `${h.home}/.local/bin/dp`,
        version: "0.81.0",
        minimumVersion: "0.81.0",
        detail: null,
      });
      expect(decoded.dispatch?.steering).toEqual({ available: false, reason: null });
      expect(yield* h.reads).toEqual([
        ["catalog", "--json"],
        ["tab", "caps", "--json"],
      ]);
    }),
  );

  live("publishes dp as missing when it is not installed", () =>
    Effect.gen(function* () {
      const h = yield* setup({ dp: "missing" });
      expect((yield* h.liveState).dispatch?.dp.status).toBe("missing");
    }),
  );

  live("drops an initiative through dp initiative close", () =>
    Effect.gen(function* () {
      const reason = "Superseded by the r2 plan";
      const h = yield* setup({
        writes: [
          {
            out: JSON.stringify({
              initiative: { slug: SLUG, title: "Release cleanup", repos: null },
              parts: null,
              waves: null,
              closed: false,
            }),
          },
          { out: "" },
        ],
      });
      const result = yield* h.cards.dropInitiative({ slug: SLUG, reason });
      expect([result.slug, result.pairOpen]).toEqual([SLUG, false]);
      expect(yield* h.writes).toEqual([
        ["initiative", "show", SLUG, "--json"],
        ["initiative", "close", SLUG, "--dropped", reason],
      ]);
      expect((yield* h.reads).filter(([command]) => command === "pair")).toEqual([]);
    }),
  );
});
