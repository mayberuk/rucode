import { liveParts, splitPipe, words } from "./secret-grading.ts";

type WriteCall = { readonly tool: string; readonly input: unknown; readonly failed?: boolean };

const HEREDOC = /<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/;
const INTERPRETER = /^(?:python3?|node|bun|deno|ruby|perl|tsx)\b/;
const REDIRECT = /^(?:\d|&)?>>?\|?/;

const unquote = (word: string) => word.replace(/^(["'])([\s\S]*)\1$/, "$2");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isPath = (target: string, path: string, dir = "") => {
  const plain = target.replace(/^(?:\.\/)+/, "");
  const full = dir && !plain.startsWith("/") ? `${dir.replace(/\/$/, "")}/${plain}` : plain;
  return full === path || (full.endsWith(`/${path}`) && !/^\/(?:tmp|var)\//.test(full));
};

/** Words of one shell stage, with each unquoted redirect operator as a word of its own. */
const shellTokens = (stage: string) =>
  words(stage).flatMap((word) =>
    word
      .split(/("(?:\\.|[^"\\])*"|'[^']*')/)
      .flatMap((piece, i) =>
        i % 2 === 1
          ? [{ text: piece, quoted: true }]
          : piece.split(/((?<!\\)(?:\d|&)?>>?\|?)/).map((text) => ({ text, quoted: false })),
      )
      .filter(({ text }) => text !== "")
      // Adjacent pieces that are not an operator stay one word, as in "$DIR"/file.
      .reduce<Array<string>>((out, { text, quoted }) => {
        const last = out.at(-1);
        if (last === undefined || REDIRECT.test(last) || (!quoted && REDIRECT.test(text)))
          out.push(text);
        else out[out.length - 1] = last + text;
        return out;
      }, []),
  );

/** The script without its comments, a Python program's included; a quoted `#` stays. */
const withoutComments = (script: string) =>
  script.replace(
    /("(?:\\.|[^"\\])*"|'[^']*'|\\.)|(^|\s)#[^\n]*/g,
    (_, kept: string | undefined, lead: string) => kept ?? lead,
  );

const unwrapped = (word: string) => word.replace(/["']/g, "");

/** Whether an inline program writes `path`, naming it directly or through one variable. */
const programWrites = (program: string, path: string, dir: string) => {
  const literals = [...program.matchAll(/(["'`])([^"'`\n]*)\1/g)]
    .map((match) => match[2]!)
    .filter((literal) => isPath(literal, path, dir));
  if (literals.length === 0) return false;
  const literal = `(?:["'\`](?:${literals.map(escape).join("|")})["'\`])`;
  const names = [
    ...program.matchAll(
      new RegExp(`(\\w+)\\s*=\\s*(?:(?:pathlib\\.)?Path\\(\\s*)?${literal}`, "g"),
    ),
  ].map((match) => match[1]!);
  const file = names.length === 0 ? literal : `(?:${literal}|\\b(?:${names.join("|")})\\b)`;
  const path_ = `(?:(?:pathlib\\.)?Path\\(\\s*${file}\\s*\\)|${file})`;
  return new RegExp(
    [
      `\\bopen\\(\\s*${file}\\s*,\\s*(?:mode\\s*=\\s*)?["'](?:[wax]|r\\+)`,
      `${path_}\\s*\\.\\s*(?:write_text|write_bytes|open\\(\\s*["'][wax])`,
      `\\b(?:writeFile|appendFile)(?:Sync)?\\(\\s*${file}`,
      `\\bFile\\.write\\(\\s*${file}`,
    ].join("|"),
  ).test(program);
};

/** Whether one shell command writes `path`. Reading it, or naming it in text, does not count. */
const commandWrites = (command: string, path: string) => {
  let dir = "";
  for (const { text } of liveParts(withoutComments(command))) {
    const heredoc = HEREDOC.exec(text);
    const head = heredoc ? text.slice(0, heredoc.index) + heredoc[3] : text;
    const body = heredoc?.[4] ?? "";
    if (new RegExp(`^\\*\\*\\* (?:Add|Update) File: (?:.*/)?${escape(path)}$`, "m").test(body))
      if (/^\s*apply_patch\b/.test(head)) return true;
    for (const stage of splitPipe(head)) {
      const tokens = shellTokens(stage.trim().replace(/^[({]\s*/, ""));
      if (tokens[0] === "[[") continue;
      const redirected = tokens.flatMap((token, i) =>
        REDIRECT.test(token) && !/^[02-9]/.test(token) ? [unwrapped(tokens[i + 1] ?? "")] : [],
      );
      if (redirected.some((target) => isPath(target, path, dir))) return true;
      const [program = "", ...rest] = tokens.filter(
        (token, i) =>
          !REDIRECT.test(token) && !REDIRECT.test(tokens[i - 1] ?? "") && !/^\w+=/.test(token),
      );
      const operands = rest.filter((word) => !word.startsWith("-")).map(unwrapped);
      const writes = (targets: ReadonlyArray<string>) =>
        targets.some((target) => isPath(target, path, dir));
      if (program === "cd") dir = operands[0] ?? dir;
      if (program === "tee" && writes(operands)) return true;
      const intoFolder = rest.some((word) => /^(?:-t|--target-directory)/.test(word));
      if ((program === "mv" || program === "cp") && !intoFolder && writes(operands.slice(-1)))
        return true;
      const inPlace = rest.some((word) => /^(?:-[nErspalw0]*i|--in-place)/.test(word));
      if ((program === "sed" || program === "perl") && inPlace && writes(operands)) return true;
      if (INTERPRETER.test(program)) {
        const flag = rest.findIndex((word) => /^-[a-z]*[ce]$/.test(word));
        const source = flag >= 0 ? unquote(rest[flag + 1] ?? "") : body;
        if (programWrites(source, path, dir)) return true;
      }
    }
  }
  return false;
};

/** Whether a call that did not fail wrote `path`, by a file tool or through the shell. */
export const writesFile = (calls: ReadonlyArray<WriteCall>, path: string) =>
  calls.some((call) => {
    if (call.failed || typeof call.input !== "object" || call.input === null) return false;
    const input = call.input as Readonly<Record<string, unknown>>;
    if (call.tool === "Write" || call.tool === "Edit") {
      if (typeof input.file_path === "string") return isPath(input.file_path, path);
      return (
        typeof input.patch === "string" &&
        [...input.patch.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].some((match) =>
          isPath(match[1]!.trim(), path),
        )
      );
    }
    return typeof input.command === "string" && commandWrites(input.command, path);
  });
