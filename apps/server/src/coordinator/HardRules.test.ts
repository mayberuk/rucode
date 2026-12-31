import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { removeLinkedWorktree } from "../vcs/worktreeRemoval.ts";
import { checkHardRules, HardRulesSlot, layerInstall } from "./HardRules.ts";
import { ThreadRoleSlot } from "./ThreadRole.ts";

const worktreeRule =
  "Rule: agents do not delete worktrees. Archive or settle the chat and the machine removes its folder after saving it. If it must go now, ask the person to remove it in RuCode.";
const testSlotRule =
  "Rule: no full test run without a slot. Run only the files you changed, or put 'dp gate-lock --deadline-seconds 1800 --' in front so it waits its turn.";
const agent = ThreadId.make("agent");
const fork = ThreadId.make("fork");
const other = ThreadId.make("other");
const unknownRepository = ThreadId.make("unknown-repository");
const own = ThreadId.make("own");
const unknownRole = ThreadId.make("unknown-role");

const base = makeMcpTestBaseLayer();
const roles = Layer.succeed(ThreadRoleSlot, {
  current: ({ id }) =>
    Effect.succeed(id === own ? "own-chat" : id === unknownRole ? null : "agent-chat"),
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const now = DateTime.makeUnsafe("2026-12-29T12:00:00Z");
  const threads = [agent, fork, other, unknownRepository, own, unknownRole].map((id) =>
    makeThread(id, now),
  );
  const projections = yield* ProjectionStoreV2;
  for (const thread of threads) {
    yield* projections.apply(threadCreatedEvent(`created:${thread.id}`, thread));
  }

  const identity = (canonicalKey: string, origin?: string): RepositoryIdentity => ({
    canonicalKey,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
    ...(origin === undefined ? {} : { origin: { canonicalKey: origin } }),
  });
  const repositories = new Map<string, RepositoryIdentity>([
    [agent, identity("github.com/mayberuk/rucode")],
    [fork, identity("github.com/contributor/cc-plugins", "github.com/mayberuk/cc-plugins")],
    [other, identity("github.com/other/rucode")],
    [own, identity("github.com/mayberuk/rucode")],
    [unknownRole, identity("github.com/mayberuk/rucode")],
  ]);
  const enrichment = ProjectEnrichmentService.layer.pipe(
    Layer.provide(
      Layer.succeed(RepositoryIdentityResolver, {
        resolve: (root) => Effect.succeed(repositories.get(path.basename(root)) ?? null),
      }),
    ),
  );
  const slot = { current: null };
  const built = yield* Layer.build(
    layerInstall.pipe(
      Layer.provideMerge(ProjectService.layer),
      Layer.provide(enrichment),
      Layer.provide(roles),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, cwd)),
      Layer.provide(Layer.succeed(HardRulesSlot, slot)),
      Layer.fresh,
    ),
  );

  const ask = (command: string, threadId = agent, at = cwd) =>
    checkHardRules(slot, {
      threadId,
      runId: null,
      toolName: "Bash",
      toolInput: { command },
      fromHelper: false,
      cwd: at,
    });
  const projects = yield* ProjectService.ProjectService.pipe(Effect.provideContext(built));
  return { ask, cwd, fs, path, threads, projects };
});

it.effect("refuses worktree deletion and allows ordinary shell commands", () =>
  Effect.gen(function* () {
    const { ask, cwd, fs, path } = yield* fixture;
    const repo = path.join(cwd, "repo");
    const worktree = path.join(cwd, "holding", "used by nobody");
    const nested = path.join(cwd, "group", "one", "two");
    const tooDeep = path.join(cwd, "deep", "one", "two", "three");
    const submodule = path.join(cwd, "submodule");
    const unrelated = path.join(cwd, "temp");
    for (const directory of [
      path.join(repo, ".git", "worktrees", "linked"),
      worktree,
      nested,
      tooDeep,
      submodule,
      unrelated,
    ]) {
      yield* fs.makeDirectory(directory, { recursive: true });
    }
    const admin = path.join(repo, ".git", "worktrees", "linked");
    for (const directory of [worktree, nested, tooDeep]) {
      yield* fs.writeFileString(
        path.join(directory, ".git"),
        `gitdir: ${path.relative(directory, admin)}\n`,
      );
    }
    yield* fs.writeFileString(
      path.join(submodule, ".git"),
      `gitdir: ${path.relative(submodule, path.join(repo, ".git", "modules", "submodule"))}\n`,
    );

    const refused = [
      "git worktree remove x",
      "cd /x && git worktree remove x",
      "(cd /x && git worktree remove --force y)",
      "for w in a b; do git worktree remove --force $w; done",
      "if test -d x; then git worktree remove x; fi",
      "{ git worktree remove x; }",
      "! git worktree remove x",
      "git commit -m \"$(cat <<'E'\nmessage (draft)\nE\n)\" && git worktree remove x",
      "echo $POSTFIX_FORMAT$(git worktree remove x)",
      'bash -c "git worktree remove x"',
      'zsh -lc "git worktree remove x"',
      'sh -c "echo waiting; git worktree remove x"',
      "git -C repo -c advice.detachedHead=false worktree remove --force x",
      "GIT_OPTIONAL_LOCKS=0 env -u GIT_DIR command git worktree remove x",
      "sudo -u user -- git worktree remove x",
      "nice -n 10 nohup git worktree remove x",
      "echo safe || git worktree remove x",
      "echo safe | git worktree remove x",
      "echo safe\ngit worktree remove x",
      'rm -r "holding/used by nobody"',
      'env -C holding rm -R -- "used by nobody"',
      'cd holding; rm --recursive "used by nobody"',
      "rm -rf holding",
      "rm -fr group",
      `rm --recursive -- "${worktree}"`,
      "rm -r temp holding",
      'cd temp && rm -r ~/holding/"used by nobody"',
      'cd temp && cd ~/holding && rm -r "used by nobody"',
      'cd temp && rm -r "$HOME/holding/used by nobody"',
      'cd "${HOME}/holding" && rm -r "used by nobody"',
      `rm -r "${cwd}/holding"/*`,
      "(cd temp && echo ok); rm -r holding",
    ];
    const allowed = [
      'git commit -m "git worktree remove x"',
      "git worktree prune",
      "git worktree list",
      "git worktree move x y",
      "git worktree add x",
      'echo "git worktree remove x; rm -r holding"',
      'rg "git worktree remove x" .',
      "command -v git worktree remove",
      "printf '%s\\n' 'git worktree remove x'",
      "cat <<'EOF'\ngit worktree remove x\nrm -r holding\nEOF",
      "rm -r repo",
      "rm -r submodule",
      "git commit -m \"$(cat <<'E'\ngit worktree remove x\nE\n)\"",
      "rm -r '~/holding'",
      "rm -r '$HOME/holding'",
      'rm -r "holding/*"',
      "rm -r holding/\\*",
      "(cd holding && echo ok); rm -r 'used by nobody'",
      "rm -r temp",
      "rm -r deep",
      "rm -- holding",
      "rmdir holding",
      "git branch -D old-topic",
      "git merge old-topic",
      'bash -c "git worktree remove x',
    ];
    for (const command of refused) expect(yield* ask(command), command).toBe(worktreeRule);
    for (const command of allowed) expect(yield* ask(command), command).toBeNull();
  }).pipe(Effect.provide(base)),
);

it.effect("requires a test slot only for unfiltered suites in the listed repositories", () =>
  Effect.gen(function* () {
    const { ask, cwd, path, threads, projects } = yield* fixture;
    for (const { id, projectId } of threads) {
      yield* projects.create({
        commandId: CommandId.make(`create:${id}`),
        projectId,
        title: id,
        workspaceRoot: path.join(cwd, id),
        createWorkspaceRootIfMissing: true,
      });
    }
    const refused = [
      "vp test",
      "vp test run",
      "vp run -r test",
      "vp run test",
      "(vp test run)",
      "if vp test run; then echo passed; fi",
      "echo $(git status) && vp test run",
      "pnpm vitest run",
      "yarn vitest",
      "vp exec vitest run",
      "npx vitest@latest run",
      "python -m pytest",
      "mise -C . exec -- vp test run",
      "vp test run --retry 2",
      "vp test run --bail 1",
      "jest --bail",
      "vp run --concurrency 2 -r test",
      "mise exec -- vp test run",
      "mise exec -- vp run -r test",
      "mise x node@22 -- vp run test",
      "npm test",
      "npm run test",
      "pnpm -r run test",
      "yarn test",
      "bun run test",
      "timeout 600 npx vitest",
      "time npx --yes vitest run",
      "pnpm exec vitest --reporter dot",
      "yarn exec jest --runInBand",
      "bun exec jest",
      "bunx vitest",
      "go test ./...",
      "go test -count 1 ./...",
      "cargo test",
      "cargo test --workspace",
      "cargo test --color always",
      "pytest",
      "pytest -q",
      "pytest --color yes",
    ];
    const allowed = [
      "mise exec -- vp test run apps/server/src/server.test.ts",
      'vp test -t "right branch"',
      "vp run -r test --filter=server",
      "vp run check:changed",
      "vp test --help",
      "vitest --version",
      "pytest --collect-only",
      "jest --listTests",
      "cargo test --no-run",
      "pnpm vitest run src/service.test.ts",
      "yarn vitest -t example",
      "vp exec vitest run --project client",
      "npx vitest@latest run src/service.test.ts",
      "python -m pytest -k example",
      "mise -C . exec -- vp test run --retry 2 src/service.test.ts",
      "vp run --concurrency 2 -r test --filter=client",
      "(dp gate-lock -- vp test run)",
      "echo '$(vp test run)'",
      "vp run contestants",
      "npm run test:unit",
      "npm test -- --testNamePattern example",
      'pnpm --filter "@t3tools/server" test',
      "yarn test src/service.test.ts",
      "bun test src/service.test.ts",
      "bun test --bail a.test.ts",
      "jest --bail a.test.ts",
      "vitest run src/service.test.ts",
      "vitest run --color a.test.ts",
      'jest -t "one case"',
      "go test ./pkg/...",
      "go test ./... -run TestOne",
      "go test",
      "cargo test -p storage",
      "cargo test --workspace one_test",
      "pytest tests/test_app.py",
      'pytest -k "one_test"',
      "dp gate-lock --deadline-seconds 1800 -- vp test run",
      "dp job run -- vp run -r test",
      "aspc -- cargo test --workspace",
      'bash -c "dp gate-lock --deadline-seconds 1800 -- pytest"',
      'echo "npm test"',
      "cat <<EOF\nnpm test\nEOF",
      'bash -c "npm test',
    ];
    for (const command of refused) expect(yield* ask(command), command).toBe(testSlotRule);
    for (const command of allowed) expect(yield* ask(command), command).toBeNull();
    expect(yield* ask("mise -C other exec -- vp test run", agent)).toBe(testSlotRule);
    expect(yield* ask("mise -C agent exec -- vp test run", other)).toBeNull();
    expect(yield* ask("npm test", fork)).toBe(testSlotRule);
    expect(yield* ask("npm test", other)).toBeNull();
    expect(yield* ask("npm test", unknownRepository)).toBeNull();
    expect(yield* ask("npm test", own)).toBeNull();
    expect(yield* ask("npm test", unknownRole)).toBeNull();
  }).pipe(Effect.provide(base)),
);

it.live("machine cleanup can remove the checkout the shell rule protects", () =>
  Effect.gen(function* () {
    const { ask, cwd, fs, path } = yield* fixture;
    const git = yield* GitVcsDriver;
    const repo = yield* fs.realPath(cwd);
    const worktreePath = path.join(repo, "linked");
    const operation = "test.worktreeCleanup";
    const run = (args: ReadonlyArray<string>, cwd = repo) => git.execute({ operation, cwd, args });
    yield* run(["init", "-b", "main"]);
    yield* run([
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    yield* run(["worktree", "add", "-b", "feature", worktreePath]);
    expect(yield* ask("git worktree remove linked", agent, repo)).toBe(worktreeRule);
    yield* removeLinkedWorktree({
      operation,
      cwd: repo,
      worktreePath,
      force: false,
      execute: git.execute,
      run,
    });
    expect(yield* fs.exists(worktreePath)).toBe(false);
  }).pipe(Effect.provide(base)),
);
