// oxlint-disable effecttsgo/node-builtin-import -- The captured fixtures are read synchronously.
import * as NodeFS from "node:fs";
import type {
  OrchestrationV2CommandSummary,
  OrchestrationV2CommandSummaryChip,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  type CommandCompoundChip,
  commandCompoundChips,
  parseCommandView,
  summarizeCommandExecution,
} from "./registry.ts";

const fixtureText = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const findOutput = fixtureText("recall-find.json");
const findFixture = JSON.parse(findOutput);
const initiativeOutput = fixtureText("dp-initiative-show.json");
const jiraOutput = fixtureText("mcp-gateway-jira-get-issue.json");
const jiraIssue = JSON.parse(jiraOutput).issue;
const slackHead = fixtureText("mcp-gateway-slack-search.json").slice(0, 800);
const turnsTail = "Example text 2.\nExample text 3.\n";

const findChips: ReadonlyArray<OrchestrationV2CommandSummaryChip> = [
  { fact: "passages", count: findFixture.sessions[0].shown.length },
  { fact: "sessions", count: findFixture.sessions.length },
];
// The initiative fixture has five unmerged parts across three open waves.
const initiativeChips: ReadonlyArray<OrchestrationV2CommandSummaryChip> = [
  { fact: "wave", count: 1, total: 3 },
  { fact: "mergedParts", count: 0, total: 5 },
];
const jiraChips: ReadonlyArray<OrchestrationV2CommandSummaryChip> = [
  { fact: "status", value: jiraIssue.status.name, tone: "info" },
  { fact: "issueType", value: jiraIssue.issueType.name },
  { fact: "priority", value: jiraIssue.priority.name },
];

interface ReplayCase {
  readonly name: string;
  readonly command: string;
  readonly output: string;
  readonly summary: OrchestrationV2CommandSummary | undefined;
  readonly view: string | undefined;
  readonly chips: ReadonlyArray<CommandCompoundChip>;
}

const noCard = (name: string, command: string, output = ""): ReplayCase => ({
  name,
  command,
  output,
  summary: undefined,
  view: undefined,
  chips: [],
});

// Commands agents ran in December, with real names and ids replaced; outputs are small stand-ins.
const cases: ReadonlyArray<ReplayCase> = [
  {
    name: "a plain recall find",
    command: 'recall find "command run card" --json',
    output: findOutput,
    summary: { view: "recall.find", subject: "command run card", chips: findChips },
    view: "recall.find",
    chips: [],
  },
  {
    name: "recall turns merged and tailed",
    command:
      'recall turns "supervisor" --since 10d --author human --all --budget 2500 2>&1 | tail -80',
    output: turnsTail,
    summary: { view: "recall.turns", subject: "supervisor", chips: [] },
    view: undefined,
    chips: [
      { kind: "harmless", text: "2>&1" },
      { kind: "filter", text: "| tail -80" },
    ],
  },
  {
    name: "recall find after cd, merged and tailed",
    command:
      'cd ~/dev/cc-plugins && recall find "brainstorm" --all --mine --since 10w --brief --limit 40 --budget 2500 2>&1 | tail -60',
    output: turnsTail,
    summary: { view: "recall.find", subject: "brainstorm", chips: [] },
    view: undefined,
    chips: [
      { kind: "harmless", text: "cd ~/dev/cc-plugins &&" },
      { kind: "harmless", text: "2>&1" },
      { kind: "filter", text: "| tail -60" },
    ],
  },
  {
    name: "recall JSON that a filter passed through whole",
    command: 'recall find "command run card" --json 2>&1 | tail -80',
    output: findOutput,
    summary: { view: "recall.find", subject: "command run card", chips: [] },
    view: undefined,
    chips: [
      { kind: "harmless", text: "2>&1" },
      { kind: "filter", text: "| tail -80" },
    ],
  },
  {
    name: "recall find across every repository",
    command: 'recall find "x" --json --all',
    output: findOutput,
    summary: { view: "recall.find", subject: "x", chips: findChips },
    view: "recall.find",
    chips: [],
  },
  {
    name: "a gateway search under sudo, cut to 800 bytes",
    command: `sudo -n -u work -H bash -lc 'mcp-gateway call slack_search -a query="a b c" 2>&1 | head -c 800'`,
    output: slackHead,
    summary: { view: "mcp-gateway.call", subject: "a b c", service: "Slack", chips: [] },
    view: undefined,
    chips: [
      { kind: "runAs", text: "sudo -u work" },
      { kind: "harmless", text: "2>&1" },
      { kind: "filter", text: "| head -c 800" },
    ],
  },
  {
    name: "a Jira issue under sudo",
    command: "sudo -n -u work -H bash -lc 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'",
    output: jiraOutput,
    summary: { view: "mcp-gateway.call", subject: "ABC-1", service: "Jira", chips: jiraChips },
    view: "mcp-gateway.call",
    chips: [{ kind: "runAs", text: "sudo -u work" }],
  },
  noCard(
    "a Jira issue under sudo as root without -n",
    "sudo -u root bash -lc 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'",
    jiraOutput,
  ),
  noCard(
    "a Jira issue under sudo through env",
    "sudo -n -u work env X=1 bash -lc 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'",
    jiraOutput,
  ),
  {
    name: "a gateway tool search",
    command: 'mcp-gateway tools --search "gitlab merge request" 2>&1 | head -15',
    output: "",
    summary: {
      view: "mcp-gateway.call",
      subject: "mcp-gateway tools",
      chips: [],
      discovery: { program: "mcp-gateway", verb: "tools" },
    },
    view: undefined,
    chips: [
      { kind: "harmless", text: "2>&1" },
      { kind: "filter", text: "| head -15" },
    ],
  },
  {
    name: "recall guide under Codex's shell",
    command: "/usr/bin/zsh -lc 'recall guide'",
    output: "",
    summary: {
      view: "mcp-gateway.call",
      subject: "recall guide",
      chips: [],
      discovery: { program: "recall", verb: "guide" },
    },
    view: undefined,
    chips: [],
  },
  noCard("an iter8 round lookup", "iter8 show R95 2>&1 | head -c 8000"),
  noCard(
    "recall inside bwrap",
    `/usr/bin/zsh -c 'bwrap --ro-bind / / --dev /dev --proc /proc --unshare-net /home/example/.local/bin/recall turns "yes/no with comments" --session example-session --all --mine --no-update --all-terms --limit 1 --hits 1 --budget 350'`,
  ),
  noCard(
    "an iter8 version check chained with other commands",
    "/usr/bin/zsh -lc '/home/example/.local/bin/iter8 version --json && diff -qr -x .in_use /home/example/.claude/plugins/cache/iter8/iter8/0.4.1 plugins/iter8 && git status --short && git tag --contains abc1234 | head'",
  ),
  {
    name: "Claude's dp initiative show followed by an echo",
    command: 'dp initiative show friction-fixes-1208 --json; echo "exit=$?"',
    output: initiativeOutput,
    summary: { view: "dp.initiative.show", subject: "friction-fixes-1208", chips: [] },
    view: undefined,
    chips: [],
  },
  {
    name: "Codex's dp initiative show under zsh",
    command: "/usr/bin/zsh -lc 'dp initiative show friction-fixes-1208 --json'",
    output: initiativeOutput,
    summary: { view: "dp.initiative.show", subject: "friction-fixes-1208", chips: initiativeChips },
    view: "dp.initiative.show",
    chips: [],
  },
  {
    name: "Claude's plain dp initiative show",
    command: "dp initiative show rucode-asks-dec --json",
    output: initiativeOutput,
    summary: { view: "dp.initiative.show", subject: "rucode-asks-dec", chips: initiativeChips },
    view: "dp.initiative.show",
    chips: [],
  },
  {
    name: "Codex's dp initiative show under zsh, second pair",
    command: "/usr/bin/zsh -lc 'dp initiative show rucode-asks-dec --json'",
    output: initiativeOutput,
    summary: { view: "dp.initiative.show", subject: "rucode-asks-dec", chips: initiativeChips },
    view: "dp.initiative.show",
    chips: [],
  },
  {
    name: "a gateway call reading its input from a pipe",
    command: "cat payload.json | mcp-gateway call jira_get_issue -a issueKey=ABC-1",
    output: jiraOutput,
    summary: { view: "mcp-gateway.call", subject: "ABC-1", service: "Jira", chips: [] },
    view: undefined,
    chips: [],
  },
];

describe("recorded agent commands", () => {
  it.each(cases)("$name", ({ command, output, summary, view, chips }) => {
    expect(summarizeCommandExecution({ command, output, exitCode: 0, running: false })).toEqual(
      summary,
    );
    expect(parseCommandView(command, output)?.view).toBe(view);
    expect(commandCompoundChips(command)).toEqual(chips);
  });
});
