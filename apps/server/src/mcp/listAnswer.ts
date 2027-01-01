import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

export const LIST_ANSWER_MAX_CHARACTERS = 12_000;
export const LONG_LIST_ROW_CHARACTERS = 3_000;

export const ListAnswerFields = {
  leftOut: Schema.optionalKey(NonNegativeInt.annotate({ description: "Rows left out, if known." })),
  more: Schema.optionalKey(Schema.Boolean.annotate({ description: "Whether more rows follow." })),
};

/** Render rows as an array. Each row must fit on its own after shortening. */
export function fitList<Row, Answer>({
  rows,
  render,
  shorten,
  maxRows = rows.length,
  moreBeyond = false,
}: {
  rows: ReadonlyArray<Row>;
  render: (rows: ReadonlyArray<Row>, leftOut: number | undefined, more: boolean) => Answer;
  shorten?: (row: Row) => Row;
  maxRows?: number | undefined;
  moreBeyond?: boolean | undefined;
}): Answer {
  const kept: Row[] = [];
  let rowsLength = 0;
  for (const row of rows) {
    if (kept.length >= Math.max(1, maxRows)) break;
    let candidate = row;
    let length = JSON.stringify(candidate).length;
    if (length > LONG_LIST_ROW_CHARACTERS && shorten !== undefined) {
      candidate = shorten(row);
      length = JSON.stringify(candidate).length;
    }
    const left = rows.length - kept.length - 1;
    const envelope = render([], moreBeyond ? undefined : left, moreBeyond || left > 0);
    const nextLength = rowsLength + length + (kept.length === 0 ? 0 : 1);
    if (
      kept.length > 0 &&
      JSON.stringify(envelope).length + nextLength > LIST_ANSWER_MAX_CHARACTERS
    )
      break;
    kept.push(candidate);
    rowsLength = nextLength;
  }
  const left = rows.length - kept.length;
  return render(kept, moreBeyond ? undefined : left, moreBeyond || left > 0);
}

export function afterRow<Row, Id>(
  rows: ReadonlyArray<Row>,
  idOf: (row: Row) => Id,
  after: Id,
): ReadonlyArray<Row> | undefined {
  const index = rows.findIndex((row) => idOf(row) === after);
  return index === -1 ? undefined : rows.slice(index + 1);
}
