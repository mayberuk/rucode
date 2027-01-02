import { truncate } from "@t3tools/shared/String";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react";
import { useState, type MouseEvent } from "react";

import { textDirection } from "~/textDirection";

import type { InboxQuestion } from "../needsYou/useQuestionInbox";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";

export type AccountAskFacts = NonNullable<InboxQuestion["accountAsk"]>;

/** Without `chat` the title is for the asking chat itself. */
export function useAccountAskTitle() {
  const gt = useGT();
  return (accountName: string, chat?: string) =>
    chat === undefined
      ? gt`Let this chat use ${{ account: accountName }}?`
      : gt`Let “${{ chat }}” use ${{ account: accountName }}?`;
}

/** The server's English sentence stays for apps that do not know `accountAsk`. */
export function useQuestionText() {
  const title = useAccountAskTitle();
  return ({ accountAsk, question, threads }: InboxQuestion) =>
    accountAsk ? title(accountAsk.accountName, threads[0]?.title ?? "") : question;
}

/** One line of the agent's words, which tells two requests from the same chat apart. */
export function AccountAskLine({
  accountAsk,
}: {
  readonly accountAsk: InboxQuestion["accountAsk"] | undefined;
}) {
  if (!accountAsk) return null;
  return (
    <span
      dir={textDirection(accountAsk.words)}
      className="block truncate text-muted-foreground text-xs leading-5"
    >
      {truncate(accountAsk.words, 200)}
    </span>
  );
}

export function AccountAskDetails({ words, limitUsd }: AccountAskFacts) {
  const gt = useGT();
  const locale = useLocale();
  const [all, setAll] = useState(false);
  const short = truncate(words, 200);
  const most = truncate(words, 600);
  return (
    <span className="block min-w-0 text-foreground wrap-anywhere">
      <span className="block">
        {gt`The agent wrote:`} <q dir={textDirection(words)}>{all ? most : short}</q>
      </span>
      {short === most ? null : (
        <InlineButton tone="muted" touchTarget="padded" onClick={() => setAll(!all)}>
          {all ? gt`Show less` : gt`Show more`}
        </InlineButton>
      )}
      {most === words ? null : (
        <span className="block">{gt`Shortened. The rest is in the chat.`}</span>
      )}
      <span className="block">
        {limitUsd === null
          ? gt`No spending limit was given`
          : gt`Spending limit ${{ amount: formatUsd(limitUsd, locale) }}`}
      </span>
    </span>
  );
}

export function AccountAskAnswers({
  disabled,
  isStray,
  onAnswer,
}: {
  readonly disabled: boolean;
  /** A tap meant for what stood here a moment ago. */
  readonly isStray?: (event: MouseEvent) => boolean;
  readonly onAnswer: (allow: boolean, reason: string | null) => void;
}) {
  const gt = useGT();
  const [reason, setReason] = useState("");
  const refuse = () => onAnswer(false, reason.trim() || null);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
      <Input
        size="sm"
        className="min-w-40 flex-1"
        value={reason}
        maxLength={500}
        onChange={(event) => setReason(event.target.value)}
        // Not a form: the chat card sits inside the composer's, and Enter would send the draft.
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!disabled) refuse();
        }}
        placeholder={gt`Why not? (optional)`}
        aria-label={gt`Reason for saying no`}
      />
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={refuse}>
        {gt`No`}
      </Button>
      <Button
        type="button"
        size="sm"
        disabled={disabled}
        onClick={(event) => (isStray?.(event) ? undefined : onAnswer(true, null))}
      >
        {gt`Allow`}
      </Button>
    </div>
  );
}
