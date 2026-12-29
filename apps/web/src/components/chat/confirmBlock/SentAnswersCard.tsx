import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import type { ConfirmQuestion, SentAnswerLine } from "./confirmBlock.logic";

export function SentAnswersCard({
  questions,
  lines,
}: {
  questions: ReadonlyArray<ConfirmQuestion>;
  lines: ReadonlyArray<SentAnswerLine>;
}) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {lines.map((line) => {
        const question = questions.find(({ number }) => number === line.number)!;
        return (
          <div
            key={line.number}
            data-sent-answer
            className="grid min-w-0 grid-cols-[20px_minmax(0,1fr)] gap-x-2"
          >
            <span className="text-center text-xs/4.5 text-message-foreground/55 tabular-nums">
              {line.number}
            </span>
            <SharedTooltipTrigger
              render={
                <span
                  className="truncate text-xs/4.5 text-message-foreground/64"
                  tabIndex={0}
                  dir="auto"
                />
              }
              label={question.text}
            >
              {question.text}
            </SharedTooltipTrigger>
            {line.picks.length === 0 ? (
              <span className="col-start-2 mt-0.5 text-sm/5.25 text-message-foreground/60">
                {gt`No answer`}
              </span>
            ) : (
              line.picks.map(({ text, edited }, index) => (
                <div
                  // oxlint-disable-next-line react/no-array-index-key -- Pick text may repeat after edits, and the sent order is fixed.
                  key={index}
                  className="col-start-2 text-sm/5.25 font-medium wrap-anywhere first-of-type:mt-0.5"
                  dir="auto"
                >
                  {text}
                  {edited ? (
                    <span className="text-xs font-normal text-message-foreground/52">
                      {" "}
                      {gt({ context: "mark on an answer the user rewrote" })`edited`}
                    </span>
                  ) : null}
                </div>
              ))
            )}
            {line.note !== undefined ? (
              <div
                className="col-start-2 mt-0.5 text-xs/4.75 wrap-anywhere text-message-foreground/72"
                dir="auto"
              >
                {gt`Note: ${{ note: line.note }}`}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
