// Use the recorded median for new files.
export const UNRECORDED_FILE_SECONDS = 0.6;

/** Longest file first into the lightest part; equal files go in path order, equal parts first. */
export function splitByWeight(
  files: ReadonlyArray<{ readonly key: string; readonly seconds: number }>,
  count: number,
) {
  const parts = Array.from({ length: count }, () => ({ load: 0, keys: [] as Array<string> }));
  const ordered = files.toSorted(
    (a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  for (const file of ordered) {
    const lightest = parts.reduce((best, part) => (part.load < best.load ? part : best));
    lightest.load += file.seconds;
    lightest.keys.push(file.key);
  }
  return parts;
}
