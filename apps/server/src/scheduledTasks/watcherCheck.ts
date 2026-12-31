import * as Schema from "effect/Schema";
import type { ProcessRunOutput } from "../processRunner.ts";

export const WATCHER_CHECK_TIMEOUT = "120 seconds";
export const WATCHER_CHECK_OUTPUT_BYTES = 64 * 1024;
export const WATCHER_FINDINGS_PREFIX =
  "Use these hourly check findings in place of the full check command in the task below.";

const lineText = (maxLength: number) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxLength),
    Schema.makeFilter(
      (value: string) => value.trim() === value && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value),
      { expected: "single-line text" },
    ),
  );

const checkItem = Schema.Struct({
  key: lineText(512),
  kind: lineText(64),
  chat: Schema.NullOr(lineText(256)),
  sentence: lineText(1024),
});
export type WatcherCheckItem = typeof checkItem.Type;
const decodeItem = Schema.decodeUnknownSync(Schema.fromJsonString(checkItem));
export const encodeWatcherCheckItems = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(checkItem)),
);
export const encodeWatcherWakeKeys = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

export function readWatcherCheckOutput(
  output: ProcessRunOutput,
): ReadonlyArray<WatcherCheckItem> | string {
  if (output.timedOut) return "The script timed out.";
  if (output.code !== 0) return "The script did not finish successfully.";
  if (output.stdoutTruncated || output.stderrTruncated) return "Script output was cut short.";
  if (output.stdoutInvalidUtf8 || output.stderrInvalidUtf8) {
    return "The script returned unreadable output.";
  }
  if (output.stdout === "") return [];
  if (!output.stdout.endsWith("\n")) return "The last finding was incomplete.";

  const items = new Map<string, WatcherCheckItem>();
  try {
    for (const line of output.stdout.slice(0, -1).split("\n")) {
      const item = decodeItem(line);
      const previous = items.get(item.key);
      if (
        previous !== undefined &&
        (previous.kind !== item.kind ||
          previous.chat !== item.chat ||
          previous.sentence !== item.sentence)
      ) {
        return "Two different findings used the same key.";
      }
      items.set(item.key, item);
    }
  } catch {
    return "The script returned an invalid finding.";
  }
  return [...items.values()];
}
