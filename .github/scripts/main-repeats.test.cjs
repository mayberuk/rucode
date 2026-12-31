const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const test = require("node:test");

const { runCommand, practiceNote, testedJobs } = require("./main-repeats.cjs");

const now = Date.parse("2026-12-30T12:00:00Z");
const sha = "a".repeat(40);
const tree = "b".repeat(40);
const env = {
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_REPOSITORY_ID: "42",
  GITHUB_SHA: sha,
  GH_TOKEN: "test-token",
};
const zip = Buffer.from(
  "UEsDBBQAAAAAAAAAIQBko8CoEwAAABMAAAAJAAAAam9icy5qc29uWyJsaW50IiwidGVzdF93ZWIiXVBLAQIUAxQAAAAAAAAAIQBko8CoEwAAABMAAAAJAAAAAAAAAAAAAACAAQAAAABqb2JzLmpzb25QSwUGAAAAAAEAAQA3AAAAOgAAAAAA",
  "base64",
);
const passed = ["lint", "test_web"];
const commitPath = "/git/commits/" + sha;
const treePath = "/actions/artifacts?name=tested-tree-" + tree + "&per_page=100&page=1";
const cleanPath = "/actions/artifacts?name=main-repeat-clean&per_page=100&page=1";
const missPath = "/actions/artifacts?name=main-repeat-miss&per_page=100&page=1";
const artifactPath = "/actions/artifacts/5/zip";

function artifact(name, fields = {}) {
  return { name, id: 5, expired: false, created_at: "2026-12-30T10:00:00Z", ...fields };
}

function treeArtifact(fields = {}) {
  return artifact("tested-tree-" + tree, { workflow_run: { id: 7 }, ...fields });
}

function noteArtifact(name, fields = {}) {
  return artifact(name, { workflow_run: { id: 8 }, ...fields });
}

function cleanNotes(count) {
  return Array.from({ length: count }, (_, i) =>
    noteArtifact("main-repeat-clean", { id: 100 + i }),
  );
}

function miss(created_at) {
  return noteArtifact("main-repeat-miss", { id: 200, created_at });
}

function workflowRun(fields = {}) {
  return {
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_repository: { id: 42 },
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-29T12:00:00Z",
    ...fields,
  };
}

function responses(overrides = {}) {
  return {
    [commitPath]: { tree: { sha: tree } },
    [treePath]: { artifacts: [treeArtifact()] },
    "/actions/runs/7": workflowRun(),
    "/actions/runs/8": workflowRun({ event: "push", head_branch: "main" }),
    [artifactPath]: zip,
    [cleanPath]: { artifacts: cleanNotes(20) },
    [missPath]: { artifacts: [] },
    ...overrides,
  };
}

async function run(command, { routes = {}, vars = {} } = {}) {
  const pending = new Map(Object.entries(routes));
  const output = [];
  const summary = [];
  const unexpected = [];
  await runCommand(command, {
    env: { ...env, ...vars },
    now,
    fetch: async (url, options) => {
      const base = "https://api.github.com/repos/owner/repo";
      const path = String(url).slice(base.length);
      if (
        !String(url).startsWith(base + "/") ||
        !pending.has(path) ||
        options.headers.Authorization !== "Bearer test-token" ||
        !(options.signal instanceof AbortSignal)
      ) {
        unexpected.push(String(url));
        throw new Error("Unexpected request " + url);
      }
      const result = pending.get(path);
      pending.delete(path);
      if (result instanceof Error) throw result;
      if (result instanceof Response) return result;
      if (Buffer.isBuffer(result)) return new Response(result);
      return Response.json(result);
    },
    output: (line) => output.push(line),
    summary: (line) => summary.push(line),
  });
  assert.deepEqual(unexpected, []);
  assert.deepEqual([...pending.keys()], []);
  return { output, summary };
}

for (const [name, clean, misses, expectedSkip] of [
  ["19 clean notes", cleanNotes(19), [], []],
  ["20 clean notes", cleanNotes(20), [], passed],
  ["21 clean notes", cleanNotes(21), [], passed],
  ["newer miss", cleanNotes(20), [miss("2026-12-30T09:00:00Z"), miss("2026-12-30T11:00:00Z")], []],
  ["older miss", cleanNotes(20), [miss("2026-12-30T09:00:00Z")], passed],
  ["simultaneous miss", cleanNotes(20), [miss("2026-12-30T10:00:00Z")], []],
  [
    "expired clean note",
    [...cleanNotes(19), noteArtifact("main-repeat-clean", { expired: true })],
    [],
    [],
  ],
]) {
  test("plan uses the same tested tree with " + name, async () => {
    const result = await run("plan", {
      routes: responses({ [cleanPath]: { artifacts: clean }, [missPath]: { artifacts: misses } }),
    });
    assert.deepEqual(result.output, [
      'repeats=["lint","test_web"]',
      "skip=" + JSON.stringify(expectedSkip),
    ]);
    assert.equal(result.summary.length, 1);
    assert.match(result.summary[0], expectedSkip.length ? /skipping/i : /practice/i);
  });
}

for (const [name, fields] of [
  ["a pull request run", { event: "pull_request" }],
  ["a branch other than main", { head_branch: "topic" }],
  ["another workflow", { path: ".github/workflows/other.yml" }],
  ["another repository", { head_repository: { id: 99 } }],
]) {
  test("plan does not count practice notes uploaded by " + name, async () => {
    const result = await run("plan", {
      routes: responses({
        "/actions/runs/8": workflowRun({ event: "push", head_branch: "main", ...fields }),
      }),
    });
    assert.deepEqual(result.output, ['repeats=["lint","test_web"]', "skip=[]"]);
  });
}

test("plan counts clean notes on the next page", async () => {
  const result = await run("plan", {
    routes: responses({
      [cleanPath]: Response.json(
        { artifacts: cleanNotes(19) },
        {
          headers: {
            Link: '<https://api.github.com/repositories/42/actions/artifacts?page=2>; rel="next"',
          },
        },
      ),
      [cleanPath.replace(/&page=1$/, "&page=2")]: {
        artifacts: [noteArtifact("main-repeat-clean", { id: 119 })],
      },
    }),
  });
  assert.deepEqual(result.output, ['repeats=["lint","test_web"]', 'skip=["lint","test_web"]']);
});

for (const [name, fields, reason] of [
  ["a fork", { head_repository: { id: 99 } }, /fork/i],
  ["another workflow", { path: ".github/workflows/other.yml" }, /CI workflow/i],
  ["a push run", { event: "push" }, /pull request/i],
  ["an unfinished run", { status: "in_progress", conclusion: null }, /completed/i],
  ["a red run", { conclusion: "failure" }, /success/i],
  ["a run 24 hours and 1 ms old", { created_at: "2026-12-29T11:59:59.999Z" }, /24 hours/i],
  ["a run dated in the future", { created_at: "2026-12-30T12:00:00.001Z" }, /future/i],
  ["a completed run without a conclusion", { conclusion: undefined }, /conclusion/i],
  ["a run without a timestamp", { created_at: undefined }, /created_at/i],
  ["a run without a repository ID", { head_repository: {} }, /head_repository\.id/i],
]) {
  test("plan refuses " + name, async () => {
    const result = await run("plan", {
      routes: {
        [commitPath]: { tree: { sha: tree } },
        [treePath]: { artifacts: [treeArtifact()] },
        "/actions/runs/7": workflowRun(fields),
      },
    });
    assert.deepEqual(result.output, ["repeats=[]", "skip=[]"]);
    assert.equal(result.summary.length, 1);
    assert.match(result.summary[0], reason);
  });
}

for (const [name, result, reason] of [
  ["HTTP error", new Response(null, { status: 503 }), /HTTP 503/],
  ["network failure", new Error("GitHub is unreachable"), /GitHub is unreachable/],

  ["missing tree", { tree: {} }, /tree hash/i],
]) {
  test("plan runs all jobs on " + name, async () => {
    const actual = await run("plan", { routes: { [commitPath]: result } });
    assert.deepEqual(actual.output, ["repeats=[]", "skip=[]"]);
    assert.equal(actual.summary.length, 1);
    assert.match(actual.summary[0], reason);
  });
}

test("plan gives GitHub requests a 10-second timeout and runs all jobs on expiry", async (context) => {
  const error = new DOMException("The operation timed out", "TimeoutError");
  const deadline = context.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(error));
  const actual = await run("plan", { routes: { [commitPath]: error } });
  assert.deepEqual(
    deadline.mock.calls.map(({ arguments: args }) => args),
    [[10_000]],
  );
  assert.deepEqual(actual.output, ["repeats=[]", "skip=[]"]);
  assert.deepEqual(actual.summary, [
    "Main will run every job because planning failed (The operation timed out).",
  ]);
});

for (const [name, artifacts, extra, reason] of [
  ["missing artifact", [], {}, /no.*artifact/i],
  ["missing producing run ID", [treeArtifact({ workflow_run: {} })], {}, /workflow_run\.id/],
  [
    "unreadable ZIP",
    [treeArtifact()],
    {
      "/actions/runs/7": workflowRun(),
      [artifactPath]: Buffer.from("invalid zip"),
    },
    /unzip/i,
  ],
  [
    "ZIP with an ineligible job",
    [treeArtifact()],
    {
      "/actions/runs/7": workflowRun(),
      [artifactPath]: Buffer.from(
        "UEsDBBQAAAAAAAAAIQCv9Vw0FgAAABYAAAAJAAAAam9icy5qc29uWyJsaW50IiwidGVzdF9zZXJ2ZXIiXVBLAQIUAxQAAAAAAAAAIQCv9Vw0FgAAABYAAAAJAAAAAAAAAAAAAACAAQAAAABqb2JzLmpzb25QSwUGAAAAAAEAAQA3AAAAPQAAAAAA",
        "base64",
      ),
    },
    /eligible job names/i,
  ],
  [
    "oversized ZIP",
    [treeArtifact()],
    {
      "/actions/runs/7": workflowRun(),
      [artifactPath]: Buffer.alloc(65_537),
    },
    /exceeds 64 KiB/i,
  ],
]) {
  test("plan runs all jobs on " + name, async () => {
    const actual = await run("plan", {
      routes: { [commitPath]: { tree: { sha: tree } }, [treePath]: { artifacts }, ...extra },
    });
    assert.deepEqual(actual.output, ["repeats=[]", "skip=[]"]);
    assert.equal(actual.summary.length, 1);
    assert.match(actual.summary[0], reason);
  });
}

test("the plan executable exits zero and prints both empty lists when GitHub is unavailable", () => {
  const result = spawnSync(process.execPath, [join(__dirname, "main-repeats.cjs"), "plan"], {
    env: { GITHUB_REPOSITORY: "owner/repo" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), [
    "repeats=[]",
    "skip=[]",
    "Main will run every job because planning failed (GitHub requires GITHUB_REPOSITORY and GH_TOKEN).",
  ]);
  assert.equal(result.stderr, "");
});

test("plan drops even verified repeats when a note timestamp is missing", async () => {
  const routes = responses({
    [cleanPath]: { artifacts: [noteArtifact("main-repeat-clean", { created_at: undefined })] },
  });
  delete routes["/actions/runs/8"];
  const actual = await run("plan", { routes });
  assert.deepEqual(actual.output, ["repeats=[]", "skip=[]"]);
  assert.equal(actual.summary.length, 1);
  assert.match(actual.summary[0], /created_at/);
});

const success = { result: "success" };
const fullNeeds = {
  changes: { outputs: { build: "true", desktop_launch: "true", test_web: "true" } },
  lint: success,
  build: success,
  test_web: success,
  rust: success,
  mobile_native_static_analysis: success,
  release_smoke: success,
  test: success,
  test_server: success,
};

test("tested writes the merge commit tree and only the six eligible job names", async () => {
  const result = await run("tested", {
    routes: { [commitPath]: { tree: { sha: tree }, sha } },
    vars: { NEEDS: JSON.stringify(fullNeeds) },
  });
  assert.deepEqual(result, {
    output: [
      "tree=" + tree,
      'jobs=["lint","build","test_web","rust","mobile_native","release_smoke"]',
    ],
    summary: [],
  });
});

for (const gate of ["build", "desktop_launch", "test_web"]) {
  test("tested omits the partial build when the " + gate + " gate is false", () => {
    const needs = {
      ...fullNeeds,
      changes: { outputs: { ...fullNeeds.changes.outputs, [gate]: "false" } },
      test_web: { result: "skipped" },
      rust: { result: "cancelled" },
      release_smoke: { result: "failure" },
    };
    assert.deepEqual(testedJobs(needs), ["lint", "mobile_native"]);
  });
}

for (const [name, repeats, skip, needs, expected] of [
  ["no repeats", [], [], {}, { note: "none" }],
  ["already skipping", ["lint"], ["lint"], { lint: { result: "failure" } }, { note: "none" }],
  [
    "a cancelled repeat",
    ["lint", "test_web"],
    [],
    { lint: { result: "failure" }, test_web: { result: "cancelled" } },
    { note: "none" },
  ],
  [
    "a skipped repeat",
    ["lint", "test_web"],
    [],
    { lint: success, test_web: { result: "skipped" } },
    { note: "none" },
  ],
  ["a missing repeat", ["lint", "test_web"], [], { lint: success }, { note: "none" }],
  [
    "all repeats passing",
    ["lint", "mobile_native"],
    [],
    { ...fullNeeds, rust: { result: "failure" } },
    { note: "clean" },
  ],
  [
    "multiple failures in repeated jobs",
    ["lint", "mobile_native"],
    [],
    {
      ...fullNeeds,
      lint: { result: "failure" },
      mobile_native_static_analysis: { result: "failure" },
    },
    { note: "miss", failed: ["lint", "mobile_native"] },
  ],
]) {
  test("note handles " + name, () => {
    assert.deepEqual(practiceNote(repeats, skip, needs), expected);
  });
}

test("note prints none when REPEATS and SKIP are empty strings", async () => {
  const result = await run("note", {
    vars: { REPEATS: "", SKIP: "", NEEDS: JSON.stringify({ rust: success }) },
  });
  assert.deepEqual(result.output, ["note=none"]);
});

test("note prints miss and the failed repeat from NEEDS", async () => {
  assert.deepEqual(
    await run("note", {
      vars: {
        REPEATS: '["rust","test_web"]',
        SKIP: "[]",
        NEEDS: JSON.stringify({ rust: success, test_web: { result: "failure" } }),
      },
    }),
    { output: ["note=miss"], summary: ["Failed repeated jobs included test_web."] },
  );
});
