import { describe, expect, it } from "vite-plus/test";

import { analyzeCommandLine, optionValue, positionalArgs } from "./commandLine.ts";

describe("analyzeCommandLine", () => {
  it("splits a plain command into its program and arguments", () => {
    expect(analyzeCommandLine("glab mr view 42 -F json")).toEqual({
      program: "glab",
      args: ["mr", "view", "42", "-F", "json"],
      asksForJson: true,
      shaped: false,
    });
  });

  it.each([
    ["bash -lc 'glab mr view 42 -F json'"],
    ['/bin/zsh -c "glab mr view 42 -F json"'],
    ["sh -c 'glab mr view 42 -F json'"],
    ["bash -cl 'glab mr view 42 -F json'"],
  ])("unwraps one shell wrapper: %s", (command) => {
    expect(analyzeCommandLine(command)).toEqual({
      program: "glab",
      args: ["mr", "view", "42", "-F", "json"],
      asksForJson: true,
      shaped: false,
    });
  });

  it("unwraps only one wrapper", () => {
    expect(analyzeCommandLine(`bash -lc "sh -c 'glab mr view 42'"`)?.program).toBe("sh");
  });

  it.each([
    ["bash -lc 'glab mr view 42 -F json | jq .'", [], "| jq ."],
    ["bash -lc 'cd repo && glab mr view 42 -F json'", ["cd repo &&"], undefined],
    [
      'zsh -c "set -e; glab mr view 42 -F json 2>&1 || true"',
      ["set -e;", "2>&1", "|| true"],
      undefined,
    ],
  ])(
    "reads a compound script inside a wrapper by the same rules: %s",
    (command, harmless, filter) => {
      expect(analyzeCommandLine(command)).toEqual({
        program: "glab",
        args: ["mr", "view", "42", "-F", "json"],
        asksForJson: true,
        shaped: filter !== undefined,
        compound: { harmless, filter, runAs: undefined },
      });
    },
  );

  it("rejects a wrapper followed by extra arguments", () => {
    expect(analyzeCommandLine("bash -c 'glab mr view 42' extra")).toBeNull();
  });

  it("keeps a shell that runs a script file as the program", () => {
    expect(analyzeCommandLine("bash ./deploy.sh")?.program).toBe("bash");
  });

  it("strips leading variable assignments outside and inside a wrapper", () => {
    expect(analyzeCommandLine("GITLAB_HOST=gitlab.example.com NO_COLOR=1 glab mr view 42")).toEqual(
      {
        program: "glab",
        args: ["mr", "view", "42"],
        asksForJson: false,
        shaped: false,
      },
    );
    expect(
      analyzeCommandLine("FOO=1 bash -lc 'BAR=\"a b\" dp pair digest example-pair --json'"),
    ).toEqual({
      program: "dp",
      args: ["pair", "digest", "example-pair", "--json"],
      asksForJson: true,
      shaped: false,
    });
  });

  it("keeps an assignment-shaped word after the program as an argument", () => {
    expect(analyzeCommandLine("glab mr view KEY=1")?.args).toEqual(["mr", "view", "KEY=1"]);
  });

  it.each([
    ["/usr/local/bin/glab mr view 42", "glab"],
    ["./bin/dp initiative show --json", "dp"],
    ["../tools/dp initiative show --json", "dp"],
  ])("reduces a program path to its name: %s", (command, program) => {
    expect(analyzeCommandLine(command)?.program).toBe(program);
  });

  it("reads single quotes, double quotes, escapes and adjacent quoted parts", () => {
    expect(
      analyzeCommandLine(`dp pair digest 'my pair' "a \\"b\\"" ab'cd'"ef" x\\ y ''`)?.args,
    ).toEqual(["pair", "digest", "my pair", 'a "b"', "abcdef", "x y", ""]);
  });

  it("keeps operator characters inside quotes as text", () => {
    expect(analyzeCommandLine(`glab mr view 'a|b;c>d&e' "f<g(h)"`)?.args).toEqual([
      "mr",
      "view",
      "a|b;c>d&e",
      "f<g(h)",
    ]);
  });

  it("keeps a newline inside quotes", () => {
    expect(analyzeCommandLine("glab mr view 'a\nb'")?.args).toEqual(["mr", "view", "a\nb"]);
  });

  it("ignores surrounding whitespace and a trailing newline", () => {
    expect(analyzeCommandLine("  glab mr view 42 -F json\n")?.args).toEqual([
      "mr",
      "view",
      "42",
      "-F",
      "json",
    ]);
  });

  it.each([
    ["semicolon", "glab mr view 42 -F json; echo done"],
    ["background", "glab mr view 42 -F json &"],
    ["output redirection", "glab mr view 42 -F json > out.json"],
    ["append redirection", "glab mr view 42 -F json >> out.json"],
    ["input redirection", "glab mr view 42 -F json < input"],
    ["subshell", "(glab mr view 42 -F json)"],
    ["backticks", "glab mr view `cat id` -F json"],
    ["command substitution", "glab mr view $(cat id) -F json"],
    ["substitution in double quotes", 'glab mr view "$(cat id)" -F json'],
    ["backticks in double quotes", 'glab mr view "`cat id`" -F json'],
    ["heredoc", "glab mr view 42 -F json <<EOF\nbody\nEOF"],
    ["newline", "glab mr view 42 -F json\necho done"],
    ["carriage return", "glab mr view 42 -F json\r\necho done"],
  ])("rejects a %s", (_form, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([
    ["an unterminated single quote", "glab mr view 'oops"],
    ["an unterminated double quote", 'glab mr view "oops'],
    ["an empty command", ""],
    ["only whitespace", "   "],
    ["only assignments", "FOO=1 BAR=2"],
  ])("rejects %s", (_case, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([
    ["-F json"],
    ["-F=json"],
    ["--output json"],
    ["--output=json"],
    ["-output json"],
    ["--json"],
    ["-json"],
    ["--format json"],
    ["--format=json"],
    ["-format json"],
    ["-format=json"],
  ])("sees %s as asking for JSON", (flag) => {
    const invocation = analyzeCommandLine(`glab mr view 42 ${flag}`);
    expect(invocation?.asksForJson).toBe(true);
    expect(invocation?.shaped).toBe(false);
  });

  it.each([["-F text"], ["--output text"], ["--format jsonl"], [""], ["json"], ["--jsonish"]])(
    "does not see %j as asking for JSON",
    (flag) => {
      expect(analyzeCommandLine(`glab mr view 42 ${flag}`)?.asksForJson).toBe(false);
    },
  );

  it.each([
    ["--jq .title"],
    ["--jq=.title"],
    ["-jq .title"],
    ["--fields title"],
    ["--shape compact"],
    ["--all"],
    ["--items"],
    ["--each"],
    ["--format table"],
    ["--format=jsonl"],
  ])("sees %s as shaping the output", (flag) => {
    expect(analyzeCommandLine(`mcp-gateway call some_tool --json ${flag}`)?.shaped).toBe(true);
  });
});

const MR = "glab mr view 42 -F json";
const MR_ARGS = ["mr", "view", "42", "-F", "json"];

const compoundMr = (harmless: ReadonlyArray<string>, filter?: string) => ({
  program: "glab",
  args: MR_ARGS,
  asksForJson: true,
  shaped: filter !== undefined,
  compound: { harmless, filter, runAs: undefined },
});

describe("analyzeCommandLine on compound commands", () => {
  it.each([
    ["a plain command", MR],
    ["a wrapped plain command", `bash -lc '${MR}'`],
    ["a command after assignments", `NO_COLOR=1 ${MR}`],
  ])("records no compound for %s", (_case, command) => {
    const invocation = analyzeCommandLine(command);
    expect(invocation?.program).toBe("glab");
    expect(invocation).not.toHaveProperty("compound");
  });

  it.each([
    ["cd with a path", `cd repo && ${MR}`, ["cd repo &&"]],
    ["cd alone", `cd && ${MR}`, ["cd &&"]],
    ["cd joined by a semicolon", `cd ~/dev/rucode; ${MR}`, ["cd ~/dev/rucode;"]],
    ["cd to a quoted path", `cd 'a && b' && ${MR}`, ["cd 'a && b' &&"]],
    [
      "export of names and assignments",
      `export GITLAB_HOST=gitlab.example.com NO_COLOR && ${MR}`,
      ["export GITLAB_HOST=gitlab.example.com NO_COLOR &&"],
    ],
    ["unset", `unset GITLAB_TOKEN OTHER && ${MR}`, ["unset GITLAB_TOKEN OTHER &&"]],
    ["set -euo pipefail", `set -euo pipefail; ${MR}`, ["set -euo pipefail;"]],
    ["set with separate clusters", `set -e +u -o nounset && ${MR}`, ["set -e +u -o nounset &&"]],
    ["set +o errexit", `set +o errexit && ${MR}`, ["set +o errexit &&"]],
    ["several preludes", `set -e; cd repo && ${MR}`, ["set -e;", "cd repo &&"]],
  ])("accepts a harmless prelude: %s", (_case, command, harmless) => {
    expect(analyzeCommandLine(command)).toEqual(compoundMr(harmless));
  });

  it.each([
    ["cd -", `cd - && ${MR}`],
    ["cd with two arguments", `cd a b && ${MR}`],
    ["echo", `echo hi && ${MR}`],
    ["pushd", `pushd x && ${MR}`],
    ["source", `source env.sh && ${MR}`],
    ["dot", `. env.sh && ${MR}`],
    ["set -x", `set -x && ${MR}`],
    ["set -v", `set -v; ${MR}`],
    ["set -o with no name", `set -o && ${MR}`],
    ["set -o with another name", `set -o xtrace && ${MR}`],
    ["set alone", `set && ${MR}`],
    ["export -p", `export -p && ${MR}`],
    ["export alone", `export && ${MR}`],
    ["unset alone", `unset && ${MR}`],
    ["a prelude with a redirect", `cd repo 2>/dev/null && ${MR}`],
    ["a prelude joined by ||", `cd repo || ${MR}`],
    ["an assignment-only prelude", `FOO=1 && ${MR}`],
    ["a leading operator", `; ${MR}`],
    ["an unknown command first", `make build && ${MR}`],
  ])("rejects a prelude outside the closed list: %s", (_case, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([
    ["2>&1", `${MR} 2>&1`, ["2>&1"]],
    ["2>/dev/null", `${MR} 2>/dev/null`, ["2>/dev/null"]],
    ["2> /dev/null", `${MR} 2> /dev/null`, ["2> /dev/null"]],
    ["|| true", `${MR} || true`, ["|| true"]],
    ["|| :", `${MR} || :`, ["|| :"]],
    ["a redirect before the arguments end", "glab mr view 2>&1 42 -F json", ["2>&1"]],
    [
      "every piece in command order",
      `cd repo && ${MR} 2>/dev/null 2>&1 || true`,
      ["cd repo &&", "2>/dev/null", "2>&1", "|| true"],
    ],
  ])("accepts a harmless suffix: %s", (_case, command, harmless) => {
    expect(analyzeCommandLine(command)).toEqual(compoundMr(harmless));
  });

  it.each([
    ["stdout redirection", `${MR} 1> out`],
    ["stderr to a file", `${MR} 2>err.log`],
    ["stderr appended", `${MR} 2>>/dev/null`],
    ["stderr to another descriptor", `${MR} 2>&3`],
    ["a redirect glued to more text", `${MR} 2>&1x`],
    ["a multi-digit descriptor", "glab mr view 42>&1 -F json"],
    ["a descriptor that does not start its word", "glab mr view x2>/dev/null -F json"],
    ["both streams", `${MR} &> out`],
    ["a pipe of both streams", `${MR} |& grep x`],
    ["another fallback", `${MR} || echo failed`],
    ["a fallback that is not last", `${MR} || true && echo done`],
    ["a command after the program", `${MR} && echo done`],
    ["a trailing semicolon", `${MR};`],
    ["a trailing operator", `${MR} &&`],
  ])("rejects a suffix outside the closed list: %s", (_case, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([
    ["grep", `${MR} | grep -i stream`, [], "| grep -i stream"],
    ["two stages", `${MR} | grep x | head -5`, [], "| grep x | head -5"],
    [
      "redirect, filter and fallback",
      `${MR} 2>&1 | grep x || true`,
      ["2>&1", "|| true"],
      "| grep x",
    ],
    ["jq", `${MR} | jq .`, [], "| jq ."],
    ["sort and uniq with flags", `${MR} | sort -k 2 | uniq -c`, [], "| sort -k 2 | uniq -c"],
    ["jq without spaces", `${MR}|jq .`, [], "|jq ."],
    ["jq then head", `${MR} | jq -r .title | head -1`, [], "| jq -r .title | head -1"],
    [
      "a filter path with a quoted pipe",
      `${MR} | /usr/bin/grep "a|b"`,
      [],
      '| /usr/bin/grep "a|b"',
    ],
    [
      "every listed filter",
      `${MR} | egrep a | fgrep b | rg c | tail -2 | wc -l | sort | uniq | cut -c1 | tr a b | column | cat`,
      [],
      "| egrep a | fgrep b | rg c | tail -2 | wc -l | sort | uniq | cut -c1 | tr a b | column | cat",
    ],
    ["a prelude and a filter", `cd repo && ${MR} | grep x`, ["cd repo &&"], "| grep x"],
  ])(
    "accepts a filter tail and marks the output shaped: %s",
    (_case, command, harmless, filter) => {
      expect(analyzeCommandLine(command)).toEqual(compoundMr(harmless, filter));
    },
  );

  it.each([
    ["xargs", `${MR} | xargs echo`],
    ["tee", `${MR} | tee f`],
    ["a shell", `${MR} | sh`],
    ["sed", `${MR} | sed s/a/b/`],
    ["awk", `${MR} | awk '{print}'`],
    ["input from a pipe", `cat f | ${MR}`],
    ["a filter with a redirect", `${MR} | grep x 2>&1`],
    ["a filter writing to a file", `${MR} | grep x > out`],
    ["sort writing to a file", `${MR} | sort -o out`],
    ["sort with joined flags writing to a file", `${MR} | sort -uo out`],
    ["sort --output", `${MR} | sort --output=out`],
    ["uniq writing to a file", `${MR} | uniq - out`],
    ["a command after the filter", `${MR} | grep x && echo done`],
    ["an empty stage", `${MR} |`],
  ])("rejects a pipe outside the filter list: %s", (_case, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([
    ["with -H", "sudo -n -u work -H bash -lc 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'"],
    ["without -H", "sudo -n -u work bash -lc 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'"],
    [
      "with zsh -c",
      "sudo -n -u work -H zsh -c 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'",
    ],
    [
      "with a shell path",
      "sudo -n -u work /usr/bin/bash -cl 'mcp-gateway call jira_get_issue -a issueKey=ABC-1'",
    ],
  ])("reads the literal sudo wrapper %s and records the user", (_case, command) => {
    expect(analyzeCommandLine(command)).toEqual({
      program: "mcp-gateway",
      args: ["call", "jira_get_issue", "-a", "issueKey=ABC-1"],
      asksForJson: false,
      shaped: false,
      compound: { harmless: [], filter: undefined, runAs: "work" },
    });
  });

  it("reads a compound script inside the sudo wrapper", () => {
    expect(
      analyzeCommandLine(
        `sudo -n -u work -H bash -lc 'mcp-gateway call slack_search -a query="a b c" 2>&1 | head -c 800'`,
      ),
    ).toEqual({
      program: "mcp-gateway",
      args: ["call", "slack_search", "-a", "query=a b c"],
      asksForJson: false,
      shaped: true,
      compound: { harmless: ["2>&1"], filter: "| head -c 800", runAs: "work" },
    });
  });

  it.each([
    ["no -n", "sudo -u root bash -lc 'mcp-gateway call x'"],
    ["options in another order", "sudo -u work -n bash -lc 'mcp-gateway call x'"],
    ["-H before -u", "sudo -n -H -u work bash -lc 'mcp-gateway call x'"],
    ["another option", "sudo -n -u work -i bash -lc 'mcp-gateway call x'"],
    ["env before the shell", "sudo -n -u work env X=1 bash -lc 'mcp-gateway call x'"],
    ["an extra word after the script", "sudo -n -u work -H bash -lc 'mcp-gateway call x' extra"],
    ["a program that is not a shell", "sudo -n -u work -H python -c 'mcp-gateway call x'"],
    ["a shell with another flag", "sudo -n -u work bash -ic 'mcp-gateway call x'"],
    ["a flag as the user", "sudo -n -u -H bash -lc 'mcp-gateway call x'"],
    ["a sudo path", "/usr/bin/sudo -n -u work bash -lc 'mcp-gateway call x'"],
  ])("leaves sudo as the program for any other form: %s", (_case, command) => {
    const invocation = analyzeCommandLine(command);
    expect(invocation?.program).toBe("sudo");
    expect(invocation).not.toHaveProperty("compound");
  });

  it.each([
    ["background", `cd repo && ${MR} &`],
    ["subshell", `(cd repo && ${MR})`],
    ["substitution in a prelude", `cd $(pwd) && ${MR}`],
    ["newline after a prelude", `cd repo &&\n${MR}`],
    ["heredoc", `${MR} | jq . <<EOF\nx\nEOF`],
  ])("still rejects %s in a compound command", (_case, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([['recall find "x" --json --all'], ["dp initiative show example --json --all"]])(
    "keeps the output of %s unshaped",
    (command) => {
      expect(analyzeCommandLine(command)).toMatchObject({ asksForJson: true, shaped: false });
    },
  );

  it("still treats --all on a gateway call as shaping", () => {
    expect(analyzeCommandLine("mcp-gateway call some_tool --json --all")?.shaped).toBe(true);
  });
});

describe("positionalArgs", () => {
  it("skips flags, the values of value flags, and inline values", () => {
    expect(
      positionalArgs(
        ["mr", "view", "-R", "example/project", "--output=json", "-c", "42", "--", "-literal"],
        new Set(["-R", "--repo", "-F", "--output"]),
      ),
    ).toEqual(["mr", "view", "42", "-literal"]);
  });
});

describe("optionValue", () => {
  it("reads a separate or inline value for any of the names", () => {
    expect(optionValue(["ci", "get", "-b", "example-branch"], ["-b", "--branch"])).toBe(
      "example-branch",
    );
    expect(optionValue(["ci", "get", "--branch=example-branch"], ["-b", "--branch"])).toBe(
      "example-branch",
    );
  });

  it("returns undefined for a missing option or one with no value after it", () => {
    expect(optionValue(["ci", "get"], ["-b", "--branch"])).toBeUndefined();
    expect(optionValue(["ci", "get", "-b"], ["-b", "--branch"])).toBeUndefined();
  });
});
