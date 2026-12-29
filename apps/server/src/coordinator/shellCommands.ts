import type * as Path from "effect/Path";

export interface ShellCommand {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
}

type ShellPath = Pick<Path.Path, "basename" | "isAbsolute" | "resolve">;

const assignment = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const whitespace = /[ \t\r]/;

function simpleCommands(line: string): string[][] | null {
  const commands: string[][] = [];
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  let redirect: "file" | "heredoc" | "heredoc-strip-tabs" | undefined;

  function finishWord() {
    if (word === undefined) return;
    if (redirect === "heredoc" || redirect === "heredoc-strip-tabs") {
      heredocs.push({ delimiter: word, stripTabs: redirect === "heredoc-strip-tabs" });
    } else if (redirect === undefined) {
      words.push(word);
    }
    word = undefined;
    redirect = undefined;
  }

  for (let index = 0; index < line.length; index++) {
    const character = line.charAt(index);
    const next = line.charAt(index + 1);
    if (character === "\\" && quote !== "'") {
      if (next === "") return null;
      if (quote === '"' && !'"\\$`\n'.includes(next)) {
        word = (word ?? "") + character;
      } else {
        if (next !== "\n") word = (word ?? "") + next;
        index++;
      }
    } else if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else if (quote === '"' && (character === "`" || (character === "$" && next === "("))) {
        return null;
      } else word = (word ?? "") + character;
    } else if (character === "'" || character === '"') {
      word ??= "";
      quote = character;
    } else if (character === "#" && word === undefined) {
      const end = line.indexOf("\n", index);
      if (end < 0) break;
      index = end - 1;
    } else if (whitespace.test(character)) {
      finishWord();
    } else if (";&|\n".includes(character) && !(character === "&" && next === ">")) {
      finishWord();
      if (redirect !== undefined) return null;
      if (words.length > 0) commands.push(words);
      words = [];
      if (character === "\n") {
        for (const { delimiter, stripTabs } of heredocs) {
          let bodyLine: string;
          do {
            if (index >= line.length) return null;
            const start = index + 1;
            const end = line.indexOf("\n", start);
            index = end < 0 ? line.length : end;
            bodyLine = line.slice(start, index);
            if (stripTabs) bodyLine = bodyLine.replace(/^\t+/, "");
          } while (bodyLine !== delimiter);
        }
        heredocs.length = 0;
      } else if (character !== ";" && (next === character || next === "&")) {
        index++;
      }
    } else if ("<>&".includes(character)) {
      if (word !== undefined && /^\d+$/.test(word) && redirect === undefined) word = undefined;
      finishWord();
      if (redirect !== undefined) return null;
      redirect = "file";
      if (character === "<" && next === "<") {
        index++;
        const marker = line.charAt(index + 1);
        if (marker === "<") index++;
        else {
          redirect = marker === "-" ? "heredoc-strip-tabs" : "heredoc";
          if (marker === "-") index++;
        }
      } else if (next === ">" || next === "&" || next === "|") {
        index++;
        if (character === "&" && line.charAt(index + 1) === ">") index++;
      }
    } else if ("()`".includes(character) || (character === "$" && next === "(")) {
      return null;
    } else {
      word = (word ?? "") + character;
    }
  }

  finishWord();
  if (quote !== undefined || redirect !== undefined || heredocs.length > 0) return null;
  if (words.length > 0) commands.push(words);
  return commands;
}

function skipOptions(
  args: ReadonlyArray<string>,
  start: number,
  takesValue: ReadonlyArray<string>,
) {
  let index = start;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return index + 1;
    if (arg === undefined || arg === "-" || !arg.startsWith("-")) return index;
    if (takesValue.includes(arg)) index++;
  }
  return index;
}

const wrapperOptions: Readonly<Record<string, ReadonlyArray<string>>> = {
  env: ["-u", "--unset", "-C", "--chdir"],
  command: [],
  time: ["-f", "--format", "-o", "--output"],
  nice: ["-n", "--adjustment"],
  sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from"],
  timeout: ["-k", "--kill-after", "-s", "--signal"],
  nohup: [],
  npx: ["-p", "--package"],
  bunx: ["-p", "--package"],
};

function resolveFrom(path: ShellPath, cwd: string | undefined, target: string) {
  if (path.isAbsolute(target)) return path.resolve(target);
  return cwd === undefined ? undefined : path.resolve(cwd, target);
}

function unwrap(path: ShellPath, initial: ReadonlyArray<string>, initialCwd: string | undefined) {
  let tokens = initial;
  let cwd = initialCwd;
  while (tokens.length > 0) {
    const index = tokens.findIndex((token) => !assignment.test(token));
    if (index < 0) return null;
    const name = path.basename(tokens[index] ?? "");
    const args = tokens.slice(index + 1);
    if (
      name === "command" &&
      args.slice(0, skipOptions(args, 0, [])).some((arg) => /^-p*[vV]/.test(arg))
    ) {
      return { name, args, cwd };
    }
    if (name === "mise" && (args[0] === "exec" || args[0] === "x")) {
      const separator = args.indexOf("--");
      if (separator < 0) return { name, args, cwd };
      tokens = args.slice(separator + 1);
    } else if ((name === "pnpm" || name === "yarn" || name === "bun") && args[0] === "exec") {
      tokens = args.slice(args[1] === "--" ? 2 : 1);
    } else if (Object.hasOwn(wrapperOptions, name)) {
      const start = skipOptions(args, 0, wrapperOptions[name] ?? []);
      if (name === "env") {
        for (let index = 0; index < start; index++) {
          const arg = args[index];
          const directory =
            arg === "-C" || arg === "--chdir"
              ? args[++index]
              : arg?.startsWith("--chdir=")
                ? arg.slice("--chdir=".length)
                : undefined;
          if (directory !== undefined) cwd = resolveFrom(path, cwd, directory);
        }
      }
      tokens = args.slice(name === "timeout" ? start + 1 : start);
    } else {
      return { name, args, cwd };
    }
  }
  return null;
}

function gitCommand(path: ShellPath, command: ShellCommand): ShellCommand {
  const { args } = command;
  let cwd = command.cwd;
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      index++;
      break;
    }
    if (arg === undefined || !arg.startsWith("-")) break;
    if (arg === "-C") {
      const target = args[++index];
      if (target) cwd = resolveFrom(path, cwd, target);
    } else if (["-c", "--config-env", "--git-dir", "--work-tree", "--namespace"].includes(arg)) {
      index++;
    }
  }
  return { ...command, args: args.slice(index), cwd };
}

export function shellCommands(
  path: ShellPath,
  line: string,
  initialCwd: string | undefined,
  depth = 0,
): ReadonlyArray<ShellCommand> | null {
  const commands = depth <= 8 ? simpleCommands(line) : null;
  if (commands === null) return null;
  const result: ShellCommand[] = [];
  let cwd = initialCwd;
  for (const words of commands) {
    const command = unwrap(path, words, cwd);
    if (command === null) continue;
    const { name, args } = command;
    if (name === "cd") {
      const target = args[skipOptions(args, 0, [])];
      cwd =
        target === undefined || target === "-" || /[$~]/.test(target)
          ? undefined
          : resolveFrom(path, command.cwd, target);
    } else if (name === "bash" || name === "sh" || name === "zsh") {
      const flag = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
      if (flag < 0 || args.slice(0, flag).some((arg) => !arg.startsWith("-"))) continue;
      const script = args[flag + 1];
      if (script === undefined) return null;
      const nested = shellCommands(path, script, command.cwd, depth + 1);
      if (nested === null) return null;
      result.push(...nested);
    } else {
      result.push(name === "git" ? gitCommand(path, command) : command);
    }
  }
  return result;
}
