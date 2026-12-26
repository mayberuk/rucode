import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const BOUNDARY = "compact_boundary";
const SUMMARY_FLAG = "isCompactSummary";
const TOLERANCE_MS = 10_000;
// Claude writes the summary 6 to 11 lines after its boundary; the rest is headroom.
const SUMMARY_WINDOW_LINES = 40;
const MAX_SUMMARY_CHARS = 60_000;

const TranscriptLine = Schema.Struct({
  subtype: Schema.optionalKey(Schema.String),
  timestamp: Schema.optionalKey(Schema.String),
  isCompactSummary: Schema.optionalKey(Schema.Boolean),
  message: Schema.optionalKey(
    Schema.Struct({
      content: Schema.Union([
        Schema.String,
        Schema.Array(
          Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
        ),
      ]),
    }),
  ),
});
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptLine));

const textOf = (message: (typeof TranscriptLine.Type)["message"]) => {
  const content = message?.content ?? "";
  return typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
};

/**
 * The summary kept by the compaction that finished nearest `completedAt` in a Claude transcript,
 * or null when the transcript cannot show which text that was.
 */
export const readKeptSummary = Effect.fn("compactionKept.readKeptSummary")(
  function* (transcriptPath: string, completedAt: DateTime.Utc) {
    const fs = yield* FileSystem.FileSystem;
    const target = DateTime.toEpochMillis(completedAt);
    let lineNumber = 0;
    let nearest = Number.POSITIVE_INFINITY;
    // The chosen boundary's line, for as long as its summary can still follow.
    let openBoundary: number | null = null;
    // A field, not a `let`: TypeScript narrows a local assigned only inside `scan` to null.
    const result: { kept: string | null } = { kept: null };

    const scan = (raw: string) => {
      lineNumber += 1;
      if (!raw.includes(BOUNDARY) && !raw.includes(SUMMARY_FLAG)) return;
      const line = Option.getOrUndefined(decodeLine(raw));
      if (line === undefined) return;
      if (line.subtype === BOUNDARY) {
        openBoundary = null;
        const distance = Math.abs(Date.parse(line.timestamp ?? "") - target);
        if (distance <= TOLERANCE_MS && distance < nearest) {
          nearest = distance;
          openBoundary = lineNumber;
          result.kept = null;
        }
      } else if (line.isCompactSummary === true && openBoundary !== null) {
        const text = textOf(line.message);
        if (lineNumber - openBoundary <= SUMMARY_WINDOW_LINES && text.trim() !== "") {
          result.kept = text.slice(0, MAX_SUMMARY_CHARS);
        }
        openBoundary = null;
      }
    };

    yield* fs.stream(transcriptPath).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach((raw) => Effect.sync(() => scan(raw))),
    );
    return result.kept;
  },
  Effect.orElseSucceed(() => null),
);
