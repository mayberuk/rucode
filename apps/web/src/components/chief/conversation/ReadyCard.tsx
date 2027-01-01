import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";

import { cn } from "~/lib/utils";

import { ReadyPicture } from "../ReadyPicture";
import { ReadySteps } from "../ReadySteps";
import { TriedMark } from "../TriedMark";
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
  const verdict = useReadyVerdict(onAnswer);
  const title = item.name ?? item.what ?? item.threadTitle;

  return (
    <div
      className={cn(
        "mb-5 grid gap-x-4 px-1 pt-1 sm:grid-rows-[1fr_auto]",
        item.picture ? "grid-cols-[auto_minmax(0,1fr)]" : "grid-cols-1",
      )}
    >
      {item.picture ? (
        <ReadyPicture
          src={item.picture}
          title={title}
          className="h-24 w-18 sm:row-span-2 sm:h-32 sm:w-24"
        />
      ) : null}
      <div className="flex min-w-0 flex-col gap-1 self-center wrap-anywhere sm:self-end">
        <p className="font-medium text-foreground text-sm">{title}</p>
        <ReadySteps item={item} className="text-foreground/90" />
        <TriedMark mark={item.triedMark} />
      </div>
      <div
        className={cn(
          "flex min-w-0 flex-col pt-2.5 sm:pb-1",
          item.picture && "max-sm:col-span-2 sm:col-start-2",
        )}
      >
        <ReadyActions item={item} {...verdict} onOpen={onOpen} />
      </div>
    </div>
  );
}
