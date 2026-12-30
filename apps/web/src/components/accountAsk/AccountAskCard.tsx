import { formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";

import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** What the agent asked for. `words` is the agent's own text; the rest is filled by the server. */
export interface AccountAskFacts {
  readonly accountName: string;
  readonly words: string;
  readonly limitUsd: number | null;
}

export function useAccountAskTitle() {
  const gt = useGT();
  return (accountName: string) => gt`Let this chat use ${{ account: accountName }}?`;
}

export function AccountAskDetails({ words, limitUsd }: AccountAskFacts) {
  const gt = useGT();
  const locale = useLocale();
  return (
    <span className="block min-w-0 wrap-anywhere">
      <span className="block text-foreground">
        {gt`The agent wrote:`} <q dir={textDirection(words)}>{words}</q>
      </span>
      <span className="block text-muted-foreground">
        {limitUsd === null
          ? gt`No spending limit was given`
          : gt`Spending limit ${{ amount: formatUsd(limitUsd, locale) }}`}
      </span>
    </span>
  );
}

export function AccountAskAnswers({
  disabled,
  onAnswer,
}: {
  readonly disabled: boolean;
  readonly onAnswer: (allow: boolean, reason: string | null) => void;
}) {
  const gt = useGT();
  const [reason, setReason] = useState("");
  const refuse = () => onAnswer(false, reason.trim() || null);
  return (
    <form
      className="flex min-w-0 flex-wrap items-center justify-end gap-1"
      onSubmit={(event) => {
        // Enter in the reason field answers No, the only answer the field belongs to.
        event.preventDefault();
        if (!disabled) refuse();
      }}
    >
      <Input
        size="sm"
        className="min-w-40 flex-1"
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        placeholder={gt`Why not? (optional)`}
        aria-label={gt`Reason for saying no`}
      />
      <Button type="button" size="sm" variant="ghost-muted" disabled={disabled} onClick={refuse}>
        {gt`No`}
      </Button>
      <Button type="button" size="sm" disabled={disabled} onClick={() => onAnswer(true, null)}>
        {gt`Allow`}
      </Button>
    </form>
  );
}
