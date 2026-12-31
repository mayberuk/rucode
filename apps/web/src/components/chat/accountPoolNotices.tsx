import { threadAccountNotice, waitCauseText } from "@t3tools/client-runtime/state/accountNotices";
import {
  accountStateText,
  candidateState,
  poolStateText,
  threadWaitText,
  type AccountPoolStep,
  type AccountPoolWords,
} from "@t3tools/client-runtime/state/accountPoolText";
import type { AccountRunWait } from "@t3tools/contracts/accountSwitching";
import type { AccountKey } from "@t3tools/contracts/accounts";
import * as DateTime from "effect/DateTime";
import { mSource, useMessages, useGT } from "gt-react";
import { Clock3Icon, ArrowRightLeftIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import type { DraftAccount } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useAccountPoolWords } from "../../hooks/useAccountPoolWords";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";
import { AccountStateText } from "../AccountStateText";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ComposerAccountMenu, type ComposerAccount } from "./ComposerAccountMenu";

const spendLabel = copy.banners.useLast;
type Banner = Extract<ReturnType<typeof threadAccountNotice>, { _tag: "ready" }>["banner"];
type WaitBanner = Extract<Banner, { _tag: "waits" }>;
type MoveBanner = Extract<Banner, { _tag: "nextTurnMoves" }>;
export interface AccountWaitNames {
  accountName: (key: AccountKey) => string;
  pool: string;
  machine: string;
  pinned: boolean;
  cause: (wait: AccountRunWait, words: AccountPoolWords) => string | null;
}
type Options = Omit<AccountWaitNames, "pinned" | "cause"> & {
  now: DateTime.Utc;
  disabled: boolean;
  chooseAccount: ReactNode;
  chooseModel?: ReactNode;
  onChange: (update: DraftAccount) => void;
  onCompact: ((message: "/compact") => void) | null;
  onManage: (key: AccountKey | null) => void;
  onSettings: () => void;
  onRetry: () => void;
};

const sentences = (...parts: ReadonlyArray<string | null>) =>
  parts.filter((part) => part !== null).join(" ");

function waitingText(banner: WaitBanner, options: Options, words: AccountPoolWords) {
  const { wait, pinned, rows } = banner;
  const { accountName, pool, machine, now } = options;
  const row = rows?.[0];
  const text = threadWaitText(
    wait,
    {
      account: wait.accountKey && accountName(wait.accountKey),
      pool,
      machine,
      now,
      pinned,
      state: !row
        ? null
        : wait.reason === "pinnedLimit"
          ? accountStateText(
              candidateState(row),
              { account: accountName(row.accountKey), machine },
              words,
            ).long
          : poolStateText(rows, { pool, machine, accountName }, words).long,
    },
    words,
  );
  return { title: text.cause, description: text.sends, next: text.next };
}

function movingText(
  { from, to, state, cause, shorten }: MoveBanner,
  { accountName, machine }: Options,
  words: AccountPoolWords,
  canShorten: boolean,
) {
  const { resolve: m = mSource } = words;
  const next = m(copy.banners.nextTurnOn(accountName(to)));
  const why = state && accountStateText(state, { account: accountName(from), machine }, words).long;
  const note =
    shorten && canShorten
      ? m(copy.banners.shortenWhy(accountName(to)))
      : cause === "cacheExpired" || cause === "leftBackup"
        ? m(copy.menu.orderWithBackup)
        : null;
  return { title: why ?? next, description: sentences(why && next, note) || null, next: [] };
}

export function accountPoolBannerItem(
  banner: Banner,
  options: Options,
  words: AccountPoolWords,
): ComposerBannerStackItem | null {
  if (!banner) return null;
  const { resolve: m = mSource } = words;
  const { accountName: name, disabled, onManage, onChange, onCompact } = options;
  const last = banner.useLast;
  const moving = banner._tag === "nextTurnMoves";
  const text = moving
    ? movingText(banner, options, words, onCompact !== null && !disabled)
    : waitingText(banner, options, words);
  return {
    id: "account-pool",
    wrap: true,
    variant: moving ? "info" : "warning",
    icon: moving ? <ArrowRightLeftIcon /> : <Clock3Icon />,
    title: text.title,
    description: text.description,
    actions: disabled ? null : (
      <div className="contents max-sm:flex max-sm:w-full max-sm:flex-col max-sm:gap-1.5 max-sm:ps-8">
        {moving ? (
          <>
            {!last ? options.chooseAccount : null}
            {banner.shorten && onCompact ? (
              <Button
                size="xs-multiline"
                variant="ghost"
                onClick={() => onCompact(banner.shorten!.message)}
              >
                {m(copy.banners.shortenFirst)}
              </Button>
            ) : null}
          </>
        ) : (
          text.next.map((action: AccountPoolStep) => {
            switch (action) {
              case "chooseAccount":
                return <Fragment key={action}>{options.chooseAccount}</Fragment>;
              case "chooseModel":
                return <Fragment key={action}>{options.chooseModel}</Fragment>;
              case "signIn":
                return (
                  <Button
                    key={action}
                    size="xs"
                    variant="outline"
                    onClick={() => onManage(banner.wait.accountKey)}
                  >
                    {m(copy.accountDetails.signIn)}
                  </Button>
                );
              case "addAccount":
                return (
                  <Button key={action} size="xs" variant="outline" onClick={() => onManage(null)}>
                    {m(copy.poolDetails.addAccount)}
                  </Button>
                );
              case "openAccounts":
                return (
                  <Button
                    key={action}
                    size="xs"
                    variant="outline"
                    onClick={() => options.onSettings()}
                  >
                    {m(copy.menu.openAccounts)}
                  </Button>
                );
              case "retry":
                return (
                  <Button
                    key={action}
                    size="xs"
                    variant="outline"
                    onClick={() => options.onRetry()}
                  >
                    {m(copy.page.retry)}
                  </Button>
                );
              case "unpin":
                return (
                  <Button
                    key={action}
                    size="xs"
                    variant="outline"
                    onClick={() => onChange({ choice: { _tag: "automatic" } })}
                  >
                    {banner.unpinTo
                      ? m(copy.menu.unpinAndUse(name(banner.unpinTo)))
                      : m(copy.menu.unpin)}
                  </Button>
                );
            }
          })
        )}
        {last ? (
          <Button
            size="xs-multiline"
            variant="outline"
            onClick={() =>
              onChange({
                choice: { _tag: "picked", accountKey: last.accountKey, spendKept: true },
              })
            }
          >
            <span dir="auto" className="min-w-0 wrap-break-word">
              {m(spendLabel(name(last.accountKey), Math.round(last.percent)))}
            </span>
          </Button>
        ) : null}
      </div>
    ),
  };
}

export function accountWaitNames(
  { input, menu, machine }: Pick<ComposerAccount, "input" | "menu" | "machine">,
  m: MessageResolver,
): AccountWaitNames {
  const current = menu._tag === "ready" ? menu.details.pool : null;
  const pool = current
    ? accountPoolLabel(input.book, current.poolId, input.provider)
    : m(copy.menu.pool);
  return {
    accountName: (key) =>
      input.book.accounts.find((row) => row.key === key)?.settings.name ?? m(copy.page.account),
    pool,
    machine,
    pinned: input.thread.accountChoice?._tag === "pinned",
    cause: (wait, words) => waitCauseText(input, wait, { pool, machine }, words),
  };
}

export function useAccountPoolNotice(
  account: ComposerAccount | null,
  conversation: { usedTokens: number } | null,
  shortenedSinceLastTurn: boolean,
  onCompact: Options["onCompact"],
) {
  const m = useMessages();
  const gt = useGT();
  const words = useAccountPoolWords(
    account ? DateTime.toEpochMillis(account.input.now) : undefined,
  );
  if (!account) return null;
  const { input, menu, error } = account;
  if (error)
    return {
      id: "account-pool",
      variant: "error",
      wrap: true,
      icon: <ArrowRightLeftIcon />,
      title: error,
      actions: (
        <Button variant="outline" size="xs" onClick={() => account.onRetry()}>
          {m(copy.page.retry)}
        </Button>
      ),
    } satisfies ComposerBannerStackItem;
  if (account.offline)
    return {
      id: "account-pool",
      variant: "warning",
      wrap: true,
      icon: <Clock3Icon />,
      title: m(copy.menu.offline),
    } satisfies ComposerBannerStackItem;
  if (menu._tag !== "ready") return null;
  const notice = threadAccountNotice({ ...input, conversation, shortenedSinceLastTurn });
  if (notice._tag !== "ready") return null;
  return accountPoolBannerItem(
    notice.banner,
    {
      ...account,
      ...accountWaitNames(account, m),
      now: input.now,
      onManage: (key) =>
        account.onManage(
          key ??
            (notice.banner?._tag === "waits" &&
            (notice.banner.wait.reason === "signedOut" ||
              notice.banner.wait.reason === "otherLogin")
              ? (menu.sections
                  .filter((section) => section._tag !== "outside")
                  .flatMap((section) => section.rows)
                  .find((row) => row.fix === "signIn")?.accountKey ?? null)
              : null),
        ),
      onCompact,
      chooseAccount: <ComposerAccountMenu account={account} banner />,
      chooseModel: (
        <Button
          size="xs"
          variant="outline"
          onClick={() => account.onChooseModel()}
        >{gt`Choose model`}</Button>
      ),
    },
    words,
  );
}

/** The banner above says why in full; this line only names the state. */
export function AccountWaitingLine({
  wait,
  names,
}: {
  wait: AccountRunWait;
  names: AccountWaitNames;
}) {
  const words = useAccountPoolWords();
  const until = wait.until ? DateTime.toEpochMillis(wait.until) : null;
  const passed = useDeadlinePassed(until);
  const text = threadWaitText(
    passed ? { ...wait, until: null } : wait,
    {
      ...names,
      account: wait.accountKey && names.accountName(wait.accountKey),
      now: DateTime.makeUnsafe(0),
      state: names.cause(wait, words),
    },
    words,
  );
  return (
    <div
      role="status"
      className="flex max-w-full items-start gap-1.5 text-xs text-muted-foreground"
    >
      <Clock3Icon aria-hidden className="size-3.5 shrink-0" />
      <AccountStateText text={text} className="min-w-0 whitespace-normal wrap-break-word" />
    </div>
  );
}
