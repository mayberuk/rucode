type AnswerOption = { key: string; label: string; means: ReadonlyArray<string> };

type AnswerMatch = { kind: "option"; key: string } | { kind: "you-decide" };

const HAND_BACK = [
  "you decide",
  "you choose",
  "you pick",
  "up to you",
  "your call",
  "whatever you think",
];

function plainly(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[.!]+$/, "")
    .replace(/\s+/g, " ");
}

export function matchAnswer(
  options: ReadonlyArray<AnswerOption>,
  typed: string,
): AnswerMatch | null {
  const line = plainly(typed);
  if (!line) return null;
  if (HAND_BACK.includes(line)) return { kind: "you-decide" };

  const match =
    options.find(
      (option) =>
        line === plainly(option.label) || option.means.some((meaning) => line === plainly(meaning)),
    ) ?? options.find((_, index) => line === String(index + 1));
  return match ? { kind: "option", key: match.key } : null;
}
