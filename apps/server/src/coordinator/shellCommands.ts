import type * as Path from "effect/Path";

export interface ShellCommand {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
}

type ShellPath = Pick<Path.Path, "basename" | "isAbsolute" | "resolve">;

const assignment = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const whitespace = /[ \t\r]/;
const wordBoundary = /[\s;&|()<>]|^$/;
const homeVariable = /^\$(?:HOME\b|\{HOME\})/;
const maxDepth = 8;

const leadingKeywords = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!"]);

interface CommandGroup {
  commands: Array<{ words: string[]; globs: number[] } | CommandGroup>;
  end: number;
}

function simpleCommands(
  line: string,
  home: string | undefined,
  start = 0,
  depth = 0,
): CommandGroup | null {
  if (depth > maxDepth) return null;
  const commands: CommandGroup["commands"] = [];
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let words: string[] = [];
  let globs: number[] = [];
  let quoted = false;
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  let redirect: "file" | "heredoc" | "heredoc-strip-tabs" | undefined;

  function finishWord() {
    if (word === undefined) return;
    if (redirect === "heredoc" || redirect === "heredoc-strip-tabs") {
      heredocs.push({ delimiter: word, stripTabs: redirect === "heredoc-strip-tabs" });
    } else if (
      redirect === undefined &&
      (words.length > 0 || quoted || !leadingKeywords.has(word))
    ) {
      words.push(word);
    }
    quoted = false;
    word = undefined;
    redirect = undefined;
  }

  for (let index = start; index < line.length; index++) {
    const character = line.charAt(index);
    const next = line.charAt(index + 1);
    const homePrefix =
      character === "$" && quote !== "'" && !word
        ? homeVariable.exec(line.slice(index))?.[0]
        : undefined;
    if (character === "\\" && quote !== "'") {
      if (next === "") return null;
      if (next !== "\n") quoted = true;
      if (quote === '"' && !'"\\$`\n'.includes(next)) {
        word = (word ?? "") + character;
      } else {
        if (next !== "\n") word = (word ?? "") + next;
        index++;
      }
    } else if (quote !== "'" && character === "$" && next === "(") {
      const nested = simpleCommands(line, home, index + 2, depth + 1);
      if (nested === null) return null;
      commands.push(nested);
      index = nested.end;
      word = (word ?? "") + "$()";
    } else if (home !== undefined && homePrefix !== undefined && redirect === undefined) {
      word = home;
      index += homePrefix.length - 1;
    } else if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else if (quote === '"' && character === "`") return null;
      else word = (word ?? "") + character;
    } else if (character === "'" || character === '"') {
      quoted = true;
      word ??= "";
      quote = character;
    } else if (character === "#" && word === undefined) {
      const end = line.indexOf("\n", index);
      if (end < 0) break;
      index = end - 1;
    } else if (whitespace.test(character)) {
      finishWord();
    } else if (";&|()\n".includes(character) && !(character === "&" && next === ">")) {
      finishWord();
      if (redirect !== undefined) return null;
      if (words.length > 0) commands.push({ words, globs });
      words = [];
      globs = [];
      if (character === ")") {
        return depth > 0 && heredocs.length === 0 ? { commands, end: index } : null;
      } else if (character === "(") {
        const nested = simpleCommands(line, home, index + 1, depth + 1);
        if (nested === null) return null;
        commands.push(nested);
        index = nested.end;
      } else if (character === "\n") {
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
    } else if (character === "`") {
      return null;
    } else if (
      home !== undefined &&
      character === "~" &&
      word === undefined &&
      redirect === undefined &&
      (next === "/" || wordBoundary.test(next))
    ) {
      word = home;
    } else {
      if (
        character === "*" &&
        word?.endsWith("/") &&
        redirect === undefined &&
        wordBoundary.test(next)
      ) {
        globs.push(words.length);
      }
      word = (word ?? "") + character;
    }
  }

  finishWord();
  if (depth > 0 || quote !== undefined || redirect !== undefined || heredocs.length > 0)
    return null;
  if (words.length > 0) commands.push({ words, globs });
  return { commands, end: line.length };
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

function chdirOption(path: ShellPath, cwd: string | undefined, options: ReadonlyArray<string>) {
  for (let index = 0; index < options.length; index++) {
    const arg = options[index];
    const directory =
      arg === "-C" || arg === "--chdir" || arg === "--cd"
        ? options[++index]
        : arg?.match(/^--(?:chdir|cd)=(.*)$/)?.[1];
    if (directory !== undefined) cwd = resolveFrom(path, cwd, directory);
  }
  return cwd;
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
    if (name === "mise") {
      const subcommand = args[skipOptions(args, 0, ["-C", "--cd", "-E", "--env"])];
      const separator = args.indexOf("--");
      if ((subcommand !== "exec" && subcommand !== "x") || separator < 0)
        return { name, args, cwd };
      cwd = chdirOption(path, cwd, args.slice(0, separator));
      tokens = args.slice(separator + 1);
    } else if (["pnpm", "yarn", "bun", "vp"].includes(name) && args[0] === "exec") {
      tokens = args.slice(args[1] === "--" ? 2 : 1);
    } else if (
      (name === "pnpm" || name === "yarn") &&
      (args[0] === "vitest" || args[0] === "jest")
    ) {
      tokens = args;
    } else if (/^python(?:3(?:\.\d+)?)?$/.test(name) && args[0] === "-m" && args[1] === "pytest") {
      tokens = args.slice(1);
    } else if (Object.hasOwn(wrapperOptions, name)) {
      const start = skipOptions(args, 0, wrapperOptions[name] ?? []);
      if (name === "env") cwd = chdirOption(path, cwd, args.slice(0, start));
      tokens = args.slice(name === "timeout" ? start + 1 : start);
      if ((name === "npx" || name === "bunx") && tokens[0]) {
        const runner = /^(vitest|jest)@.+$/.exec(tokens[0])?.[1];
        if (runner) tokens = [runner, ...tokens.slice(1)];
      }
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
  home?: string,
  depth = 0,
): ReadonlyArray<ShellCommand> | null {
  const group = depth <= maxDepth ? simpleCommands(line, home) : null;
  if (group === null) return null;
  const result: ShellCommand[] = [];

  function read(group: CommandGroup, cwd: string | undefined): boolean {
    for (const part of group.commands) {
      if ("commands" in part) {
        if (!read(part, cwd)) return false;
        continue;
      }
      const { words, globs } = part;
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
        if (script === undefined) return false;
        const nested = shellCommands(path, script, command.cwd, home, depth + 1);
        if (nested === null) return false;
        result.push(...nested);
      } else {
        if (name === "rm") {
          for (const glob of globs) {
            const index = glob - (words.length - args.length);
            const target = args[index];
            if (target !== undefined) args[index] = target.slice(0, -1);
          }
        }
        result.push(name === "git" ? gitCommand(path, command) : command);
      }
    }
    return true;
  }
  return read(group, initialCwd) ? result : null;
}
