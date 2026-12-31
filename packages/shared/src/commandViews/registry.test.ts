// oxlint-disable effecttsgo/node-builtin-import -- The captured fixtures are read synchronously.
import * as NodeFS from "node:fs";
import { OrchestrationV2CommandSummary } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  commandCompoundChips,
  MAX_COMMAND_SUMMARY_BYTES,
  parseCommandView,
  summarizeCommandExecution,
} from "./registry.ts";

const fixtureText = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const mrOutput = fixtureText("glab-mr-view.json");
const mrFixture = JSON.parse(mrOutput);
const digestErrorOutput = fixtureText("dp-pair-digest-error.json");
const digestErrorFixture = JSON.parse(digestErrorOutput);

const MR_COMMAND = "glab mr view 42 -R example/project -F json";
const MR_TITLE = { view: "glab.mr.view", subject: "!42", chips: [] };
const MR_SUMMARY = {
  ...MR_TITLE,
  chips: [
    { fact: "status", value: mrFixture.state, tone: "info" },
    { fact: "flag", value: "draft" },
    { fact: "status", value: mrFixture.head_pipeline.status, tone: "success" },
  ],
};
const MAX_PARSED_OUTPUT_BYTES = 256 * 1024;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const decodeSummary = Schema.decodeUnknownOption(OrchestrationV2CommandSummary);

const settled = (command: string, output: string | undefined, exitCode?: number) =>
  summarizeCommandExecution({ command, output, exitCode, running: false });

describe("discovery commands", () => {
  it.each(["recall frobnicate", "mcp-gateway frobnicate", "iter8 frobnicate"])(
    "leaves %s as a plain command",
    (command) => {
      expect(settled(command, mrOutput, 0)).toBeUndefined();
      expect(parseCommandView(command, mrOutput)).toBeUndefined();
    },
  );

  it("keeps the discovery title and shell chips on a wrapped, prefixed and filtered command", () => {
    const command = `/usr/bin/zsh -lc 'cd repo && mcp-gateway tools --search "x" 2>&1 | head -15'`;
    const summary = settled(command, mrOutput, 0);
    expect(summary).toStrictEqual({
      view: "mcp-gateway.call",
      subject: "mcp-gateway tools",
      chips: [],
      discovery: { program: "mcp-gateway", verb: "tools" },
    });
    expect(utf8Bytes(JSON.stringify(summary))).toBeLessThanOrEqual(MAX_COMMAND_SUMMARY_BYTES);
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
    expect(commandCompoundChips(command)).toStrictEqual([
      { kind: "harmless", text: "cd repo &&" },
      { kind: "harmless", text: "2>&1" },
      { kind: "filter", text: "| head -15" },
    ]);
  });
});

describe("command view gating", () => {
  it.each([
    ["an unknown program", "kubectl get pods -o json"],
    ["a known program with an unregistered subcommand", "glab mr list -F json"],
    ["a known program with no subcommand", "glab"],
  ])("gives nothing for %s", (_case, command) => {
    expect(settled(command, mrOutput, 0)).toBeUndefined();
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
  });

  it.each([
    ["redirected", `${MR_COMMAND} > mr.json`],
    ["xargs-piped", `${MR_COMMAND} | xargs echo`],
    ["followed by a write", `${MR_COMMAND} | jq .title; rm mr.json`],
    ["followed by a write on its own line", `${MR_COMMAND}\nrm mr.json`],
    ["substituted by a write", "glab mr view $(rm mr.json) -F json"],
    ["substituted by a write inside quotes", 'glab mr view "$(rm mr.json)" -F json'],
    ["joined to an in-place edit", `${MR_COMMAND}; sed -i s/a/b/ mr.json`],
    ["joined to a write in the background", `${MR_COMMAND} & rm mr.json`],
    ["fed a here-document", `${MR_COMMAND} <<EOF\nrm mr.json\nEOF`],
    ["defined in a function", `q() { ${MR_COMMAND}; }; q`],
    ["joined to two gateway tools", `${MR_COMMAND}; mcp-gateway call a; mcp-gateway call b`],
    [
      "joined to a second gateway tool in a substitution",
      "id=$(mcp-gateway call a | jq -r .id); mcp-gateway call b -a id=$id",
    ],
    ["joined to a script named like a shell word", `./test; ${MR_COMMAND}`],
    ["followed by a comment and a write", `${MR_COMMAND} # read it\nrm mr.json`],
    ["joined to a sed script that runs a command", `${MR_COMMAND}; sed '1e rm mr.json' a.md`],
    ["joined to a sed script that writes a file", `${MR_COMMAND}; sed 's|a|b|w mr.json' a.md`],
    ["joined to an awk program from a file", `${MR_COMMAND}; awk -f fix.awk a.md`],
  ])("gives no summary for a %s command", (_case, command) => {
    expect(settled(command, mrOutput, 0)).toBeUndefined();
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
  });

  it.each([
    ["an echo after it", `${MR_COMMAND}; echo done`, "!42", 0],
    ["a file piped into it", `cat mr.json | ${MR_COMMAND}`, "!42", 0],
    ["a pipe that is not a plain filter", `${MR_COMMAND} | sed -n 1,20p`, "!42", 0],
    ["reads around it", `cat a.md\n${MR_COMMAND} 2>&1 | head -5\ngrep -n x b.md`, "!42", 2],
    ["a time limit", `timeout 60 ${MR_COMMAND}`, "!42", 0],
    ["its output kept in a variable", `mr=$(${MR_COMMAND}); echo "$mr" | jq .title`, "!42", 1],
    ["a loop variable", "for id in 1 2; do glab mr view $id; done | head -5", undefined, 0],
    ["a call after a lookup", `mcp-gateway tools; ${MR_COMMAND}`, "!42", 1],
  ])("gives title only for %s", (_case, command, subject, others) => {
    expect(settled(command, mrOutput, 1)).toEqual({
      view: "glab.mr.view",
      ...(subject === undefined ? {} : { subject }),
      chips: [],
    });
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
    expect(commandCompoundChips(command)).toEqual(
      others === 0 ? [] : [{ kind: "others", count: others }],
    );
  });

  it("names the gateway call, which may write, ahead of a lookup on the same line", () => {
    const command = `${MR_COMMAND}; mcp-gateway call slack_post_message -a channel_id=C1`;
    expect(settled(command, "", 0)?.subject).toBe("slack_post_message");
    expect(commandCompoundChips(command)).toEqual([{ kind: "others", count: 1 }]);
  });

  it("names several calls of one gateway tool by the tool, not by one call's subject", () => {
    const call = (key: string) => `mcp-gateway call jira_transition_issue -a issueKey=${key}`;
    expect(settled(`${call("AB-1")}; ls`, "", 0)?.subject).toBe("AB-1");
    expect(settled(`${call("AB-1")}; ${call("AB-2")}`, "", 0)?.subject).toBe(
      "jira_transition_issue",
    );
  });

  it.each([
    ["chained", `cd repo && ${MR_COMMAND}`],
    ["stderr-merged", `${MR_COMMAND} 2>&1`],
    ["stderr-silenced", `${MR_COMMAND} 2>/dev/null`],
    ["stderr-silenced with a space", `${MR_COMMAND} 2> /dev/null`],
    ["or-true", `${MR_COMMAND} || true`],
    ["or-colon", `${MR_COMMAND} || :`],
    ["fully wrapped", `set -euo pipefail; cd repo && ${MR_COMMAND} 2>&1 || true`],
    ["shell-wrapped and chained", `bash -lc 'cd repo && ${MR_COMMAND}'`],
  ])("gives a %s command the bare command's full summary and view", (_case, command) => {
    expect(settled(command, mrOutput, 0)).toEqual(MR_SUMMARY);
    expect(parseCommandView(command, mrOutput)).toMatchObject({
      view: "glab.mr.view",
      iid: mrFixture.iid,
      title: mrFixture.title,
    });
  });

  it.each([
    ["piped", `${MR_COMMAND} | jq .`],
    ["grep-filtered", `${MR_COMMAND} | grep -i draft`],
    ["filtered with a fallback", `${MR_COMMAND} 2>&1 | head -50 || true`],
    ["chained and filtered", `cd repo && ${MR_COMMAND} | jq -r .title`],
  ])("gives title only and no view for a %s command", (_case, command) => {
    expect(settled(command, mrOutput, 0)).toEqual(MR_TITLE);
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
  });

  it("gives title only when the command did not ask for JSON", () => {
    expect(settled("glab mr view 42 -R example/project", mrOutput, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
    expect(parseCommandView("glab mr view 42 -R example/project", mrOutput)).toBeUndefined();
  });

  it("gives title only when the command shaped its JSON", () => {
    const command = `${MR_COMMAND} --jq .state`;
    expect(settled(command, mrOutput, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
  });

  it.each([
    ["truncated", mrOutput.slice(0, Math.floor(mrOutput.length / 2))],
    ["not JSON", "merge request !42 is open"],
    ["the wrong shape", JSON.stringify({ iid: "forty-two", title: 1 })],
    ["a JSON array", "[]"],
    ["empty", ""],
  ])("gives title only when the output is %s", (_case, output) => {
    expect(settled(MR_COMMAND, output, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
    expect(parseCommandView(MR_COMMAND, output)).toBeUndefined();
  });

  it("gives title only when there is no output", () => {
    expect(settled(MR_COMMAND, undefined, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
  });

  it("decodes output of exactly 256 KiB and skips one byte more", () => {
    const atCap = mrOutput + " ".repeat(MAX_PARSED_OUTPUT_BYTES - utf8Bytes(mrOutput));
    expect(utf8Bytes(atCap)).toBe(MAX_PARSED_OUTPUT_BYTES);
    expect(settled(MR_COMMAND, atCap, 0)?.chips.length).toBeGreaterThan(0);
    expect(parseCommandView(MR_COMMAND, atCap)?.view).toBe("glab.mr.view");

    const overCap = `${atCap} `;
    expect(settled(MR_COMMAND, overCap, 0)?.chips).toEqual([]);
    expect(parseCommandView(MR_COMMAND, overCap)).toBeUndefined();
  });

  it("measures the output cap in UTF-8 bytes, not characters", () => {
    const base = JSON.stringify({ ...mrFixture, title: "" });
    const multiByteTitle = "é".repeat((MAX_PARSED_OUTPUT_BYTES - base.length) / 2 + 8);
    const output = JSON.stringify({ ...mrFixture, title: multiByteTitle });
    expect(output.length).toBeLessThan(MAX_PARSED_OUTPUT_BYTES);
    expect(utf8Bytes(output)).toBeGreaterThan(MAX_PARSED_OUTPUT_BYTES);
    expect(settled(MR_COMMAND, output, 0)?.chips).toEqual([]);
    expect(parseCommandView(MR_COMMAND, output)).toBeUndefined();
  });

  it("treats an absent exit code as success", () => {
    expect(settled(MR_COMMAND, mrOutput)?.chips.length).toBeGreaterThan(0);
  });

  it("gives title only while the command runs, even with partial output", () => {
    for (const output of [undefined, mrOutput]) {
      expect(
        summarizeCommandExecution({
          command: MR_COMMAND,
          output,
          exitCode: undefined,
          running: true,
        }),
      ).toEqual({ view: "glab.mr.view", subject: "!42", chips: [] });
    }
  });
});

describe("commandCompoundChips", () => {
  it.each([
    ["a simple command", MR_COMMAND],
    ["a compound command with no view", "cd repo && kubectl get pods -o json | jq ."],
    [
      "a sudo form that is not read through",
      "sudo -u root bash -lc 'mcp-gateway call jira_get_issue'",
    ],
  ])("gives no chips for %s", (_case, command) => {
    expect(commandCompoundChips(command)).toEqual([]);
  });

  it("gives a harmless chip for each prelude and redirect", () => {
    expect(commandCompoundChips(`cd repo && ${MR_COMMAND} 2>&1`)).toEqual([
      { kind: "harmless", text: "cd repo &&" },
      { kind: "harmless", text: "2>&1" },
    ]);
  });

  it("gives one filter chip for the whole filter tail", () => {
    expect(commandCompoundChips(`${MR_COMMAND} | grep -i draft | head -3`)).toEqual([
      { kind: "filter", text: "| grep -i draft | head -3" },
    ]);
  });

  it("gives a run-as chip alone for a simple command under sudo", () => {
    expect(
      commandCompoundChips(
        "sudo -n -u work bash -lc 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'",
      ),
    ).toEqual([{ kind: "runAs", text: "sudo -u work" }]);
  });

  it("orders the run-as user, the harmless pieces, then the filter", () => {
    expect(
      commandCompoundChips(
        `sudo -n -u work -H bash -lc 'cd /tmp && mcp-gateway call slack_search -a query="a b" 2>&1 | head -c 800 || true'`,
      ),
    ).toEqual([
      { kind: "runAs", text: "sudo -u work" },
      { kind: "harmless", text: "cd /tmp &&" },
      { kind: "harmless", text: "2>&1" },
      { kind: "harmless", text: "|| true" },
      { kind: "filter", text: "| head -c 800" },
    ]);
  });
});

describe("failed commands", () => {
  const DIGEST_COMMAND = "dp pair digest example-pair --json";

  it("gives one error chip carrying the JSON error message", () => {
    const summary = settled(DIGEST_COMMAND, digestErrorOutput, 6);
    const message: string = digestErrorFixture.msg;
    expect(message.length).toBeGreaterThan(40);
    expect(summary).toEqual({
      view: "dp.pair.digest",
      subject: "example-pair",
      chips: [{ fact: "error", value: `${message.slice(0, 39)}…`, tone: "error" }],
    });
  });

  it.each([
    ["message", JSON.stringify({ message: "boom" })],
    ["error string", JSON.stringify({ error: "boom" })],
    ["error object", JSON.stringify({ error: { message: "boom" } })],
  ])("reads the error from a %s field", (_field, output) => {
    expect(settled(DIGEST_COMMAND, output, 1)?.chips).toEqual([
      { fact: "error", value: "boom", tone: "error" },
    ]);
  });

  it.each([
    ["plain text", "claude is not on PATH"],
    ["JSON without an error message", JSON.stringify({ ok: false, code: "tool_missing" })],
    ["successful-looking JSON", fixtureText("dp-pair-digest.json")],
    ["an empty error message", JSON.stringify({ msg: "  " })],
    ["no output", undefined],
  ])("gives no chips for %s", (_case, output) => {
    expect(settled(DIGEST_COMMAND, output, 6)).toEqual({
      view: "dp.pair.digest",
      subject: "example-pair",
      chips: [],
    });
  });

  it("does not decode the view of a failed command", () => {
    expect(settled(MR_COMMAND, mrOutput, 1)?.chips).toEqual([]);
  });

  it.each([
    ["dp pair digest example-pair", "dp.pair.digest", "example-pair"],
    [`${DIGEST_COMMAND} --jq .msg`, "dp.pair.digest", "example-pair"],
    ["recall turns q --format jsonl", "recall.turns", "q"],
    ["mcp-gateway call list-dashboards --all", "mcp-gateway.call", "list-dashboards"],
    ["mcp-gateway call list-dashboards -a result_query=msg", "mcp-gateway.call", "list-dashboards"],
  ])("keeps only the title for errors from %s", (command, view, subject) => {
    expect(settled(command, digestErrorOutput, 6)).toEqual({ view, subject, chips: [] });
  });

  it("reads a JSON error from an unshaped gateway call with its default format", () => {
    expect(settled("mcp-gateway call get-pipeline-jobs", '{"error":"Unavailable"}', 1)).toEqual({
      view: "mcp-gateway.call",
      subject: "get-pipeline-jobs",
      service: "GitLab",
      chips: [{ fact: "error", value: "Unavailable", tone: "error" }],
    });
  });
});

describe("summary budget", () => {
  const encodedBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));

  const expectWithinBudget = (summary: unknown) => {
    expect(summary).toBeDefined();
    expect(encodedBytes(summary)).toBeLessThanOrEqual(MAX_COMMAND_SUMMARY_BYTES);
    expect(Option.isSome(decodeSummary(summary))).toBe(true);
  };

  it("is 300 bytes", () => {
    expect(MAX_COMMAND_SUMMARY_BYTES).toBe(300);
  });

  it("truncates a long subject and long chip values to fit", () => {
    const branch = "b".repeat(500);
    const output = JSON.stringify({
      ...mrFixture,
      state: "s".repeat(500),
      draft: true,
      head_pipeline: { ...mrFixture.head_pipeline, status: "p".repeat(500) },
    });
    const summary = settled(`glab mr view ${branch} -F json`, output, 0);
    expectWithinBudget(summary);
    expect(summary?.subject?.endsWith("…")).toBe(true);
    expect(summary?.subject?.startsWith("bbbb")).toBe(true);
    expect(summary?.chips[0]?.value?.endsWith("…")).toBe(true);
  });

  it("keeps multi-byte text within the byte budget without splitting a character", () => {
    const branch = "🚀".repeat(200);
    const output = JSON.stringify({
      ...mrFixture,
      state: "é".repeat(200),
      draft: true,
      head_pipeline: { ...mrFixture.head_pipeline, status: "🚀".repeat(200) },
    });
    const summary = settled(`glab mr view ${branch} -F json`, output, 0);
    expectWithinBudget(summary);
    expect(summary?.subject?.isWellFormed()).toBe(true);
    for (const chip of summary?.chips ?? []) {
      expect(chip.value?.isWellFormed() ?? true).toBe(true);
    }
  });

  it("drops trailing chips before giving up the subject", () => {
    const branch = "é".repeat(500);
    const output = JSON.stringify({
      ...mrFixture,
      state: "é".repeat(20),
      draft: true,
      head_pipeline: { ...mrFixture.head_pipeline, status: "é".repeat(200) },
    });
    const summary = settled(`glab mr view ${branch} -F json`, output, 0);
    expectWithinBudget(summary);
    expect(summary?.subject?.length).toBe(80);
    expect(summary?.chips).toEqual([{ fact: "status", value: "é".repeat(20) }]);
  });

  it("keeps a running command's long subject within the budget", () => {
    const summary = summarizeCommandExecution({
      command: `dp pair digest ${"🚀".repeat(300)} --json`,
      output: undefined,
      exitCode: undefined,
      running: true,
    });
    expectWithinBudget(summary);
  });

  it("keeps a long error message within the budget", () => {
    const summary = settled(
      `dp pair digest ${"x".repeat(300)} --json`,
      JSON.stringify({ msg: "🚀".repeat(300) }),
      6,
    );
    expectWithinBudget(summary);
    expect(summary?.chips[0]?.fact).toBe("error");
  });
});
