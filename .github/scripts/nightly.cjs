const { appendFileSync } = require("node:fs");

const REQUEST_TIMEOUT_MS = 10_000;

function githubApi(env, fetch) {
  if (!env.GITHUB_REPOSITORY || !env.GH_TOKEN) {
    throw new Error("GitHub requires GITHUB_REPOSITORY and GH_TOKEN");
  }
  const base = env.GITHUB_API_URL || "https://api.github.com";
  return async (path) => {
    const response = await fetch(base + "/repos/" + env.GITHUB_REPOSITORY + path, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + env.GH_TOKEN,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("GitHub returned HTTP " + response.status + " for " + path);
    return response;
  };
}

async function* githubPages(api, path, key, filters = {}) {
  const query = new URLSearchParams({ ...filters, per_page: "100" });
  for (let page = 1; ; page++) {
    query.set("page", String(page));
    const response = await api(path + "?" + query);
    const data = await response.json();
    if (!Array.isArray(data?.[key])) throw new Error("GitHub response is missing " + key);
    yield data[key];
    if (!/(?:^|,)\s*<[^>]+>;\s*rel="next"/.test(response.headers.get("link") || "")) return;
  }
}

function commandOutput(env = process.env) {
  return {
    env,
    fetch: globalThis.fetch,
    output(line) {
      console.log(line);
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, line + "\n");
    },
    summary(markdown) {
      console.log(markdown);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + "\n");
    },
  };
}

function isGreen(conclusion) {
  return conclusion === "success" || conclusion === "skipped";
}

function newestNight(runs, { excludeId, greenOnly = false } = {}) {
  let newest;
  let newestTime = -Infinity;
  for (const run of runs) {
    if (
      run.head_branch !== "main" ||
      run.status !== "completed" ||
      !["schedule", "workflow_dispatch"].includes(run.event) ||
      String(run.id) === excludeId ||
      (greenOnly && !isGreen(run.conclusion))
    ) {
      continue;
    }
    const time = Date.parse(run.created_at);
    if (!Number.isFinite(time)) throw new Error("Nightly run is missing a valid created_at");
    if (time > newestTime || (time === newestTime && run.id > newest.id)) {
      newest = run;
      newestTime = time;
    }
  }
  return newest;
}

function shouldRunNightly(event, sha, latest) {
  return event !== "schedule" || !sha || latest?.head_sha !== sha || !isGreen(latest.conclusion);
}

async function findNight(api, env, greenOnly = false) {
  const workflow = /\/\.github\/workflows\/([^/@]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? "")?.[1];
  if (!workflow) throw new Error("GITHUB_WORKFLOW_REF is missing the nightly workflow filename");
  const path = "/actions/workflows/" + encodeURIComponent(workflow) + "/runs";
  const filters = { branch: "main", status: "completed" };
  for await (const runs of githubPages(api, path, "workflow_runs", filters)) {
    const latest = newestNight(runs, { excludeId: env.GITHUB_RUN_ID, greenOnly });
    if (latest) return latest;
  }
}

function reproducePart(name, seed) {
  const part = /(?:^| \/ )Test (Server|Web) (\d+)$/.exec(name);
  if (!part) return;
  const [, suite, number] = part;
  if (suite === "Server" && /^[1-8]$/.test(number)) {
    return (
      "mise exec -- vp run --filter t3 test --shard " +
      number +
      "/8 --sequence.shuffle.tests --sequence.seed " +
      seed
    );
  }
  if (suite === "Web" && /^[1-4]$/.test(number)) {
    return (
      "mise exec -- vp run --filter @t3tools/web test --shard " +
      number +
      "/4 --sequence.shuffle --sequence.seed " +
      seed
    );
  }
}

function markdownLabel(text) {
  return text.replace(/[\\\[\]<>*_`]/g, "\\$&").replace(/\s+/g, " ");
}

function renderReport({ repositoryUrl, runId, sha, seed, conclusion, jobs, previousSha }) {
  const lines = [
    "## Nightly CI — " + (isGreen(conclusion) ? "green" : "red"),
    "",
    "Commit: `" + sha + "`",
    "Order seed: `" + (seed || "unavailable") + "`",
    previousSha
      ? "[Compare with the last green night](" +
        repositoryUrl +
        "/compare/" +
        previousSha +
        "..." +
        sha +
        ")"
      : "No previous green night is available for comparison.",
  ];

  const failed = jobs.filter((job) =>
    ["failure", "cancelled", "timed_out", "startup_failure", "action_required", "stale"].includes(
      job.conclusion,
    ),
  );
  if (failed.length) lines.push("", "### Failed jobs", "");
  for (const job of failed) {
    const url = repositoryUrl + "/actions/runs/" + runId + "/job/" + job.id;
    lines.push("- [" + markdownLabel(job.name) + "](" + url + ") (" + job.conclusion + ")");
    const command = seed && reproducePart(job.name, seed);
    if (command) lines.push("  `" + command + "`");
  }
  return lines.join("\n");
}

async function report(api, env) {
  const {
    GITHUB_REPOSITORY,
    GITHUB_SERVER_URL = "https://github.com",
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: attempt,
    NIGHTLY_RESULT: conclusion,
    ORDER_SEED: seed,
  } = env;
  if (!/^\d+$/.test(runId) || !/^\d+$/.test(attempt) || !conclusion || !sha) {
    throw new Error(
      "Nightly report requires GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SHA and NIGHTLY_RESULT",
    );
  }
  if (seed && !/^\d+$/.test(seed)) throw new Error("ORDER_SEED must be a non-negative integer");

  const jobs = [];
  const jobsPath = "/actions/runs/" + runId + "/attempts/" + attempt + "/jobs";
  for await (const page of githubPages(api, jobsPath, "jobs")) jobs.push(...page);
  const previous = await findNight(api, env, true);
  return renderReport({
    repositoryUrl: GITHUB_SERVER_URL + "/" + GITHUB_REPOSITORY,
    runId,
    sha,
    seed,
    conclusion,
    jobs,
    previousSha: previous?.head_sha,
  });
}

async function runCommand(command, { env, fetch, output, summary } = commandOutput()) {
  switch (command) {
    case "plan": {
      let run = true;
      if (env.GITHUB_EVENT_NAME === "schedule") {
        try {
          const latest = await findNight(githubApi(env, fetch), env);
          run = shouldRunNightly(env.GITHUB_EVENT_NAME, env.GITHUB_SHA, latest);
        } catch (error) {
          summary(
            "Nightly CI will run because GitHub history was unavailable (" + error.message + ").",
          );
        }
      }
      output("run=" + run);
      break;
    }
    case "report":
      summary(await report(githubApi(env, fetch), env));
      break;
    default:
      throw new Error("Usage: node .github/scripts/nightly.cjs plan|report");
  }
}

if (require.main === module) {
  runCommand(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  commandOutput,
  githubApi,
  githubPages,
  newestNight,
  renderReport,
  runCommand,
  shouldRunNightly,
};
