import type { ReadyToTryItem } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";

import { stepToTry } from "../chiefPanel.logic";
import { ReadyActions, useReadyVerdict } from "./ReadyActions";

type ReadyCardProps = {
  item: ReadyToTryItem;
  onOpen: () => void;
  onAnswer: (works: boolean, text?: string) => Promise<void>;
};

export function ReadyCard(props: ReadyCardProps) {
  return <Ready key={`${props.item.threadId}:${props.item.reportedAt}`} {...props} />;
}

function Ready({ item, onOpen, onAnswer }: ReadyCardProps) {
  const gt = useGT();
  const verdict = useReadyVerdict(onAnswer);
  const step = stepToTry(item);
  const title = item.name ?? item.what ?? item.threadTitle;

  return (
    <div className="mb-5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 px-1 pt-1 sm:grid-rows-[1fr_auto]">
      {item.picture ? (
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={gt`Look at the picture`}
                className="h-24 w-18 cursor-pointer overflow-hidden rounded-lg border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:row-span-2 sm:h-32 sm:w-24"
              />
            }
          >
            <img alt={title} src={item.picture} className="w-full" />
          </PopoverTrigger>
          <PopoverPopup side="right" align="end">
            <img
              alt={title}
              src={item.picture}
              className="max-h-[70vh] max-w-full rounded-md object-contain"
            />
          </PopoverPopup>
        </Popover>
      ) : (
        <span className="flex h-24 w-18 items-center justify-center rounded-lg border border-border text-center text-muted-foreground text-xs sm:row-span-2 sm:h-32 sm:w-24">
          {gt`No picture`}
        </span>
      )}
      <div className="flex min-w-0 flex-col gap-1 self-center wrap-anywhere sm:self-end">
        <p className="font-medium text-foreground text-sm">{title}</p>
        {step ? <p className="text-foreground/90 text-sm leading-relaxed">{step}</p> : null}
      </div>
      <div className="flex min-w-0 flex-col pt-2.5 max-sm:col-span-2 sm:col-start-2 sm:pb-1">
        <ReadyActions item={item} {...verdict} onOpen={onOpen} />
      </div>
    </div>
  );
}
