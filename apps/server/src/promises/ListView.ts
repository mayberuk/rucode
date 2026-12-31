import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ListEvent, ListLine, PromiseView } from "@t3tools/contracts/promises";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { ChiefService } from "../chief/services.ts";
import { externalMessageId } from "../orchestration-v2/ExternalHistory.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { forkParked } from "../serverActivation.ts";
import { PromiseList, type PostSource } from "./PromiseList.ts";

type ViewPost = NonNullable<PromiseView["last"]>;
const title = "List of promises: live view";
const minute = 60_000;
const postInterval = 30 * minute;
const awakeFor = 5 * minute;

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "numeric", day: "numeric" });
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function stamp(at: string, now: number) {
  const time = Date.parse(at);
  return (day.format(time) === day.format(now) ? "" : date.format(time) + " ") + clock.format(time);
}

// A failed read keeps the last good comparison and cursor intact. Its id also carries what it showed.
function unreadableDetails(post: ViewPost | null) {
  return /^unreadable\/[^/]+\/([^/]+)\/(.*)$/u.exec(post?.id ?? "");
}

function warningCursor(last: ViewPost | null) {
  return unreadableDetails(last)?.[2] || last?.warningId || null;
}

function changesBetween(
  before: ReadonlyArray<ListLine>,
  after: ReadonlyArray<ListLine>,
  labels: { added: string; changed: string; removed: (text: string) => string },
) {
  const previous = new Map(before.map((line) => [line.key, line]));
  const kept = new Set(after.map((line) => line.key));
  // A saved post can hold keys an earlier version made, so an unchanged sentence is the same line.
  const moved = new Map(
    before.filter((line) => !kept.has(line.key)).map((line) => [line.text, line]),
  );
  const changes = after.flatMap((line) => {
    const last = previous.get(line.key) ?? moved.get(line.text);
    moved.delete(line.text);
    previous.delete(last?.key ?? line.key);
    if (!last) return [labels.added + line.text];
    if (last.facts !== line.facts) return [labels.changed + line.text];
    return [];
  });
  for (const line of previous.values()) changes.push(labels.removed(line.text));
  return changes;
}

// `kept` follows `lines` but is never the part that gets cut.
function withLimit(lines: ReadonlyArray<string>, suffix: string, kept: ReadonlyArray<string> = []) {
  const last = kept.slice(0, 10);
  const shown = [...lines.slice(0, 10 - last.length), ...last];
  const hidden = lines.length + kept.length - shown.length;
  return [...shown, ...(hidden ? [String(hidden) + suffix] : [])].join("\n");
}

export function nextPost(input: {
  source: PostSource | "unreadable";
  warnings: ReadonlyArray<ListEvent>;
  last: ViewPost | null;
  trial: boolean;
  now: number;
}): ViewPost {
  const { source, last, now } = input;
  const at = iso(now);
  const time = clock.format(now);
  const warnings = input.trial ? input.warnings.filter((event) => event.type === "warning") : [];
  const warningLines = warnings.flatMap((event) =>
    event.items.map(
      (item) => `- ${stamp(event.at, now)}: ${item.nth === 2 ? "still " : ""}${item.line}`,
    ),
  );
  const newest = warningLines.length ? warnings.at(-1) : undefined;
  const shown = newest && "id" in newest && typeof newest.id === "string" ? newest.id : newest?.at;
  const cursor = shown ?? warningCursor(last);
  const trial = warningLines.length
    ? "On trial, NOT sent to Chief:\n" + withLimit(warningLines, " more on the trial page")
    : "";

  if (source === "unreadable") {
    const since = unreadableDetails(last)?.[1] ?? last?.at ?? at;
    const lines = last?.lines ?? [];
    const questions = lines.filter(({ waitsForYou }) => waitsForYou);
    return {
      id: `unreadable/${at}/${since}/${cursor ?? ""}`,
      at,
      text: [
        `${time}: the list can't be read. Can't tell since ${stamp(since, now)}.`,
        trial,
        questions.map((line) => line.text).join("\n"),
      ]
        .filter(Boolean)
        .join("\n\n"),
      changed: warningLines.length > 0,
      lines,
      gaps: last?.gaps ?? [],
      warningId: last?.warningId ?? null,
    };
  }

  const changes = last
    ? changesBetween(last.lines, source.all, {
        added: "- New: ",
        changed: "- Changed: ",
        removed: (text) => "- No longer listed: " + text,
      })
    : [];
  const gapChanges = last
    ? changesBetween(last.gaps, source.gaps, {
        added: "- Can't tell: ",
        changed: "- Can't tell: ",
        removed: (text) => {
          const since = text.lastIndexOf(" since ");
          return "- Can be read again: " + (since < 0 ? text : text.slice(0, since));
        },
      }).map((line) => (line.endsWith(".") ? line : line + "."))
    : [];
  const different = changes.length + gapChanges.length > 0;
  const changed = different || warningLines.length > 0;
  // An unreadable post keeps the last good lines, so the comparison dates from that post.
  const compared = unreadableDetails(last)?.[1] ?? last?.at ?? at;
  const text =
    last && !changed
      ? `${time}: nothing changed since ${stamp(compared, now)}.`
      : [
          different
            ? `${time}. Changed since ${stamp(compared, now)}:\n` +
              withLimit(changes, " more", gapChanges)
            : "",
          trial,
          source.list.text,
          "To stop these posts, archive this chat. Ask Chief about anything in the list.",
        ]
          .filter(Boolean)
          .join("\n\n");
  return { id: at, at, text, changed, lines: source.all, gaps: source.gaps, warningId: cursor };
}

const make = Effect.gen(function* () {
  const list = yield* PromiseList;
  const chief = yield* ChiefService;
  const store = yield* CoordinatorStore;
  const threads = yield* ThreadManagementService;
  const folders = yield* ManagedProjectFolders;
  const random = yield* SecureRandom.SecureRandom;

  const save = (view: PromiseView) =>
    DateTime.now.pipe(
      Effect.flatMap((now) => store.putSetting("promiseView", view, DateTime.formatIso(now))),
      Effect.as(view),
    );
  const prepare = Effect.fn("ListView.prepare")(function* (now: number) {
    const { projectId } = yield* folders.ensureScratchProject;
    const threadId = ThreadId.make(yield* random.uuidV4());
    const path = yield* folders.folderForThread({ projectId, threadId, text: title });
    if (Option.isNone(path)) {
      yield* Effect.logWarning("Cannot prepare a folder for the live view.");
      return null;
    }
    return yield* save({
      threadId,
      projectId,
      worktreePath: path.value,
      createdAt: iso(now),
      made: false,
      last: null,
      pending: null,
      sleepAt: null,
    });
  });
  const shown = (view: PromiseView, post: ViewPost) =>
    save({
      ...view,
      last: post,
      pending: null,
      sleepAt: post.changed ? iso(Date.parse(post.at) + awakeFor) : view.sleepAt,
    });

  const trialWarnings = Effect.fn("ListView.trialWarnings")(function* (
    last: ViewPost | null,
    since: string,
  ) {
    const rows = (yield* store.listRecords({
      kind: "list-event",
      status: "written-down",
      limit: -1,
    }))
      .filter((row) => row.body.type === "warning")
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
    const previous = rows.findIndex((row) => row.id === warningCursor(last));
    const unseen =
      previous >= 0 ? rows.slice(previous + 1) : rows.filter((row) => row.updatedAt >= since);
    return unseen.map(({ id, body }) => ({ ...body, id }));
  });

  const snooze = Effect.fn("ListView.snooze")(function* (view: PromiseView) {
    const { sleepAt, last, threadId } = view;
    if (!sleepAt || !last) return;
    const snapshotAt = yield* DateTime.now;
    const shell = yield* threads.getThreadShell(threadId);
    if (!shell) return;
    if (shell.archivedAt !== null) {
      yield* save({ ...view, pending: null, sleepAt: null });
      return;
    }

    const now = yield* Clock.currentTimeMillis;
    const due = Date.parse(sleepAt) <= now;
    const sleepingUntil = shell.snoozedUntil && DateTime.formatIso(shell.snoozedUntil);
    const indefinite = sleepingUntil === INDEFINITE_SNOOZE_UNTIL;
    const protectedByUser =
      shell.pinnedAt != null ||
      shell.settledOverride === "settled" ||
      shell.settledAt !== null ||
      (sleepingUntil != null && !indefinite && Date.parse(sleepingUntil) > now);
    const asleepBeforePost =
      indefinite &&
      shell.snoozedAt != null &&
      DateTime.toEpochMillis(shell.snoozedAt) < Date.parse(last.at);

    if (!protectedByUser && (due ? !indefinite : asleepBeforePost)) {
      yield* threads.dispatch({
        type: "thread.snooze",
        threadId,
        commandId: CommandId.make(`list-view-snooze:${yield* random.uuidV4()}`),
        snapshotAt,
        snoozedUntil: due ? INDEFINITE_SNOOZE_UNTIL : iso(now + 1000),
      });
    }
    if (due) yield* save({ ...view, sleepAt: null });
  });

  const pass = Effect.fn("ListView.pass")(function* (now: number) {
    const source = yield* list.forPost.pipe(Effect.orElseSucceed(() => "unreadable" as const));
    if (source === null) return;
    const setting = Option.getOrNull(yield* store.getSetting("promiseList"));
    if (!setting || setting.mode === "off") return;
    let view = Option.getOrNull(yield* store.getSetting("promiseView"));
    let shell = view ? yield* threads.getThreadShell(view.threadId) : null;
    const replace = !view || (!shell && view.made && view.createdAt < setting.readingSince);
    if (replace || !view?.made) {
      const owner = yield* chief.current;
      if (!owner?.on) return;
      const ownerShell = yield* threads.getThreadShell(owner.threadId);
      if (!ownerShell) return;
      if (replace) {
        view = yield* prepare(now);
        shell = null;
      }
      if (!view) return;
      const { threadId } = view;
      // A refused command id stays refused, so each try needs a new one.
      yield* threads
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`list-view-create:${threadId}:${yield* random.uuidV4()}`),
          projectId: view.projectId,
          threadId,
          title,
          titleRenamed: true,
          modelSelection: ownerShell.modelSelection,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: "default",
          branch: null,
          worktreePath: view.worktreePath,
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.catchTags({ OrchestratorThreadAlreadyExistsError: () => Effect.void }));
      view = yield* save({ ...view, made: true });
      shell = yield* threads.getThreadShell(threadId);
    }
    if (!view || !shell) return;
    const { threadId } = view;
    if (shell.archivedAt !== null) {
      if (view.pending || view.sleepAt) yield* save({ ...view, pending: null, sleepAt: null });
      return;
    }
    if (view.pending) {
      const id = externalMessageId(threadId, view.pending.id);
      const messages = yield* threads.getMessagesById(threadId, [id]);
      view = messages.has(id)
        ? yield* shown(view, view.pending)
        : yield* save({ ...view, pending: null });
    }

    if (!view.last || now >= Date.parse(view.last.at) + postInterval) {
      const trial = setting.mode === "trial";
      const warnings = trial ? yield* trialWarnings(view.last, setting.since) : [];
      const post = nextPost({ source, warnings, last: view.last, trial, now });
      view = yield* save({ ...view, pending: post });
      yield* threads.dispatch({
        type: "thread.external-history.append",
        commandId: CommandId.make(`list-view-append:${yield* random.uuidV4()}`),
        threadId,
        sessionId: `list-view:${threadId}`,
        leafUuid: null,
        activity: "backfill",
        entries: [
          {
            uuid: post.id,
            role: "assistant",
            text: post.text,
            createdAt: DateTime.makeUnsafe(post.at),
          },
        ],
        notices: [],
        title: null,
      });
      shell = yield* threads.getThreadShell(threadId);
      if (!shell) return;
      if (shell.archivedAt !== null) {
        yield* save({ ...view, pending: null, sleepAt: null });
        return;
      }
      view = yield* shown(view, post);
    }
    yield* snooze(view);
  });

  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* pass(now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not update the promise list live view.", { cause }),
          ),
        );
        yield* Effect.sleep(Math.max(0, now + minute - (yield* Clock.currentTimeMillis)));
      }),
    ),
  );
});

export const layer = Layer.effectDiscard(make);
