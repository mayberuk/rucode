import type { CommandCompound, CommandInvocation } from "./types.ts";

const SHELLS = new Set(["sh", "bash", "zsh"]);
const SHELL_COMMAND_FLAGS = new Set(["-c", "-lc", "-cl"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXPORT_ARGUMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:=.*)?$/s;
const SUDO_USER = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const SET_CLUSTER = /^[-+][euo]+$/;
const SET_OPTION_NAMES = new Set(["pipefail", "errexit", "nounset"]);
const FILTER_PROGRAMS = new Set([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "column",
  "cat",
  "jq",
]);
// Shell words that can stand before a program in a loop, a condition or a group.
const LEAD_INS = new Set(["do", "then", "else", "if", "while", "until", "!", "{", "time"]);
// Shell syntax, and programs that leave nothing worth counting.
const SHELL_WORDS = new Set([
  "for",
  "done",
  "fi",
  "}",
  "true",
  ":",
  "echo",
  "printf",
  "sleep",
  "test",
  "[",
  "[[",
]);
// Other programs that only print, with any flag.
const READERS = new Set([
  "basename",
  "diff",
  "dirname",
  "du",
  "ls",
  "nl",
  "pwd",
  "readlink",
  "realpath",
  "seq",
  "stat",
  "uptime",
  "which",
]);
const BLOCK_ENDS = new Set(["done", "fi", "}"]);
const SYSTEM_BIN = /^\/(?:usr\/)?bin\/[^/]+$/;
// Only addresses, `p`, `d`, `q`, `=` and `s`, whose `e` and `w` flags run a command and write a file.
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\]|\\.)*/I?)`;
const SED_PRINTS = new RegExp(
  String.raw`^(?:\s*(?:${SED_ADDRESS}(?:,(?:${SED_ADDRESS}|\+\d+))?[ \t]*!?)?(?:[pdq=]|s([^\w\s\\])(?:(?!\1)[^\\]|\\.)*\1(?:(?!\1)[^\\]|\\.)*\1[gIp\d]*)[ \t]*(?:;|\n|$))+$`,
);
const WRITES_FILE = /^(?:\d*|&)>(?!&\d|[>|]?\s*\/dev\/null$)/;
const NO_OP_FALLBACKS = new Set(["true", ":"]);
const STDERR_REDIRECTS = ["2>&1", "2>/dev/null"];
const REDIRECT_DELIMITERS = " \t|;&";
const DEV_NULL = "/dev/null";
const JSON_VALUE_FLAGS = new Set(["-F", "--output", "-output", "--format", "-format"]);
const JSON_SWITCHES = new Set(["--json", "-json"]);
const FORMAT_FLAGS = new Set(["--format", "-format"]);
const SHAPING_FLAGS = new Set(["jq", "fields", "shape", "items", "each"]);
// recall's `--all` widens which sessions it searches and leaves its JSON whole.
const PROGRAM_SHAPING_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["mcp-gateway", new Set(["all"])],
]);

type Operator = "&&" | "||" | ";" | "|";

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Word extends Span {
  readonly text: string;
}

interface SimpleCommand {
  readonly words: ReadonlyArray<Word>;
  readonly redirects: ReadonlyArray<Span>;
  /** The scripts inside its `$(…)` and backticks. */
  readonly substitutions: ReadonlyArray<string>;
  // Absent only on the last command, so every operator has a command after it.
  readonly operator: (Span & { readonly kind: Operator }) | undefined;
}

function stderrRedirectEnd(source: string, start: number): number {
  let end = -1;
  for (const form of STDERR_REDIRECTS) {
    if (source.startsWith(form, start)) end = start + form.length;
  }
  if (end === -1 && source.startsWith("2>", start)) {
    let target = start + 2;
    while (source[target] === " " || source[target] === "\t") target += 1;
    if (target > start + 2 && source.startsWith(DEV_NULL, target)) end = target + DEV_NULL.length;
  }
  if (end === -1) return -1;
  const after = source[end];
  return after === undefined || REDIRECT_DELIMITERS.includes(after) ? end : -1;
}

/** The index after the `$(…)` or backtick substitution opening at `start`, or -1 when it never closes. */
function substitutionEnd(source: string, start: number): number {
  if (source[start] === "`") {
    const close = source.indexOf("`", start + 1);
    return close === -1 ? -1 : close + 1;
  }
  let depth = 0;
  let quoted = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === "$" && !quoted && source[index + 1] === "'") return -1;
    if (char === "\\") index += 1;
    else if (char === '"') quoted = !quoted;
    else if (char === "'" && !quoted) {
      index = source.indexOf("'", index + 1);
      if (index === -1) return -1;
    } else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/**
 * Splits a command line into simple commands joined by `&&`, `||`, `;` or `|`, or returns null when
 * it holds anything else: another redirection, a background `&`, `|&`, a subshell, a substitution
 * or an unquoted newline. With `mixed`, only a subshell, a function, a here-document or an unclosed
 * quote returns null: a newline or `&` ends a command, and a redirection and its target are not words.
 */
function splitCommands(source: string, mixed = false): SimpleCommand[] | null {
  const commands: SimpleCommand[] = [];
  let words: Word[] = [];
  let redirects: Span[] = [];
  let substitutions: string[] = [];
  let word = "";
  let wordStart = -1;
  let index = 0;
  const startWord = () => {
    if (wordStart === -1) wordStart = index;
  };
  let redirectStart = -1;
  const endWord = () => {
    if (wordStart !== -1) {
      if (redirectStart === -1) words.push({ text: word, start: wordStart, end: index });
      else redirects.push({ start: redirectStart, end: index });
      redirectStart = -1;
    }
    word = "";
    wordStart = -1;
  };
  const includeSubstitution = () => {
    const end = mixed ? substitutionEnd(source, index) : -1;
    if (end === -1) return false;
    startWord();
    word += source.slice(index, end);
    substitutions.push(source.slice(index + (source[index] === "`" ? 1 : 2), end - 1));
    index = end;
    return true;
  };
  const endCommand = (operator: SimpleCommand["operator"]) => {
    endWord();
    commands.push({ words, redirects, substitutions, operator });
    words = [];
    redirects = [];
    substitutions = [];
  };

  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === " " || char === "\t") {
      endWord();
      index += 1;
    } else if (mixed && (char === "\n" || char === "\r")) {
      endCommand({ kind: ";", start: index, end: index + 1 });
      index += 1;
    } else if (char === "`") {
      if (!includeSubstitution()) return null;
    } else if (mixed && (char === "<" || char === ">")) {
      if (next === "(" || (source.startsWith("<<", index) && source[index + 2] !== "<"))
        return null;
      const descriptor = wordStart !== -1 && /^\d+$/.test(source.slice(wordStart, index));
      const start = descriptor ? wordStart : index;
      if (descriptor) {
        word = "";
        wordStart = -1;
      } else {
        endWord();
      }
      redirectStart = start;
      while ("<>&|".includes(source[index] ?? " ")) index += 1;
    } else if (char === "\n" || char === "\r" || "<()".includes(char)) {
      return null;
    } else if (char === ">") {
      if (wordStart === -1 || source.slice(wordStart, index) !== "2") return null;
      const end = stderrRedirectEnd(source, wordStart);
      if (end === -1) return null;
      redirects.push({ start: wordStart, end });
      word = "";
      wordStart = -1;
      index = end;
    } else if (char === "|") {
      if (next === "&" && !mixed) return null;
      const kind = next === "|" ? "||" : "|";
      const length = next === "&" ? 2 : kind.length;
      endCommand({ kind, start: index, end: index + length });
      index += length;
    } else if (mixed && char === "&" && next !== "&" && next !== ">") {
      endCommand({ kind: ";", start: index, end: index + 1 });
      index += 1;
    } else if (mixed && char === "&" && next === ">") {
      endWord();
      redirectStart = index;
      index += source[index + 2] === ">" ? 3 : 2;
    } else if (char === "&") {
      if (next !== "&") return null;
      endCommand({ kind: "&&", start: index, end: index + 2 });
      index += 2;
    } else if (char === ";") {
      endCommand({ kind: ";", start: index, end: index + 1 });
      index += 1;
    } else if (char === "#" && wordStart === -1) {
      const lineEnd = source.indexOf("\n", index);
      if (lineEnd === -1) break;
      index = lineEnd;
    } else if (char === "'") {
      const close = source.indexOf("'", index + 1);
      if (close === -1) return null;
      startWord();
      word += source.slice(index + 1, close);
      index = close + 1;
    } else if (char === '"') {
      startWord();
      index += 1;
      let closed = false;
      while (index < source.length) {
        const inner = source[index]!;
        if (inner === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (inner === "`" || (inner === "$" && source[index + 1] === "(")) {
          if (!includeSubstitution()) return null;
          continue;
        }
        if (inner === "\\" && index + 1 < source.length) {
          const escaped = source[index + 1]!;
          word += '"\\$`\n'.includes(escaped) ? escaped : `\\${escaped}`;
          index += 2;
          continue;
        }
        word += inner;
        index += 1;
      }
      if (!closed) return null;
    } else if (char === "\\") {
      if (next === undefined) return null;
      if (next !== "\n") {
        startWord();
        word += next;
      }
      index += 2;
    } else if (char === "$" && next === "(") {
      if (!includeSubstitution()) return null;
    } else if (mixed && char === "$" && next === "'") {
      // Its `\'` does not close it, unlike in plain single quotes.
      return null;
    } else {
      startWord();
      word += char;
      index += 1;
    }
  }
  endCommand(undefined);
  return commands;
}

function dropAssignments(words: ReadonlyArray<string>): string[] {
  let start = 0;
  while (start < words.length && ASSIGNMENT.test(words[start]!)) start += 1;
  return words.slice(start);
}

const basename = (program: string) => program.slice(program.lastIndexOf("/") + 1);
const texts = (command: SimpleCommand) => command.words.map((word) => word.text);

function commandEnd(command: SimpleCommand): number {
  return Math.max(command.words.at(-1)?.end ?? 0, command.redirects.at(-1)?.end ?? 0);
}

function commandStart(command: SimpleCommand): number {
  return Math.min(
    command.words[0]?.start ?? Number.POSITIVE_INFINITY,
    command.redirects[0]?.start ?? Number.POSITIVE_INFINITY,
  );
}

// `set -x` and `set -v` trace to stderr, which a `2>&1` on the program would mix into its output.
function isQuietSet(args: ReadonlyArray<string>): boolean {
  if (args.length === 0) return false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!SET_CLUSTER.test(arg)) return false;
    const options = arg.indexOf("o");
    if (options === -1) continue;
    // `set -o` without a name prints every option.
    if (options !== arg.length - 1 || !SET_OPTION_NAMES.has(args[index + 1] ?? "")) return false;
    index += 1;
  }
  return true;
}

/** A command that changes the shell's state and prints nothing to stdout. */
function isPrelude(command: SimpleCommand): boolean {
  if (command.redirects.length > 0) return false;
  const [name, ...args] = texts(command);
  switch (name) {
    case "cd":
      // `cd -` prints the directory it moves to.
      return args.length === 0 || (args.length === 1 && args[0] !== "-");
    case "export":
      return args.length > 0 && args.every((arg) => EXPORT_ARGUMENT.test(arg));
    case "unset":
      return args.length > 0 && args.every((arg) => NAME.test(arg));
    case "set":
      return isQuietSet(args);
    default:
      return false;
  }
}

/** `sort -o FILE` and `uniq IN OUT` write a file without a redirect. */
function filterWritesFile(program: string, args: ReadonlyArray<string>): boolean {
  if (program === "sort") return args.some((arg) => /^(?:-[^-]*o|--o)/.test(arg));
  return program === "uniq" && args.filter((arg) => !/^-./.test(arg)).length > 1;
}

function isFilterStage(command: SimpleCommand): boolean {
  const [path, ...args] = texts(command);
  if (command.redirects.length > 0 || path === undefined) return false;
  const program = basename(path);
  return FILTER_PROGRAMS.has(program) && !filterWritesFile(program, args);
}

function isNoOpFallback(command: SimpleCommand): boolean {
  const words = texts(command);
  return command.redirects.length === 0 && words.length === 1 && NO_OP_FALLBACKS.has(words[0]!);
}

interface ProgramLine {
  readonly words: ReadonlyArray<string>;
  readonly harmless: ReadonlyArray<string>;
  readonly filter: string | undefined;
}

/**
 * Accepts `[prelude (&& | ;)]* PROGRAM [2>&1 | 2>/dev/null]* [| filter]* [|| true]`, where only the
 * program's stdout can reach the agent; anything else returns null.
 */
function readProgramLine(
  source: string,
  commands: ReadonlyArray<SimpleCommand>,
): ProgramLine | null {
  const raw = (start: number, end: number) => source.slice(start, end).trim();
  const harmless: string[] = [];
  let index = 0;
  let command = commands[index]!;
  while (command.operator?.kind === "&&" || command.operator?.kind === ";") {
    if (!isPrelude(command)) return null;
    harmless.push(raw(commandStart(command), command.operator.end));
    command = commands[++index]!;
  }

  const words = dropAssignments(texts(command));
  if (words.length === 0) return null;
  for (const redirect of command.redirects) harmless.push(raw(redirect.start, redirect.end));

  let operator = command.operator;
  let filter: string | undefined;
  if (operator?.kind === "|") {
    const filterStart = operator.start;
    let filterEnd = filterStart;
    while (operator?.kind === "|") {
      const stage = commands[++index]!;
      if (!isFilterStage(stage)) return null;
      filterEnd = commandEnd(stage);
      operator = stage.operator;
    }
    filter = raw(filterStart, filterEnd);
  }
  if (operator?.kind === "||") {
    const fallback = commands[++index]!;
    if (fallback.operator !== undefined || !isNoOpFallback(fallback)) return null;
    harmless.push(raw(operator.start, commandEnd(fallback)));
    operator = undefined;
  }
  return operator === undefined ? { words, harmless, filter } : null;
}

/**
 * The script inside the one wrapper this reads through, null for a malformed shell wrapper, or
 * undefined when the words are not a wrapper. The sudo form is matched word for word, for display
 * only: any other option or order leaves `sudo` as the program.
 */
function wrappedScript(
  words: ReadonlyArray<string>,
): { readonly script: string; readonly runAs?: string } | null | undefined {
  const [first, second, third, user, fifth] = words;
  if (
    first === "sudo" &&
    second === "-n" &&
    third === "-u" &&
    user !== undefined &&
    SUDO_USER.test(user) &&
    (words.length === 7 || (words.length === 8 && fifth === "-H"))
  ) {
    const [shell, flag, script] = words.slice(-3) as [string, string, string];
    return SHELLS.has(basename(shell)) && SHELL_COMMAND_FLAGS.has(flag)
      ? { script, runAs: user }
      : undefined;
  }
  if (
    first !== undefined &&
    SHELLS.has(basename(first)) &&
    second !== undefined &&
    SHELL_COMMAND_FLAGS.has(second)
  ) {
    return third === undefined || words.length !== 3 ? null : { script: third };
  }
  return undefined;
}

function flagName(arg: string): string | undefined {
  if (!arg.startsWith("-") || arg === "-" || arg === "--") return undefined;
  const equals = arg.indexOf("=");
  return equals === -1 ? arg : arg.slice(0, equals);
}

/** A word the shell replaces whole, such as a loop's `$id`; it names nothing a person would know. */
export const isExpansion = (word: string) => /^[#!]?\$(?:\w+|\{[^}]*\}|\(.*\))$/s.test(word);

/** The value given to the first of `names`, as `-x value`, `--name value` or `--name=value`. */
export function optionValue(
  args: ReadonlyArray<string>,
  names: ReadonlyArray<string>,
): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return undefined;
    for (const name of names) {
      if (arg === name) return args[index + 1];
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

/** The non-flag arguments, skipping the value after any flag in `valueFlags`. */
export function positionalArgs(
  args: ReadonlyArray<string>,
  valueFlags: ReadonlySet<string>,
): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (flagName(arg) === undefined) positionals.push(arg);
    else if (valueFlags.has(arg)) index += 1;
  }
  return positionals;
}

function describeOutput(
  program: string,
  args: ReadonlyArray<string>,
): { asksForJson: boolean; shaped: boolean } {
  const programShapingFlags = PROGRAM_SHAPING_FLAGS.get(program);
  let asksForJson = false;
  let shaped = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const name = flagName(arg);
    if (name === undefined) continue;
    if (JSON_SWITCHES.has(arg)) {
      asksForJson = true;
      continue;
    }
    const bareName = name.replace(/^--?/, "");
    if (SHAPING_FLAGS.has(bareName) || programShapingFlags?.has(bareName)) shaped = true;
    if (!JSON_VALUE_FLAGS.has(name)) continue;
    const value = name === arg ? args[index + 1] : arg.slice(name.length + 1);
    if (value?.toLowerCase() === "json") asksForJson = true;
    else if (FORMAT_FLAGS.has(name)) shaped = true;
  }
  return { asksForJson, shaped };
}

function unwrap(
  command: string,
  mixed: boolean,
): {
  readonly source: string;
  readonly commands: SimpleCommand[];
  readonly runAs: string | undefined;
} | null {
  const source = command.trim();
  const commands = splitCommands(source, mixed);
  if (commands === null) return null;
  const [only] = commands;
  if (commands.length === 1 && only !== undefined && only.redirects.length === 0) {
    const wrapper = wrappedScript(dropAssignments(texts(only)));
    if (wrapper === null) return null;
    if (wrapper !== undefined) {
      if (only.substitutions.length > 0) return null;
      const script = wrapper.script.trim();
      const inner = splitCommands(script, mixed);
      return inner === null ? null : { source: script, commands: inner, runAs: wrapper.runAs };
    }
  }
  return { source, commands, runAs: undefined };
}

function toInvocation(
  words: ReadonlyArray<string>,
  compound: CommandCompound | undefined,
): CommandInvocation | null {
  const [program, ...args] = words;
  const name = basename(program ?? "");
  if (name === "") return null;
  const output = describeOutput(name, args);
  return {
    program: name,
    args,
    asksForJson: output.asksForJson,
    shaped: output.shaped || compound?.filter !== undefined,
    ...(compound === undefined ? {} : { compound }),
  };
}

/**
 * Reduces a command line to one program invocation, reading through one `sh -c` or literal sudo
 * wrapper and recording silent preludes, stderr redirects, `|| true` and text filters in `compound`.
 * Returns null for any other compound form, whose output is not one command's output.
 */
export function analyzeCommandLine(command: string): CommandInvocation | null {
  const unwrapped = unwrap(command, false);
  if (unwrapped === null) return null;
  const { source, commands, runAs } = unwrapped;
  const line = readProgramLine(source, commands);
  if (line === null) return null;
  return toInvocation(
    line.words,
    line.harmless.length > 0 || line.filter !== undefined || runAs !== undefined
      ? { harmless: line.harmless, filter: line.filter, runAs }
      : undefined,
  );
}

/** The words from the program on, past assignments, loop and condition words, and `timeout`. */
function programWords(command: SimpleCommand): string[] {
  const words = texts(command);
  let start = 0;
  while (start < words.length) {
    const word = words[start]!;
    if (word === "timeout") {
      start += 1;
      while (words[start]?.startsWith("-")) start += 1;
      start += 1;
    } else if (ASSIGNMENT.test(word) || LEAD_INS.has(word)) start += 1;
    else break;
  }
  return words.slice(start);
}

function sedOnlyPrints(args: ReadonlyArray<string>): boolean {
  const scripts: Array<string | undefined> = [];
  const operands: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (/^-[nErsuz]*e$/.test(arg)) scripts.push(args[(index += 1)]);
    else if (!arg.startsWith("-")) operands.push(arg);
    else if (!/^-[nErsuz]+$/.test(arg)) return false;
  }
  if (scripts.length === 0) scripts.push(operands[0]);
  return scripts.every((script) => script !== undefined && SED_PRINTS.test(script));
}

/** A command that only prints, so a row that leaves it out hides no change. */
function isReader(program: string, args: ReadonlyArray<string>): boolean {
  switch (program) {
    case "sed":
      return sedOnlyPrints(args);
    case "awk":
      // `>` and `|` in an awk program can write a file or start another program, and a program or
      // library read from a file could hold either.
      return !args.some((arg) => /^-[^Fv]|[>|@]|system/.test(arg));
    case "date":
      return !args.some((arg) => /^(?:-[uR]*s|--set|\d{8})/.test(arg));
    default:
      return (
        (FILTER_PROGRAMS.has(program) || READERS.has(program)) && !filterWritesFile(program, args)
      );
  }
}

/**
 * The invocations that `isKnown` accepts and how many statements do anything, or null when a
 * command writes a file or is neither known nor a reader.
 */
function readStatements(
  source: string,
  commands: ReadonlyArray<SimpleCommand>,
  isKnown: (invocation: CommandInvocation) => boolean,
): { readonly known: ReadonlyArray<CommandInvocation>; readonly statements: number } | null {
  const known: CommandInvocation[] = [];
  let statements = 0;
  let counted = false;
  for (const command of commands) {
    if (command.redirects.some(({ start, end }) => WRITES_FILE.test(source.slice(start, end)))) {
      return null;
    }
    for (const script of command.substitutions) {
      const inner = splitCommands(script, true);
      const read = inner === null ? null : readStatements(script, inner, isKnown);
      if (read === null) return null;
      known.push(...read.known);
      statements += read.statements;
    }
    const words = programWords(command);
    const invocation = toInvocation(words, undefined);
    if (invocation !== null && !isPrelude(command)) {
      const { program, args } = invocation;
      const isShellWord = SHELL_WORDS.has(program);
      if (isKnown(invocation)) known.push(invocation);
      // A path such as `./test` is a script, not the shell's or the system's own program.
      else if (words[0]!.includes("/") && !SYSTEM_BIN.test(words[0]!)) return null;
      else if (!isShellWord && !isReader(program, args)) return null;
      if (!isShellWord && !counted) statements += 1;
      // What follows `done |` filters the loop, whose commands are counted already.
      if (!isShellWord || BLOCK_ENDS.has(program)) counted = true;
    }
    if (command.operator?.kind !== "|") counted = false;
  }
  return { known, statements };
}

/**
 * The known invocations in a command line that `analyzeCommandLine` rejects, or none when the rest
 * of the line could change something. The output belongs to the whole line, so all count as shaped.
 */
export function mixedInvocations(
  command: string,
  isKnown: (invocation: CommandInvocation) => boolean,
): ReadonlyArray<CommandInvocation> {
  const unwrapped = unwrap(command, true);
  if (unwrapped === null) return [];
  const { source, commands, runAs } = unwrapped;
  const read = readStatements(source, commands, isKnown);
  if (read === null) return [];
  return read.known.map((invocation) => ({
    ...invocation,
    shaped: true,
    compound: { harmless: [], filter: undefined, runAs, others: read.statements - 1 },
  }));
}
