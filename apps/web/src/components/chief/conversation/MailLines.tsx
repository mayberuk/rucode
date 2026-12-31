import { useAtomValue } from "@effect/atom-react";
import { profileForEnvironment } from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefReadMailInput, ChiefRide } from "@t3tools/contracts/chief";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { type Mail, type MailDetail, parseMails } from "@t3tools/shared/chief/mail";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { part, plural, useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon, MessageSquareIcon, MessagesSquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { markdownPlainText } from "~/components/chat/timelineMinimapItems";
import ChatMarkdown from "~/components/ChatMarkdown";
import { sidebarProfilesAtom } from "~/components/sidebar/profiles/useSidebarProfiles";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";
import { chiefMailAtom } from "~/rpc/chief";
import { useEnvironmentQuery } from "~/state/query";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { mailChats, mailHeadline, mailPreview, repeatsBody, splitMails } from "./chiefMail.logic";
import { WorkspaceMark } from "./QuestionStrip";

/** Chief's own server, and how its chat shows times and opens other chats. */
export interface MailReader {
  readonly environmentId: EnvironmentId;
  readonly timestampFormat: TimestampFormat;
  /** Null where Chief's chat is only read, away from its server: nothing more can be loaded there. */
  readonly onOpenThread: ((threadId: ThreadId, environmentId: EnvironmentId) => void) | null;
  /** The match picked in Find is in these messages, so they show their text. */
  readonly found?: boolean;
}

const senderEnvironment = (mail: Mail, reader: MailReader) =>
  mail.environmentId === null ? reader.environmentId : EnvironmentId.make(mail.environmentId);

export function useTime(reader: MailReader) {
  const resolve = useMessages();
  return (at: string) =>
    formatDayAwareTimestamp(at, reader.timestampFormat, undefined, undefined, resolve);
}

export function SenderMark({ environmentId }: { environmentId: EnvironmentId }) {
  const profiles = useAtomValue(sidebarProfilesAtom);
  const workspace =
    profiles.length > 1 ? profileForEnvironment(environmentId, profiles) : undefined;
  return workspace ? (
    <WorkspaceMark workspace={workspace} />
  ) : (
    <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
  );
}

export function Disclosure({
  label,
  aside,
  className,
  found = false,
  startsOpen = false,
  closed,
  children,
}: {
  label: ReactNode;
  /** Beside the line, for an action of its own. The line then ends where its words do. */
  aside?: ReactNode;
  className?: string;
  found?: boolean | undefined;
  startsOpen?: boolean;
  closed?: ReactNode;
  children: ReactNode;
}) {
  const [chosen, setChosen] = useState({ open: startsOpen, found: false });
  const open = chosen.found === found ? chosen.open : found;
  const line = (
    <button
      type="button"
      aria-expanded={open}
      data-scroll-anchor-ignore
      onClick={() => setChosen({ open: !open, found })}
      className={cn(
        "group/mail flex min-h-9 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-1 text-start text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11",
        aside === undefined && "w-full",
        className,
      )}
    >
      {label}
    </button>
  );
  return (
    <>
      {aside === undefined ? (
        line
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          {line}
          {aside}
        </div>
      )}
      {open ? children : closed}
    </>
  );
}

export const Chevron = () => (
  <ChevronRightIcon
    aria-hidden
    className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded/mail:rotate-90"
  />
);

interface Sender {
  readonly chat: string;
  readonly environmentId: EnvironmentId;
  readonly asked: boolean;
}

/** One line about what came in: "Search rewrite reported back", or "3 chats reported back". */
function Line({
  from,
  at,
  muted = false,
  working = false,
  reply = null,
  reader,
  children,
}: {
  /** The chat when it was only one, else how many. */
  from: Sender | number;
  at: string;
  muted?: boolean;
  working?: boolean;
  /** What Chief said to it, shown while the line is closed. */
  reply?: string | null;
  reader: MailReader;
  children: ReactNode;
}) {
  const gt = useGT();
  const time = useTime(reader);
  const many = typeof from === "number";
  return (
    <div>
      <Disclosure
        found={reader.found}
        closed={
          reply === null ? null : (
            <p className="line-clamp-2 ps-7 pe-2 pb-2 text-muted-foreground text-sm wrap-anywhere">
              {gt`Chief: ${{ reply: markdownPlainText(reply) }}`}
            </p>
          )
        }
        {...(muted || many ? { className: "text-muted-foreground hover:text-foreground" } : {})}
        label={
          <>
            {many ? (
              <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0" />
            ) : (
              <SenderMark environmentId={from.environmentId} />
            )}
            <span className="line-clamp-2 min-w-0 wrap-anywhere">
              {many
                ? gt`${plural(
                    { count: from },
                    {
                      one: part`${{ count: from }} chat reported back`,
                      other: part`${{ count: from }} chats reported back`,
                    },
                  )}`
                : from.asked
                  ? gt`${{ chat: from.chat }} asked Chief`
                  : gt`${{ chat: from.chat }} reported back`}
            </span>
            <time className="shrink-0 text-muted-foreground text-xs tabular-nums" dateTime={at}>
              {time(at)}
            </time>
            {working ? (
              <span className="shrink-0 text-muted-foreground text-xs">{gt`Working…`}</span>
            ) : null}
            <Chevron />
          </>
        }
      >
        <div className={cn("ps-7", many ? "pb-2" : "pe-2 pt-1 pb-3")}>{children}</div>
      </Disclosure>
    </div>
  );
}

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;

function Facts({ mail, reader }: { mail: Mail; reader: MailReader }) {
  const gt = useGT();
  const locale = useLocale();
  const time = useTime(reader);
  const { report } = mail;
  if (!report) return null;
  const facts = [
    [gt`Asked`, report.kind === "question" ? time(mail.at) : undefined],
    [gt({ context: "feedback report field: its subject" })`About`, report.about],
    [gt`Held up`, report.stopped],
    [gt`Options`, report.options?.join(" · ")],
    [gt`Suggested`, report.pick],
    [
      gt`Answer wanted by`,
      report.answerBy !== undefined && ISO_TIME.test(report.answerBy)
        ? time(report.answerBy)
        : report.answerBy,
    ],
    [gt`Without an answer`, report.withoutAnswer],
    [gt`Spent`, report.spentUsd === undefined ? undefined : formatUsd(report.spentUsd, locale)],
  ].flatMap(([label, value]) => (value === undefined ? [] : [{ label, value }]));
  if (facts.length === 0) return null;
  return (
    <dl className="grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs leading-5">
      {facts.map(({ label, value }) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="wrap-anywhere">
            <ChatMarkdown inline text={value} cwd={undefined} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function DetailText({ text }: { text: string }) {
  return (
    <pre className="mb-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-border/60 p-3 font-mono text-muted-foreground text-xs leading-5 wrap-anywhere">
      {text}
    </pre>
  );
}

/** Reads from Chief's server what a line does not carry, once it is opened. */
function LoadedMail({
  input,
  reader,
  children,
}: {
  input: ChiefReadMailInput;
  reader: MailReader;
  children: (text: string) => ReactNode;
}) {
  const gt = useGT();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    chiefMailAtom({ environmentId: reader.environmentId, input }),
  );
  if (data) return children(data.text);
  if (error === null || isPending) {
    return (
      <div role="status" aria-label={gt`Loading`} className="flex flex-col gap-2 py-2">
        <Skeleton className="h-3.5 w-3/5" />
        <Skeleton className="h-3.5 w-2/5" />
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 py-2 text-muted-foreground text-sm">
      <span>{gt`Could not load this`}</span>
      <Button size="xs" variant="outline" onClick={refresh}>
        {gt`Try again`}
      </Button>
    </div>
  );
}

function Details({ details, reader }: { details: ReadonlyArray<MailDetail>; reader: MailReader }) {
  if (details.length === 0) return null;
  return (
    <ul className="-ms-1 flex w-full list-none flex-col">
      {details.map(({ id, title, text }, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- a message's details are fixed and can share a title
        <li key={index}>
          {text === undefined && reader.onOpenThread === null ? (
            <p className="px-1 py-2 text-muted-foreground text-sm wrap-anywhere">{title}</p>
          ) : (
            <Disclosure
              found={reader.found && text !== undefined}
              label={
                <>
                  <span className="min-w-0 wrap-anywhere">{title}</span>
                  <Chevron />
                </>
              }
            >
              <div className="px-1">
                {text !== undefined ? (
                  <DetailText text={text} />
                ) : id !== undefined ? (
                  <LoadedMail input={{ detailId: id }} reader={reader}>
                    {(loaded) => <DetailText text={loaded} />}
                  </LoadedMail>
                ) : null}
              </div>
            </Disclosure>
          )}
        </li>
      ))}
    </ul>
  );
}

function MailBody({
  mail,
  reader,
  alone = false,
}: {
  mail: Mail;
  reader: MailReader;
  /** Not under a row that already shows its headline and when it was sent. */
  alone?: boolean;
}) {
  const gt = useGT();
  const time = useTime(reader);
  const [chosenWhole, setWhole] = useState(false);
  const whole = chosenWhole || reader.found === true;
  const { onOpenThread } = reader;
  const { headline, body } = mailHeadline(mail);
  const preview = mailPreview(body);
  return (
    <div className="flex flex-col items-start gap-2 text-sm leading-relaxed">
      {alone && !repeatsBody(mail) ? <p className="wrap-anywhere">{headline}</p> : null}
      {body === "" ? null : (
        <ChatMarkdown
          text={whole || preview === null ? body : preview}
          cwd={undefined}
          environmentId={senderEnvironment(mail, reader)}
          headingLevelOffset={2}
          lineBreaks
          className="w-full text-muted-foreground"
        />
      )}
      {preview === null || reader.found ? null : (
        <Button size="xs" variant="ghost-muted" onClick={() => setWhole(!whole)}>
          {whole ? gt`Show less` : gt`Show all`}
        </Button>
      )}
      <Facts mail={mail} reader={reader} />
      <Details details={mail.details} reader={reader} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {onOpenThread === null ? null : (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              onOpenThread(ThreadId.make(mail.threadId), senderEnvironment(mail, reader))
            }
          >
            {gt`Open chat`}
          </Button>
        )}
        {alone && mail.report?.kind !== "question" ? (
          <span className="text-muted-foreground text-xs tabular-nums">
            {gt`Sent ${{ time: time(mail.at) }}`}
          </span>
        ) : null}
        {mail.stopped ? (
          <span className="text-muted-foreground text-xs">{gt`This chat has since stopped`}</span>
        ) : null}
      </div>
    </div>
  );
}

/** Every message on a row of its own, as they are listed under a line that stands for several. */
function MailRows({ mails, reader }: { mails: ReadonlyArray<Mail>; reader: MailReader }) {
  const time = useTime(reader);
  return (
    <ul className="-ms-1 flex list-none flex-col">
      {mails.map((mail, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- a delivered batch never changes
        <li key={index}>
          <Disclosure
            found={reader.found}
            className="items-start py-2"
            label={
              <>
                <span className="mt-0.5 flex">
                  <SenderMark environmentId={senderEnvironment(mail, reader)} />
                </span>
                <span className="min-w-0 flex-1 leading-5">
                  <span
                    className={cn(
                      "line-clamp-3 text-foreground wrap-anywhere",
                      repeatsBody(mail)
                        ? "group-aria-expanded/mail:line-clamp-1"
                        : "group-aria-expanded/mail:line-clamp-none",
                    )}
                  >
                    {mailHeadline(mail).headline}
                  </span>
                  <span className="block text-muted-foreground text-xs tabular-nums wrap-anywhere">
                    {mail.chat} · {time(mail.at)}
                  </span>
                </span>
                <span className="mt-0.5 flex">
                  <Chevron />
                </span>
              </>
            }
          >
            <div className="ps-7 pe-2 pt-1 pb-3">
              <MailBody mail={mail} reader={reader} />
            </div>
          </Disclosure>
        </li>
      ))}
    </ul>
  );
}

const senderOf = (mail: Mail, reader: MailReader): Sender => ({
  chat: mail.chat,
  environmentId: senderEnvironment(mail, reader),
  asked: mail.report?.kind === "question",
});

/** The messages that woke Chief at `at`, in place of the one message the server wrote around them. */
export function MailLines({
  mails,
  at,
  reader,
}: {
  mails: ReadonlyArray<Mail>;
  at: string;
  reader: MailReader;
}) {
  const { own, quiet } = splitMails(mails);
  const [only] = quiet;
  return (
    <div className="flex flex-col" data-thread-find-text="true">
      {quiet.length > 0 ? (
        <Line
          from={quiet.length === 1 && only ? senderOf(only, reader) : mailChats(quiet)}
          at={at}
          muted={own.length > 0}
          reader={reader}
        >
          <MailContent mails={quiet} reader={reader} />
        </Line>
      ) : null}
      {own.map((mail, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- a delivered batch never changes
        <Line key={index} from={senderOf(mail, reader)} at={at} reader={reader}>
          <MailBody mail={mail} reader={reader} alone />
        </Line>
      ))}
    </div>
  );
}

/** Messages that came along with a turn something else had started, read once the line is opened. */
export function RideLine({ ride, reader }: { ride: ChiefRide; reader: MailReader }) {
  const { chat, asked = false } = ride;
  return (
    <Line
      from={chat ? { chat: chat.title, environmentId: chat.environmentId, asked } : ride.chats}
      at={ride.at}
      reader={reader}
    >
      <LoadedMail input={{ runId: RunId.make(ride.runId) }} reader={reader}>
        {(text) => <MailContent mails={parseMails(text) ?? []} reader={reader} />}
      </LoadedMail>
    </Line>
  );
}

/** What a line about messages opens to: the message itself when there is only one. */
export function MailContent({ mails, reader }: { mails: ReadonlyArray<Mail>; reader: MailReader }) {
  const [first] = mails;
  return mails.length === 1 && first ? (
    <MailBody mail={first} reader={reader} alone />
  ) : (
    <MailRows mails={mails} reader={reader} />
  );
}

/** Messages Chief dealt with without needing the person, folded into one line. */
export function MailFold({
  mails,
  at,
  working,
  reply = null,
  reader,
  children,
}: {
  mails: ReadonlyArray<Mail>;
  at: string;
  working: boolean;
  reply?: string | null;
  reader: MailReader;
  children: ReactNode;
}) {
  const [first] = mails;
  const chats = mailChats(mails);
  return (
    <Line
      from={chats === 1 && first ? senderOf(first, reader) : chats}
      at={at}
      muted
      working={working}
      reply={reply}
      reader={reader}
    >
      {children}
    </Line>
  );
}
