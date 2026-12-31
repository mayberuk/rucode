const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { commandOutput, githubApi, githubPages } = require("./nightly.cjs");

const JOBS = ["lint", "build", "test_web", "rust", "mobile_native", "release_smoke"];
const BUILD_GATES = ["build", "desktop_launch", "test_web"];
const TRUSTED_WORKFLOW = ".github/workflows/ci.yml";
const MAX_RUN_AGE_MS = 24 * 60 * 60 * 1_000;
const REQUIRED_CLEAN_NOTES = 20;
const MAX_ARCHIVE_BYTES = 64 * 1024;

function needsJob(job) {
  return job === "mobile_native" ? "mobile_native_static_analysis" : job;
}

function testedJobs(needs) {
  return JOBS.filter((job) => {
    if (needs[needsJob(job)]?.result !== "success") return false;
    return job !== "build" || BUILD_GATES.every((gate) => needs.changes.outputs[gate] !== "false");
  });
}

function parseJobs(json) {
  const jobs = JSON.parse(json);
  if (!Array.isArray(jobs) || jobs.some((job) => !JOBS.includes(job))) {
    throw new Error("Expected a JSON array of eligible job names");
  }
  if (new Set(jobs).size !== jobs.length) throw new Error("The job list contains duplicates");
  return jobs;
}

function practiceNote(repeats, skip, needs) {
  const results = repeats.map((job) => needs[needsJob(job)]?.result);
  if (!repeats.length || skip.length || results.includes("cancelled")) return { note: "none" };
  const failed = repeats.filter((_, index) => results[index] === "failure");
  if (failed.length) return { note: "miss", failed };
  return { note: results.every((result) => result === "success") ? "clean" : "none" };
}

function timestamp(value, label) {
  const time = Date.parse(value);
  if (typeof value !== "string" || !Number.isFinite(time)) {
    throw new Error(label + " is missing or invalid");
  }
  return time;
}

function positiveId(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(label + " is missing or invalid");
  return value;
}

function refusal(run, repositoryId, now) {
  for (const field of ["path", "event", "status"]) {
    if (typeof run?.[field] !== "string" || !run[field]) {
      throw new Error("Workflow run " + field + " is missing or invalid");
    }
  }
  const headRepositoryId = positiveId(run.head_repository?.id, "Workflow run head_repository.id");
  const age = now - timestamp(run.created_at, "Workflow run created_at");

  if (run.path !== TRUSTED_WORKFLOW) return "the artifact did not come from the CI workflow";
  if (run.event !== "pull_request") return "the CI run was not a pull request run";
  if (headRepositoryId !== repositoryId) return "the pull request run came from a fork";
  if (run.status !== "completed") return "the pull request run has not completed";
  if (typeof run.conclusion !== "string" || !run.conclusion) {
    throw new Error("Workflow run conclusion is missing or invalid");
  }
  if (run.conclusion !== "success") return "the pull request run did not conclude with success";
  if (age < 0) return "the pull request run has a future timestamp";
  if (age > MAX_RUN_AGE_MS) return "the pull request run is older than 24 hours";
}

async function countCleanNotes(api, repositoryId, clean, misses) {
  // Misses invalidate clean notes at the same timestamp, so insert them first for stable sorting.
  const notes = [...misses.map((note) => ({ ...note, miss: true })), ...clean].sort(
    (left, right) => right.time - left.time,
  );
  const runTrust = new Map();
  const cleanIds = new Set();

  for (const note of notes) {
    const runId = positiveId(note.workflowRunId, "Practice note workflow_run.id");
    if (!runTrust.has(runId)) {
      const response = await api("/actions/runs/" + runId);
      const run = await response.json();
      runTrust.set(
        runId,
        run?.path === TRUSTED_WORKFLOW &&
          run.event === "push" &&
          run.head_branch === "main" &&
          run.head_repository?.id === repositoryId,
      );
    }
    if (!runTrust.get(runId)) continue;
    if (note.miss) break;
    cleanIds.add(note.id);
    if (cleanIds.size === REQUIRED_CLEAN_NOTES) break;
  }
  return cleanIds.size;
}

function repeatPlan(jobs, cleanCount) {
  const skipping = cleanCount >= REQUIRED_CLEAN_NOTES;
  const reason = skipping
    ? "Main is skipping repeated jobs after " + cleanCount + " clean notes."
    : "Main is in practice with " +
      cleanCount +
      " of " +
      REQUIRED_CLEAN_NOTES +
      " required clean notes.";
  return { repeats: jobs, skip: skipping ? jobs : [], reason };
}

async function artifactRecords(api, name) {
  const records = [];
  for await (const artifacts of githubPages(api, "/actions/artifacts", "artifacts", { name })) {
    for (const artifact of artifacts) {
      if (typeof artifact?.name !== "string") throw new Error("Artifact name is missing");
      if (artifact.name !== name) continue;
      if (typeof artifact.expired !== "boolean")
        throw new Error("Artifact expired flag is missing");
      if (artifact.expired) continue;
      records.push({
        id: positiveId(artifact.id, "Artifact id"),
        time: timestamp(artifact.created_at, "Artifact created_at"),
        workflowRunId: artifact.workflow_run?.id,
      });
    }
  }
  return records;
}

async function downloadJobs(api, artifact) {
  const response = await api("/actions/artifacts/" + artifact.id + "/zip");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_ARCHIVE_BYTES) throw new Error("Tested jobs archive exceeds 64 KiB");
    chunks.push(chunk);
  }

  const directory = mkdtempSync(join(tmpdir(), "tested-jobs-"));
  const zip = join(directory, "artifact.zip");
  try {
    writeFileSync(zip, Buffer.concat(chunks));
    const json = execFileSync("unzip", ["-p", zip, "jobs.json"], {
      encoding: "utf8",
      maxBuffer: 4_096,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    return parseJobs(json);
  } finally {
    try {
      unlinkSync(zip);
    } finally {
      rmdirSync(directory);
    }
  }
}

async function commitTree(api, sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("GITHUB_SHA is missing or invalid");
  const response = await api("/git/commits/" + sha);
  const commit = await response.json();
  const tree = commit?.tree?.sha;
  if (typeof tree !== "string" || !/^[0-9a-f]{40}$/.test(tree)) {
    throw new Error("GitHub did not provide a valid commit tree hash");
  }
  return tree;
}

async function plan(api, env, now) {
  const repositoryId = positiveId(Number(env.GITHUB_REPOSITORY_ID), "GITHUB_REPOSITORY_ID");
  const tree = await commitTree(api, env.GITHUB_SHA);
  const artifacts = await artifactRecords(api, "tested-tree-" + tree);
  let reason = "no tested artifact was found for this tree";
  for (const artifact of artifacts.sort(
    (left, right) => right.time - left.time || right.id - left.id,
  )) {
    const runId = positiveId(artifact.workflowRunId, "Artifact workflow_run.id");
    const response = await api("/actions/runs/" + runId);
    const refused = refusal(await response.json(), repositoryId, now);
    if (refused) {
      reason = refused;
      continue;
    }

    const jobs = await downloadJobs(api, artifact);
    const [clean, misses] = await Promise.all([
      artifactRecords(api, "main-repeat-clean"),
      artifactRecords(api, "main-repeat-miss"),
    ]);
    return repeatPlan(jobs, await countCleanNotes(api, repositoryId, clean, misses));
  }
  return { repeats: [], skip: [], reason: "Main will run every job because " + reason + "." };
}

async function runCommand(
  command,
  { env, fetch, output, summary, now = Date.now() } = commandOutput(),
) {
  switch (command) {
    case "plan": {
      let result;
      try {
        result = await plan(githubApi(env, fetch), env, now);
      } catch (error) {
        result = {
          repeats: [],
          skip: [],
          reason:
            "Main will run every job because planning failed (" +
            error.message.replace(/\s+/g, " ") +
            ").",
        };
      }
      output("repeats=" + JSON.stringify(result.repeats));
      output("skip=" + JSON.stringify(result.skip));
      summary(result.reason);
      break;
    }
    case "note": {
      const { note, failed } = practiceNote(
        parseJobs(env.REPEATS?.trim() || "[]"),
        parseJobs(env.SKIP?.trim() || "[]"),
        JSON.parse(env.NEEDS),
      );
      output("note=" + note);
      if (failed) summary("Failed repeated jobs included " + failed.join(", ") + ".");
      break;
    }
    case "tested": {
      const jobs = testedJobs(JSON.parse(env.NEEDS));
      const tree = await commitTree(githubApi(env, fetch), env.GITHUB_SHA);
      output("tree=" + tree);
      output("jobs=" + JSON.stringify(jobs));
      break;
    }
    default:
      throw new Error("Usage: node .github/scripts/main-repeats.cjs plan|note|tested");
  }
}

if (require.main === module) {
  runCommand(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { practiceNote, refusal, repeatPlan, runCommand, testedJobs };
