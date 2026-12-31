import { liveLink } from "../promises/PromiseEntries.ts";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CHIEF_RIDE_LIMIT,
  CHIEF_SNAPSHOT_COPY_LIMIT,
  CHIEF_SNAPSHOT_WAKE_LIMIT,
  type ChiefCopy,
  type ChiefCopyState,
  ChiefError,
  ChiefSnapshot,
  type ChiefCard,
  type ChiefCreateInput,
  type ChiefProfile,
  type ChiefRequest,
  type ChiefUpdateInput,
} from "@t3tools/contracts/chief";
import { type CoordinatorError, CoordinatorDirectoryResult } from "@t3tools/contracts/coordinator";
import { listRunsOn, promiseModeOf } from "@t3tools/contracts/promises";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as Coordinator from "../coordinator/CoordinatorService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  coordinatorDraft,
  fitChiefOverview,
  linkedDraft,
  type CoordinatorDraft,
} from "./chiefOverview.ts";
import {
  ChiefCards,
  ChiefDirectory,
  ChiefRecords,
  ChiefService,
  notAvailable,
} from "./services.ts";

/** Enough to reach the unanswered ones among those Chief answered. */
const RECENT_COPIES = 200;

export const copyOf = ({
  id,
  threadId,
  status,
  updatedAt,
  body,
}: CoordinatorStore.CoordinatorRecord<"chief-copy">): ChiefCopy => ({
  messageId: MessageId.make(id),
  threadId: threadId!,
  chief: body.chief,
  state: status as ChiefCopyState,
  at: updatedAt,
});

const emptySnapshot: ChiefSnapshot = {
  chiefThreadId: null,
  profile: null,
  cards: [],
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
};
const sameSnapshot = Schema.toEquivalence(ChiefSnapshot);
/** Every change resends the whole snapshot, so it carries recent answers and not all 100 cards it could. */
const ANSWERED_CARDS = 30;
const answeredAt = (card: ChiefCard) => Date.parse(card.answer?.at ?? card.askedAt);

export const unavailable = ChiefService.of({
  current: Effect.succeed(null),
  snapshot: Stream.succeed(emptySnapshot),
  create: notAvailable,
  update: notAvailable,
  tell: notAvailable,
  folder: Effect.succeed(null),
});

/** Every linked server Chief may read, with no entry for one that did not answer. */
const linkedCoordinators = Effect.gen(function* () {
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const client = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  if (Option.isNone(links) || Option.isNone(client) || links.value.disabled !== undefined)
    return [];
  const peers = yield* links.value.list.pipe(Effect.orElseSucceed(() => []));
  return yield* Effect.forEach(
    peers.filter((peer) => peer.access === "full-access"),
    ({ environmentId, label, status }) =>
      (status === "reachable"
        ? client.value
            .call({
              environmentId,
              tool: "coordinator_directory",
              arguments: {},
              limits: { runtimeMode: "full-access", interactionMode: "default" },
              success: CoordinatorDirectoryResult,
            })
            .pipe(
              Effect.timeout("10 seconds"),
              Effect.orElseSucceed(() => null),
            )
        : Effect.succeed(null)
      ).pipe(
        Effect.map((entry) => ({
          environmentId,
          machine: label,
          entry:
            entry?.environmentId === environmentId &&
            (entry.threadId === null || entry.snapshot?.coordinatorThreadId === entry.threadId)
              ? entry
              : null,
        })),
      ),
    { concurrency: "unbounded" },
  );
});

export const linkedCoordinatorSnapshots = Effect.map(linkedCoordinators, (linked) =>
  linked.flatMap(({ entry }) => (entry === null ? [] : [entry])),
);

export const overview = Effect.fn("ChiefService.overview")(function* (
  chief: ChiefService["Service"],
  threadId: ThreadId,
) {
  const snapshot = yield* Stream.runHead(chief.snapshot);
  if (Option.isNone(snapshot)) return yield* notAvailable();
  const coordinator = yield* Effect.serviceOption(Coordinator.CoordinatorService);
  const local: Array<CoordinatorDraft> = [];
  if (Option.isSome(coordinator)) {
    const read = <A>(effect: Effect.Effect<A, CoordinatorError>) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Coordinator overview unavailable", { error }),
        ),
        Effect.mapError(
          () =>
            new ChiefError({
              reason: "not-available",
              detail: "Coordinator overview unavailable.",
            }),
        ),
      );
    const current = yield* read(
      coordinator.value.subscribe({ kind: "thread", threadId }).pipe(Stream.runHead),
    );
    if (Option.isSome(current) && current.value.coordinatorThreadId !== null) {
      const { environmentId, environmentLabel } = yield* read(coordinator.value.directory());
      local.push(coordinatorDraft({ environmentId, machine: environmentLabel }, current.value));
    }
  }
  const linked = (yield* linkedCoordinators).flatMap(({ entry, ...from }) =>
    linkedDraft(from, entry),
  );
  const { wakes: _, cards, ...rest } = snapshot.value;
  return fitChiefOverview(
    {
      ...rest,
      // Chief was told each answer when it was given; here they would only take up its context.
      cards: cards.filter(({ answer }) => answer === null),
    },
    [...local, ...linked],
  );
});

const failure = (reason: string, detail: string) => new ChiefError({ reason, detail });
const notSetUp = () => failure("not-set-up", "Chief is not set up.");

type ThreadReceipts = Pick<ThreadManagement.ThreadManagementService["Service"], "receiptOf">;

const tellId = (threadId: ThreadId, key: string) => `chief-tell:${threadId}:${key}`;
const tellCommandId = (id: string, attempt: number) =>
  CommandId.make(attempt === 0 ? id : `${id}:retry:${attempt}`);

export const wasTold = Effect.fn("ChiefService.wasTold")(function* (
  threads: ThreadReceipts,
  threadId: ThreadId,
  key: string,
): Effect.fn.Return<"yes" | "no" | "unknown"> {
  if (!threads.receiptOf) return "unknown";
  const id = tellId(threadId, key);
  for (let attempt = 0; ; attempt++) {
    const receipt = yield* threads.receiptOf(tellCommandId(id, attempt));
    if (receipt === "rejected") continue;
    if (receipt === "unknown") return "unknown";
    return receipt === "accepted" ? "yes" : "no";
  }
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const directory = yield* ChiefDirectory;
  const cards = yield* ChiefCards;
  const records = yield* ChiefRecords;
  const random = yield* SecureRandom.SecureRandom;
  const coordinator = Option.getOrElse(
    yield* Effect.serviceOption(Coordinator.CoordinatorService),
    () => Coordinator.unavailable,
  );
  const watchFailed = () =>
    failure("watch-failed", "The coordinator could not change which chats it watches.");
  const lifecycle = yield* Semaphore.make(1);
  const profileChanges = yield* PubSub.unbounded<void>();

  const save = Effect.fnUntraced(function* (
    threadId: ThreadId,
    profile: ChiefProfile,
    previous: ChiefProfile | null = null,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    const oldMode = promiseModeOf(previous);
    const mode = promiseModeOf(profile);
    yield* store
      .inTransaction(
        Effect.gen(function* () {
          yield* store.putSetting("chiefThreadId", threadId, at);
          yield* store.putSetting("chiefProfile", profile, at);
          yield* store.putSetting("chiefSetup", null, at);
          if (mode !== oldMode) {
            const readingSince =
              oldMode === "off"
                ? at
                : (Option.getOrNull(yield* store.getSetting("promiseList"))?.readingSince ?? at);
            yield* store.putSetting("promiseList", { mode, since: at, readingSince }, at);
          }
        }),
      )
      .pipe(Effect.mapError(() => failure("store-failed", "Could not save Chief's settings.")));
    yield* PubSub.publish(profileChanges, undefined);
    return profile;
  });

  const newProfile = Effect.map(DateTime.now, (now): ChiefProfile => ({
    on: true,
    createdAt: DateTime.formatIso(now),
    maySettings: true,
    notify: "questions-and-ready",
  }));

  /** Run it holding `lifecycle`, so two callers cannot both adopt. */
  const adopted = Effect.gen(function* () {
    const here = yield* directory.here;
    if (here === null) return null;
    const profile = here.profile ?? (yield* save(here.thread.id, yield* newProfile));
    return { thread: here.thread, profile };
  });

  const located = Effect.gen(function* () {
    const here = yield* directory.here;
    if (here === null) return null;
    if (here.profile !== null) return { thread: here.thread, profile: here.profile };
    return yield* lifecycle.withPermit(adopted);
  });

  const current = Effect.gen(function* () {
    const chief = yield* located;
    if (chief === null) return null;
    return {
      environmentId: yield* environment.getEnvironmentId,
      threadId: chief.thread.id,
      on: chief.profile.on,
    };
  }).pipe(Effect.withSpan("ChiefService.current"));

  const prepare = Effect.fn("ChiefService.prepare")(function* (input: ChiefCreateInput) {
    const { projectId } = yield* folders.ensureScratchProject.pipe(
      Effect.mapError(() => failure("not-created", "Cannot prepare a folder for Chief.")),
    );
    const threadId = ThreadId.make(yield* random.uuidV4());
    const folder = yield* folders
      .folderForThread({ projectId, threadId, text: "Chief" })
      .pipe(Effect.mapError(() => failure("not-created", "Cannot prepare a folder for Chief.")));
    if (Option.isNone(folder))
      return yield* failure("not-created", "Cannot prepare a folder for Chief.");
    const setup = { threadId, projectId, worktreePath: folder.value, input };
    yield* store
      .putSetting("chiefSetup", setup, DateTime.formatIso(yield* DateTime.now))
      .pipe(Effect.mapError(() => failure("store-failed", "Could not save Chief's setup.")));
    return setup;
  });

  const create = Effect.fn("ChiefService.create")(function* (request: ChiefCreateInput) {
    const existing = yield* adopted;
    if (existing !== null) return { threadId: existing.thread.id, profile: existing.profile };
    const pending = Option.getOrNull(
      yield* store
        .getSetting("chiefSetup")
        .pipe(Effect.mapError(() => failure("store-failed", "Could not read Chief's setup."))),
    );
    const chat =
      pending &&
      (yield* threads
        .getThreadShell(pending.threadId)
        .pipe(Effect.mapError(() => failure("not-created", "Cannot read Chief's chat."))));
    const resume =
      pending && (chat === null || (chat.archivedAt === null && chat.deletedAt === null));
    const { threadId, projectId, worktreePath, input } = resume ? pending : yield* prepare(request);
    if (!resume || chat === null)
      yield* threads
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`chief-create:${threadId}`),
          projectId,
          threadId,
          title: "Chief",
          titleRenamed: true,
          modelSelection: { instanceId: input.providerInstanceId, model: input.model },
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: "default",
          branch: null,
          worktreePath,
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.mapError(() => failure("not-created", "Cannot create Chief's chat.")));
    yield* settings
      .updateSettings({ chiefThreadId: threadId })
      .pipe(Effect.mapError(() => failure("not-created", "Cannot make the new chat Chief.")));
    return { threadId, profile: yield* save(threadId, yield* newProfile) };
  }, lifecycle.withPermit);

  const update = Effect.fn("ChiefService.update")(function* (input: ChiefUpdateInput) {
    const chief = yield* adopted;
    if (chief === null) return yield* notSetUp();
    // Before the save: a switched-on Chief must never be a watched chat.
    if (input.on === true)
      yield* coordinator.endWatchForChief(chief.thread.id).pipe(Effect.mapError(watchFailed));
    const profile = yield* save(
      chief.thread.id,
      { ...chief.profile, ...input },
      chief.profile,
    ).pipe(Effect.tapError(() => coordinator.syncChiefWatch.pipe(Effect.ignore({ log: true }))));
    if (input.on !== undefined)
      yield* coordinator.syncChiefWatch.pipe(Effect.mapError(watchFailed));
    return profile;
  }, lifecycle.withPermit);

  const tell = Effect.fn("ChiefService.tell")(function* (
    text: string,
    key: string,
    onlyTo?: ThreadId,
  ) {
    const chief = yield* located;
    if (chief === null) return yield* notSetUp();
    const { id: threadId, projectId } = chief.thread;
    if (onlyTo !== undefined && threadId !== onlyTo)
      return yield* failure("not-sent", "Chief is now another chat.");
    if (!chief.profile.on) return yield* failure("off", "Chief is off.");
    const id = tellId(threadId, key);
    for (let attempt = 0; ; attempt++) {
      const commandId = tellCommandId(id, attempt);
      const result = yield* Effect.result(
        threads.sendToThread({
          projectId,
          threadId,
          messageId: MessageId.make(id),
          commandId,
          text,
          mode: "queue",
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      if (result._tag === "Success") return;
      if (result.failure._tag === "OrchestratorCommandPreviouslyRejectedError") continue;
      if (
        result.failure._tag === "OrchestratorCommandIdConflictError" &&
        (yield* threads.hasAcceptedReceipt(commandId))
      )
        return;
      return yield* failure("not-sent", "Could not send the message to Chief.");
    }
  });

  const folder = Effect.gen(function* () {
    const chief = yield* located;
    // An adopted chat can work in a real project, and that folder is not Chief's own.
    if (chief === null || !(yield* folders.isScratchProject(chief.thread.projectId))) return null;
    return chief.thread.worktreePath;
  }).pipe(Effect.withSpan("ChiefService.folder"));

  const recorded = <K extends "chief-finished" | "chief-handed-on">(kind: K) =>
    store.listRecords({ kind, limit: 100 }).pipe(
      Effect.map((rows) => rows.map((row) => row.body)),
      Effect.mapError(() => failure("store-failed", "Could not access Chief's records.")),
    );

  const wakes = store
    .listRecords({ kind: "chief-wake", wakeCause: "agent", limit: CHIEF_SNAPSHOT_WAKE_LIMIT })
    .pipe(
      Effect.map((rows) => rows.map(({ body }) => ({ runId: body.runId, class: body.class }))),
      Effect.mapError(() => failure("store-failed", "Could not access Chief's records.")),
    );

  const ridesOf = (threadId: ThreadId) =>
    store
      .listRecords({ kind: "chief-ride", status: "given", threadId, limit: CHIEF_RIDE_LIMIT })
      .pipe(
        Effect.map((rows) =>
          rows.map(({ body: { messageIds: _, stoppedIds: __, attemptId: ___, ...ride } }) => ride),
        ),
        Effect.mapError(() => failure("store-failed", "Could not access Chief's records.")),
      );

  const answeredCards = Effect.forEach(["answered", "acted"] as const, (status) =>
    store.listRecords({ kind: "chief-card", status, limit: 100 }),
  ).pipe(
    Effect.map((rows) =>
      rows
        .flat()
        .map(
          ({ body: { fingerprints: _, confirmAsked: __, unreached: ___, ...card } }): ChiefCard =>
            card,
        )
        .toSorted((a, b) => answeredAt(b) - answeredAt(a))
        .slice(0, ANSWERED_CARDS),
    ),
    Effect.mapError(() => failure("store-failed", "Could not access Chief's records.")),
  );

  const requests = store
    .listRecords({
      kind: "promise",
      status: "open",
      oldestFirst: true,
      limit: -1,
      skipUnreadable: true,
    })
    .pipe(
      Effect.map((rows) => {
        const byChat = new Map<string, ChiefRequest>();
        const several = new Set<string>();
        for (const { body } of rows)
          for (const link of body.links) {
            const { kind, environmentId, id } = liveLink(link, body.links);
            if (kind !== "thread") continue;
            const chat = JSON.stringify([environmentId, id]);
            // A chat on several different requests keeps its own title: any one name could be wrong.
            if ((byChat.get(chat)?.name ?? body.name) !== body.name) several.add(chat);
            byChat.set(chat, { environmentId, threadId: ThreadId.make(id), name: body.name });
          }
        for (const chat of several) byChat.delete(chat);
        return [...byChat.values()].slice(-500);
      }),
      Effect.mapError(() => failure("store-failed", "Could not access Chief's records.")),
    );

  const copies = store
    .listRecords({ kind: "chief-copy", limit: RECENT_COPIES, skipUnreadable: true })
    .pipe(
      Effect.map((rows) =>
        rows
          .filter(({ status }) => status !== "answered")
          .slice(0, CHIEF_SNAPSHOT_COPY_LIMIT)
          .map(copyOf),
      ),
      Effect.mapError(() => failure("store-failed", "Could not access Chief's records.")),
    );

  const read = Effect.gen(function* () {
    const chief = yield* located;
    const tagged = yield* copies;
    // This server's chats can tag a Chief that runs on another one.
    if (chief === null) return { ...emptySnapshot, copies: tagged };
    const linked = yield* store
      .getSetting("promiseChiefs")
      .pipe(Effect.mapError(() => failure("store-failed", "Could not access Chief's records.")));
    const host =
      Option.isSome(linked) && linked.value.chiefs.length > 0
        ? listRunsOn(
            {
              environmentId: yield* environment.getEnvironmentId,
              createdAt: chief.profile.createdAt,
            },
            linked.value,
          )
        : null;
    return {
      chiefThreadId: chief.thread.id,
      profile: chief.profile,
      ...(host === null ? {} : { listRunsOn: host.label }),
      wakes: yield* wakes,
      rides: yield* ridesOf(chief.thread.id),
      // A linked Chief keeps the list on its own server, so the requests here are not the current ones.
      ...((chief.profile.requestNames ?? true) &&
      promiseModeOf(chief.profile) !== "off" &&
      host === null
        ? { requests: yield* requests }
        : {}),
      copies: tagged,
      cards: [...(yield* cards.open), ...(yield* answeredCards)].slice(0, 100),
      comingUp: yield* records.comingUp.list,
      done: yield* records.done.list,
      finished: yield* recorded("chief-finished"),
      handedOn: yield* recorded("chief-handed-on"),
      memories: yield* records.memories.list,
    } satisfies ChiefSnapshot;
  }).pipe(Effect.withSpan("ChiefService.read"));

  const snapshot = Stream.unwrap(
    Effect.gen(function* () {
      const settingsChanges = yield* settings.subscribeChanges;
      const recordChanges = yield* store.subscribeRecordChanges;
      const profiles = yield* PubSub.subscribe(profileChanges);
      const threadChanges = threads.streamReactorEvents("lifecycle").pipe(
        Stream.filter(
          ({ type }) =>
            type === "thread.archived" || type === "thread.unarchived" || type === "thread.deleted",
        ),
        Stream.mapError(() => failure("unreadable", "Could not follow Chief's chat.")),
      );
      const changes = Stream.mergeAll(
        [
          settingsChanges.pipe(
            Stream.map(({ chiefThreadId }) => chiefThreadId),
            Stream.changes,
            Stream.map(() => undefined),
          ),
          recordChanges.pipe(
            Stream.filter((kind) => kind.startsWith("chief-") || kind === "promise"),
            Stream.map(() => undefined),
          ),
          Stream.fromSubscription(profiles).pipe(Stream.map(() => undefined)),
          cards.changes.pipe(Stream.map(() => undefined)),
          threadChanges.pipe(Stream.map(() => undefined)),
        ],
        { concurrency: "unbounded" },
      );
      return Stream.make(undefined).pipe(
        Stream.concat(changes),
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.mapEffect(() => read),
        Stream.changesWith(sameSnapshot),
      );
    }),
  );

  yield* located.pipe(
    Effect.catch((error) => Effect.logWarning("Could not set up the chat named Chief.", { error })),
  );

  return ChiefService.of({ current, snapshot, create, update, tell, folder });
});

export const layer = Layer.effect(ChiefService, make);
