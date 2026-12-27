import { threadAccountNotice } from "@t3tools/client-runtime/state/accountNotices";
import { accountLimitText } from "@t3tools/client-runtime/state/accountPoolText";
import type { AccountKey, AccountRunWait } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { mSource, useMessages, useGT } from "gt-react";
import { Clock3Icon, ArrowRightLeftIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { DraftAccount } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ComposerAccountMenu, type ComposerAccount } from "./ComposerAccountMenu";

const spendLabel = copy.banners.useLast;
type Banner = Extract<ReturnType<typeof threadAccountNotice>, { _tag: "ready" }>["banner"];
type Options = {
  accountName: (key: AccountKey) => string;
  pool: string;
  machine: string;
  disabled: boolean;
  time: (at: DateTime.Utc) => string;
  chooseAccount: ReactNode;
  chooseModel?: ReactNode;
  onChange: (update: DraftAccount) => void;
  onCompact: ((message: "/compact") => void) | null;
  onManage: (key: AccountKey | null) => void;
  onRetry: () => void;
};

export function accountPoolBannerItem(
  banner: Banner,
  options: Options,
  m: MessageResolver = mSource,
): ComposerBannerStackItem | null {
  if (!banner) return null;
  const { accountName: name, pool, machine, disabled, onManage, onChange, onCompact } = options;
  const last = banner.useLast;
  const moving = banner._tag === "nextTurnMoves";
  const title = () => {
    switch (banner._tag) {
      case "nextTurnMoves":
        switch (banner.cause) {
          case "keepReached":
            return banner.percent === null
              ? m(copy.menu.nextTurnOn(name(banner.to)))
              : m(
                  copy.banners.nextTurnMoves(
                    name(banner.from),
                    Math.round(banner.percent),
                    name(banner.to),
                  ),
                );
          case "limited":
          case "limitedMidTurn":
            return m(copy.banners.atLimitMoves(name(banner.from), name(banner.to)));
          case "signInLost":
            return m(copy.banners.signedOutMoves(name(banner.from), name(banner.to)));
          default:
            return m(copy.menu.nextTurnOn(name(banner.to)));
        }
      case "poolAtLimit":
        return m(last ? copy.banners.poolAtKeep(pool) : copy.banners.poolAtLimit(pool));
      case "pinnedWait":
        return m(
          copy.banners.pinnedWait(
            banner.wait.accountKey ? name(banner.wait.accountKey) : m(copy.page.account),
          ),
        );
      case "noSignIn":
        return m(copy.banners.noSignIn(pool, machine));
      case "crossingNeedsYes":
        return banner.wait.accountKey
          ? m(copy.banners.needsYes(name(banner.wait.accountKey)))
          : m(copy.waitingBox.reasons.crossingNeedsYes);
      default:
        return m(copy.waitingBox.reasons[banner.wait.reason]);
    }
  };
  const description = () => {
    if (banner._tag === "pinnedWait")
      return banner.blocked
        ? accountLimitText(banner.blocked, options.time, m)
        : m(copy.waitingBox.reasons[banner.wait.reason]);
    if (banner._tag !== "nextTurnMoves") return null;
    if (banner.shorten && onCompact && !disabled)
      return m(copy.banners.shortenWhy(name(banner.to)));
    return banner.cause === "cacheExpired" || banner.cause === "leftBackup"
      ? m(copy.menu.orderWithBackup)
      : null;
  };
  return {
    id: "account-pool",
    wrap: true,
    variant: moving ? "info" : "warning",
    icon: moving ? <ArrowRightLeftIcon /> : <Clock3Icon />,
    title: title(),
    description: description(),
    actions: disabled ? null : (
      <>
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
          banner.actions.map((action) => {
            switch (action) {
              case "chooseAccount":
                return <span key={action}>{options.chooseAccount}</span>;
              case "chooseModel":
                return <span key={action}>{options.chooseModel}</span>;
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
                    {banner._tag === "pinnedWait" && banner.unpinTo
                      ? m(copy.menu.unpinAndUse(name(banner.unpinTo)))
                      : m(copy.menu.unpin)}
                  </Button>
                );
            }
          })
        )}
        {last ? (
          <span className="flex max-w-full flex-col">
            <Button
              size="xs-multiline"
              variant={moving ? "outline" : "ghost"}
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
          </span>
        ) : null}
      </>
    ),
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
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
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
      time: (at) =>
        formatUpcomingTimestamp(
          DateTime.formatIso(at),
          timestampFormat,
          DateTime.toEpochMillis(input.now),
          undefined,
          m,
        ),
      onManage: (key) =>
        account.onManage(
          key ??
            (notice.banner?._tag === "noSignIn"
              ? (menu.sections
                  .filter((section) => section._tag !== "outside")
                  .flatMap((section) => section.rows)
                  .find((row) => row.fix === "signIn")?.accountKey ?? null)
              : null),
        ),
      accountName: (key) =>
        input.book.accounts.find((row) => row.key === key)?.settings.name ?? m(copy.page.account),
      pool: menu.details.pool
        ? accountPoolLabel(input.book, menu.details.pool.poolId, input.provider)
        : m(copy.menu.pool),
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
    m,
  );
}

export function AccountWaitingLine({
  wait,
  accountName,
  timestampFormat,
}: {
  wait: AccountRunWait;
  accountName: ((key: AccountKey) => string) | undefined;
  timestampFormat: TimestampFormat;
}) {
  const m = useMessages();
  const passed = useDeadlinePassed(wait.until ? DateTime.toEpochMillis(wait.until) : null);
  const name = wait.accountKey && accountName?.(wait.accountKey);
  // The banner says why; this line says whether the message sends by itself.
  const line =
    wait.reason === "signedOut" || wait.reason === "pinnedSignedOut"
      ? m(copy.waitingBox.sendsAfterSignIn)
      : wait.reason === "emptyPool"
        ? m(copy.waitingBox.sendsWhenPoolHasAccount)
        : wait.reason === "backgroundWork"
          ? m(copy.waitingBox.sendsAfterBackgroundWork)
          : wait.reason === "crossingNeedsYes"
            ? m(copy.waitingBox.sendsAfterYes)
            : (wait.reason === "limit" || wait.reason === "pinnedLimit") &&
                name &&
                wait.until &&
                !passed
              ? m(
                  copy.waitingBox.sendsWhenBack(
                    name,
                    formatUpcomingTimestamp(
                      DateTime.formatIso(wait.until),
                      timestampFormat,
                      undefined,
                      undefined,
                      m,
                    ),
                  ),
                )
              : wait.reason === "limit" || wait.reason === "pinnedLimit"
                ? m(
                    name
                      ? copy.waitingBox.sendsWhenAccountBack(name)
                      : copy.waitingBox.sendsWhenAnyBack,
                  )
                : m(copy.sidebar.waiting);
  return (
    <div
      role="status"
      className="flex max-w-full items-start gap-1.5 text-xs text-muted-foreground"
    >
      <Clock3Icon aria-hidden className="size-3.5 shrink-0" />
      <span dir="auto" className="min-w-0 whitespace-normal wrap-break-word">
        {line}
      </span>
    </div>
  );
}
