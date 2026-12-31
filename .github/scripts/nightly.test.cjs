const assert = require("node:assert/strict");
const test = require("node:test");

const { runCommand } = require("./nightly.cjs");

const sha = "b".repeat(40);
const base = "a".repeat(40);
const env = {
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_SHA: sha,
  GITHUB_EVENT_NAME: "schedule",
  GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/full-ci.yml@refs/heads/main",
  GITHUB_RUN_ID: "55",
  GITHUB_RUN_ATTEMPT: "2",
  GH_TOKEN: "test-token",
};
const historyPath =
  "/actions/workflows/full-ci.yml/runs?branch=main&status=completed&per_page=100&page=1";
const jobsPath = "/actions/runs/55/attempts/2/jobs?per_page=100&page=1";

function night(fields = {}) {
  return {
    id: 54,
    status: "completed",
    conclusion: "success",
    event: "schedule",
    head_branch: "main",
    head_sha: sha,
    created_at: "2026-12-29T02:00:00Z",
    ...fields,
  };
}

async function run(command, { routes = {}, vars = {} } = {}) {
  const pending = new Map(Object.entries(routes));
  const unexpected = [];
  const output = [];
  const summary = [];
  await runCommand(command, {
    env: { ...env, ...vars },
    fetch: async (url, options) => {
      const api = "https://api.github.com/repos/owner/repo";
      const path = String(url).slice(api.length);
      if (
        !String(url).startsWith(api + "/") ||
        !pending.has(path) ||
        options.headers.Authorization !== "Bearer test-token" ||
        !(options.signal instanceof AbortSignal)
      ) {
        unexpected.push(String(url));
        throw new Error("Unexpected request " + url);
      }
      const result = pending.get(path);
      pending.delete(path);
      return result instanceof Response ? result : Response.json(result);
    },
    output: (line) => output.push(line),
    summary: (line) => summary.push(line),
  });
  assert.deepEqual(unexpected, []);
  assert.deepEqual([...pending.keys()], []);
  return { output, summary };
}

const green = night({ id: 53, created_at: "2026-12-28T02:00:00Z" });
for (const [name, runs, expected] of [
  ["same commit green", [night()], "false"],
  ["same commit skipped", [night({ conclusion: "skipped" })], "false"],
  ["same commit red", [night({ conclusion: "failure" })], "true"],
  ["older green and newer scheduled red", [green, night({ conclusion: "failure" })], "true"],
  [
    "older green and newer manual red",
    [night({ event: "workflow_dispatch", conclusion: "failure" }), green],
    "true",
  ],
  ["older green and newer cancellation", [night({ conclusion: "cancelled" }), green], "true"],
  ["the prior green is for a different commit", [night({ head_sha: base })], "true"],
  ["a newer green is for a different commit", [night({ head_sha: base }), green], "true"],
  ["no prior run", [], "true"],
  [
    "a current in-progress run",
    [night({ id: 55, status: "in_progress", conclusion: null }), green],
    "false",
  ],
  ["a successful manually started night", [night({ event: "workflow_dispatch" })], "false"],
  ["a newer non-nightly event", [night({ event: "push", conclusion: "failure" }), green], "false"],
  [
    "a newer off-main run",
    [night({ head_branch: "feature", conclusion: "failure" }), green],
    "false",
  ],
  [
    "a newer green supersedes a prior failure",
    [night(), { ...green, conclusion: "failure" }],
    "false",
  ],
]) {
  test("scheduled plan handles " + name, async () => {
    const result = await run("plan", { routes: { [historyPath]: { workflow_runs: runs } } });
    assert.deepEqual(result.output, ["run=" + expected]);
  });
}

test("manual plan always runs without fetching history", async () => {
  const result = await run("plan", { vars: { GITHUB_EVENT_NAME: "workflow_dispatch" } });
  assert.deepEqual(result.output, ["run=true"]);
});

test("plan keeps the same rule for a different repository nightly workflow file", async () => {
  const result = await run("plan", {
    vars: { GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/cc-night.yml@refs/heads/main" },
    routes: { [historyPath.replace("full-ci.yml", "cc-night.yml")]: { workflow_runs: [night()] } },
  });
  assert.deepEqual(result.output, ["run=false"]);
});

test("plan runs all tests when GitHub returns an error", async () => {
  const result = await run("plan", {
    routes: { [historyPath]: new Response(null, { status: 502 }) },
  });
  assert.deepEqual(result.output, ["run=true"]);
  assert.equal(result.summary.length, 1);
  assert.match(result.summary[0], /HTTP 502/);
});

test("report renders failures, the last green comparison and seeded commands for each failed part", async () => {
  const repo = "https://github.com/owner/repo";
  const result = await run("report", {
    vars: { NIGHTLY_RESULT: "failure", ORDER_SEED: "12345" },
    routes: {
      [historyPath]: {
        workflow_runs: [
          night({ id: 55, head_sha: sha, created_at: "2026-12-30T02:00:00Z" }),
          night({ conclusion: "failure" }),
          { ...green, head_sha: base },
          night({ id: 52, head_sha: "c".repeat(40), created_at: "2026-12-27T02:00:00Z" }),
        ],
      },
      [jobsPath]: {
        jobs: [
          { id: 21, name: "Full CI / Test Server 3", conclusion: "failure" },
          { id: 22, name: "Full CI / Test Web 2", conclusion: "timed_out" },
          { id: 23, name: "Full CI / Lint", conclusion: "cancelled" },
          { id: 24, name: "Full CI / Test Web 1", conclusion: "success" },
          { id: 25, name: "Full CI / Build", conclusion: "skipped" },
          { id: 26, name: "Report", conclusion: null },
        ],
      },
    },
  });
  assert.deepEqual(result.output, []);
  assert.equal(result.summary.length, 1);
  assert.deepEqual(result.summary[0].split("\n"), [
    "## Nightly CI — red",
    "",
    "Commit: `" + sha + "`",
    "Order seed: `12345`",
    "[Compare with the last green night](" + repo + "/compare/" + base + "..." + sha + ")",
    "",
    "### Failed jobs",
    "",
    "- [Full CI / Test Server 3](" + repo + "/actions/runs/55/job/21) (failure)",
    "  `mise exec -- vp run --filter t3 test --shard 3/8 --sequence.shuffle.tests --sequence.seed 12345`",
    "- [Full CI / Test Web 2](" + repo + "/actions/runs/55/job/22) (timed_out)",
    "  `mise exec -- vp run --filter @t3tools/web test --shard 2/2 --sequence.shuffle --sequence.seed 12345`",
    "- [Full CI / Lint](" + repo + "/actions/runs/55/job/23) (cancelled)",
  ]);
});

test("report renders green with no failures and no prior green commit", async () => {
  const result = await run("report", {
    vars: { NIGHTLY_RESULT: "success", ORDER_SEED: "71" },
    routes: {
      [historyPath]: { workflow_runs: [] },
      [jobsPath]: { jobs: [{ id: 24, name: "Test Web 1", conclusion: "success" }] },
    },
  });
  assert.deepEqual(result, {
    output: [],
    summary: [
      "## Nightly CI — green\n\nCommit: `" +
        sha +
        "`\nOrder seed: `71`\nNo previous green night is available for comparison.",
    ],
  });
});
