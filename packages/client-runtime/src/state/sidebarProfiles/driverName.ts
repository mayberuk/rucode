const MAX_NAME_LENGTH = 40;
const LEADING_PREFIX =
  /^(?:\([^()]+\)\s+|(?:\[[\p{L}\d_-]+\]|[A-Z][A-Z0-9]*(?:-\d+[A-Z]?)?|[Dd]river|[Cc]oordinator)\s*(?::|[–—]|\s+-)\s*|(?:[Ww]ave|[Rr]ound)\s+#?\d+[a-z]?\b\s*[:.–—-]?\s*)/u;
const RUN_METADATA =
  /(?:[([]\s*)?\b(?:(?:wave|round)\s+#?\d+[a-z]?|\d{4}[-/]\d{1,2}[-/]\d{1,2})\b(?:\s*[)\]])?/giu;

export function driverName({ title, label }: { title: string; label?: string | null }): string {
  if (label != null) return label;
  let name = title.trim();
  while (LEADING_PREFIX.test(name)) {
    name = name.replace(LEADING_PREFIX, "");
  }
  name = name
    .replace(RUN_METADATA, " ")
    .replace(/^[\s:·–—-]+|[\s:·–—-]+$/gu, "")
    .replace(/\s+/gu, " ");
  if (name === "") name = title.trim();
  const characters = Array.from(name);
  if (characters.length <= MAX_NAME_LENGTH) return name;
  const prefix = characters.slice(0, MAX_NAME_LENGTH + 1).join("");
  const boundary = prefix.lastIndexOf(" ");
  const cut =
    boundary > 0 ? prefix.slice(0, boundary) : characters.slice(0, MAX_NAME_LENGTH).join("");
  return `${cut}…`;
}
