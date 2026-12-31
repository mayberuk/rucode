import type { CoordinatorScope } from "@t3tools/contracts/coordinator";

interface CoordinatorSubject {
  readonly repository: string | null;
  readonly branch: string | null;
  readonly title: string | null;
}

function matchesGlob(glob: string, value: string, minimumWildcardLength = 0): boolean {
  const [prefix = "", ...parts] = glob.replace(/\*+/g, "*").split("*");
  const suffix = parts.pop();
  if (suffix === undefined) return value === prefix;
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;

  let offset = prefix.length;
  for (const part of parts) {
    const index = value.indexOf(part, offset + minimumWildcardLength);
    if (index === -1) return false;
    offset = index + part.length;
  }
  return offset + minimumWildcardLength <= value.length - suffix.length;
}

export function matchCoordinatorScope(
  scope: CoordinatorScope,
  subject: CoordinatorSubject,
): "pattern" | "unmatched" | null {
  const repository = /^([a-z\d.:-]+)\/([^/\s]+(?:\/[^/\s]+)+)$/i.exec(
    subject.repository?.toLowerCase() ?? "",
  );
  const ticketKeys =
    `${subject.branch ?? ""} ${subject.title ?? ""}`.toLowerCase().match(/\b[a-z\d]+-\d+\b/g) ?? [];

  for (const glob of scope.patterns) {
    const pattern = glob.toLowerCase();
    const separator = pattern.indexOf("/");
    if (separator === -1) {
      if (ticketKeys.some((key) => matchesGlob(pattern, key))) return "pattern";
    } else if (
      repository !== null &&
      matchesGlob(pattern.slice(0, separator), repository[1]!, 1) &&
      matchesGlob(pattern.slice(separator + 1), repository[2]!)
    ) {
      return "pattern";
    }
  }

  return scope.unmatched ? "unmatched" : null;
}

export function pickCoordinatorForSubject(
  candidates: ReadonlyArray<{ readonly key: string; readonly scope: CoordinatorScope }>,
  subject: CoordinatorSubject,
): string | null {
  let fallback: string | null = null;
  for (const { key, scope } of candidates) {
    const match = matchCoordinatorScope(scope, subject);
    if (match === "pattern") return key;
    if (match === "unmatched") fallback ??= key;
  }
  return fallback;
}
