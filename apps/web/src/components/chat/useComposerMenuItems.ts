import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { msg, useGT, useMessages } from "gt-react";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  matchComposerChiefItem,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@t3tools/client-runtime/composerThreadItems";
import {
  composerSearchQuery,
  settleComposerSearch,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestListInput } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "@t3tools/shared/composerPullRequestMatches";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { matchesPullRequestQuery } from "@t3tools/shared/pullRequestComposerTrigger";
import type { ComposerTrigger } from "../../composer-logic";
import type { DraftId } from "../../composerDraftStore";
import { basenameOfPath } from "../../pierre-icons";
import {
  dedupeSlashMenuItems,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
} from "@t3tools/client-runtime/providerSkills";
import { searchProviderSkills } from "../../providerSkillSearch";
import { useProjects, useVisibleThreadShells, useServerConfigs } from "~/state/entities";
import { ENVIRONMENT_MACHINE_KIND_LABELS } from "@t3tools/client-runtime/environment-identity";
import { useEnvironmentIdentities, useEnvironmentMachines } from "~/state/environments";
import { offersLinkedEnvironmentsAtom } from "~/state/peerLinks";
import {
  pullRequestEnvironment,
  usePullRequestList,
  type EnvironmentQueryTarget,
} from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useComposerPathSearch, useDebouncedValue, useThreadSearch } from "~/state/queries";
import { rankPullRequestMatches } from "../pullRequest/pullRequestList.logic";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { matchComposerModelItems } from "./composerModelMentions";
import type { ModelEsque } from "./providerIconUtils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "./composerSlashCommandSearch";
import { threadOpens } from "~/state/threadOpens";
import type { IssueListEntry, IssueListInput } from "@t3tools/contracts/issue";
import { useChiefThread } from "../chief/useChief";
import { NOTES_TRACKER } from "../issue/noteCapture.logic";
import { noteDayKey } from "../notes/noteGrouping.logic";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useIssueList, type IssueListTarget } from "~/state/issues";
import { noteQueryWords, noteTitleMatches } from "./notePicker/noteSearch";
import { matchSlackMentionables, type SlackMentionable } from "../slack/mention/slackMention.logic";
import { useSlackMentionables } from "../slack/mention/useSlackMentionables";

const COMPOSER_PULL_REQUEST_LIST_LIMIT = 99;
const COMPOSER_PULL_REQUEST_RESULT_LIMIT = 12;
// React Compiler will not cache `items` around inline gt`` calls, which re-rendered every row per keypress.
const MODEL_COMMAND_DESCRIPTION = msg("Switch response model for this thread");
const SECRET_COMMAND_DESCRIPTION = msg("Add a key or password, kept out of chat");
const SIDE_COMMAND_DESCRIPTION = msg("Ask a side question in a new side chat");
const BTW_COMMAND_DESCRIPTION = msg("Same as /side");
const FORK_COMMAND_DESCRIPTION = msg("Fork from the last response");
const NOTE_COMMAND_DESCRIPTION = msg("Save a note");
const FLAG_COMMAND_DESCRIPTION = msg("Flag something broken");
const CLEAR_COMMAND_DESCRIPTION = msg("Start a fresh session; earlier messages stay visible");
const WRAPPED_COMMAND_DESCRIPTION = msg("Open your RuCode Wrapped 2026");
const EMPTY_PULL_REQUEST_LIST_TARGETS: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>> =
  [];
const COMPOSER_NOTE_RESULT_LIMIT = 5;
// The server's per-scope row cap. A folder can hold more notes than this, so the list is narrowed
// by what was typed instead of read whole.
const COMPOSER_NOTE_LIST_LIMIT = 200;
const EMPTY_NOTE_LIST_TARGETS: ReadonlyArray<IssueListTarget> = [];

/**
 * The server matches one phrase against a note's title and body, while the menu wants every typed
 * word in the title. The longest word is the narrowest search that still finds every such note.
 */
export function composerNoteSearchWord(query: string): string {
  return query
    .trim()
    .split(/\s+/u)
    .reduce((longest, word) => (word.length > longest.length ? word : longest), "");
}

export function composerNoteListInput(projectId: ProjectId, searchWord: string): IssueListInput {
  return {
    state: "all",
    projectId,
    host: NOTES_TRACKER,
    limit: COMPOSER_NOTE_LIST_LIMIT,
    sort: "created",
    ...(searchWord === "" ? {} : { query: searchWord }),
  };
}

export function matchComposerNoteItems(input: {
  readonly entries: ReadonlyArray<IssueListEntry>;
  readonly environmentId: EnvironmentId;
  readonly query: string;
  readonly now: Date;
  readonly timeZone?: string;
}): ComposerCommandItem[] {
  const words = noteQueryWords(input.query);
  const today = words.length === 0 ? noteDayKey(input.now.toISOString(), input.timeZone) : null;
  return input.entries
    .filter((entry) => {
      if (entry.tracker !== NOTES_TRACKER) return false;
      return today === null
        ? noteTitleMatches(entry.title, words)
        : entry.state.category === "open" && noteDayKey(entry.createdAt, input.timeZone) === today;
    })
    .sort((left, right) =>
      today === null
        ? Number(right.state.category === "open") - Number(left.state.category === "open") ||
          Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
        : Date.parse(left.createdAt) - Date.parse(right.createdAt),
    )
    .slice(0, COMPOSER_NOTE_RESULT_LIMIT)
    .map((entry) => ({
      id: `note:${input.environmentId}:${entry.host}:${entry.scope}:${entry.key}`,
      type: "note" as const,
      note: {
        environmentId: input.environmentId,
        projectId: entry.projectId,
        tracker: "notes" as const,
        host: entry.host,
        scope: entry.scope,
        key: entry.key,
        title: entry.title,
      },
      label: entry.title,
      description:
        entry.repository === undefined
          ? entry.state.name
          : `${entry.state.name} · ${entry.repository}`,
    }));
}

/** Builds the @, /, $ and # suggestion lists, running the searches each trigger needs. */
export function useComposerMenuItems({
  composerTrigger,
  environmentId,
  linkedEnvironments,
  gitCwd,
  activeThreadId,
  activeProjectId,
  pullRequestProjectId,
  pullRequestRepository,
  threadPullRequests,
  sideChatAvailable,
  sideChatDisabledReason,
  freshSessionAvailable,
  handoffAvailable,
  forkAvailable,
  secretAvailable,
  compactSlashCommandAvailable,
  slashCommandAtPromptStart,
  selectedProvider,
  selectedProviderSkills,
  selectedProviderSlashCommands,
  showSkillsInSlashMenu,
  workspaceSkillsScanning,
  questionAttachmentTarget,
  modelMentions,
}: {
  readonly composerTrigger: ComposerTrigger | null;
  readonly environmentId: EnvironmentId;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly gitCwd: string | null;
  readonly activeThreadId: ThreadId | null;
  readonly activeProjectId: ProjectId | null;
  readonly pullRequestProjectId: ProjectId | null;
  readonly pullRequestRepository: string | null;
  readonly threadPullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly sideChatAvailable: boolean;
  readonly sideChatDisabledReason: string | null;
  readonly freshSessionAvailable: boolean;
  readonly handoffAvailable: boolean;
  readonly forkAvailable: boolean;
  readonly secretAvailable: boolean;
  readonly compactSlashCommandAvailable: boolean;
  readonly slashCommandAtPromptStart: boolean;
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedProviderSkills: ServerProvider["skills"];
  readonly selectedProviderSlashCommands: ServerProvider["slashCommands"];
  readonly showSkillsInSlashMenu: boolean;
  readonly workspaceSkillsScanning: boolean;
  readonly questionAttachmentTarget: DraftId | null;
  readonly modelMentions: {
    readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  };
}) {
  const gt = useGT();
  const messages = useMessages();
  // Thread mentions rank by recency as of when the composer mounted.
  const [now] = useState(() => Date.now());
  const nowMinute = useNowMinute();
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const pathTriggerQuery =
    composerTrigger?.kind === "path" ? composerSearchQuery(composerTrigger) : "";
  const pullRequestTriggerQuery =
    composerTrigger?.kind === "pull-request" ? composerTrigger.query : "";
  const pullRequestTextQuery =
    composerTriggerKind === "pull-request" &&
    pullRequestTriggerQuery.length > 0 &&
    !/^\d+$/u.test(pullRequestTriggerQuery)
      ? pullRequestTriggerQuery
      : null;
  const debouncedPullRequestTextQuery = useDebouncedValue(pullRequestTextQuery, 180);
  const settledPullRequestTextQuery =
    pullRequestTextQuery === debouncedPullRequestTextQuery ? pullRequestTextQuery : null;
  const isPathTrigger = composerTriggerKind === "path";
  const environmentThreadShells = useVisibleThreadShells(isPathTrigger);
  const projects = useProjects();
  // Mounts older settled threads matching the mention, here and on linked machines, which shells
  // may leave out.
  const { isPending: isThreadSearchPending } = useThreadSearch(
    isPathTrigger ? [environmentId, ...linkedEnvironments.keys()] : [],
    pathTriggerQuery,
    { titlesOnly: true },
  );
  // The user's machines feed `@` machine matches; the catalog summary is cheap and stable.
  const environmentIdentities = useEnvironmentIdentities();
  const environmentMachines = useEnvironmentMachines();
  const offersMachines = useAtomValue(offersLinkedEnvironmentsAtom(environmentId));
  const chiefThread = useChiefThread();
  const serverConfigs = useServerConfigs();
  const noteQuery = composerTrigger?.kind === "path" ? composerTrigger.query.trim() : "";
  const noteSearchWord = composerNoteSearchWord(noteQuery);
  // The last settled word keeps the menu's notes on screen while the next keystrokes are typed.
  const debouncedNoteSearchWord = useDebouncedValue(noteSearchWord, 180);
  const noteListTargets =
    isPathTrigger &&
    serverConfigs.get(environmentId)?.environment.capabilities.issues === true &&
    activeProjectId !== null
      ? [
          {
            environmentId,
            input: composerNoteListInput(
              activeProjectId,
              noteSearchWord === "" ? "" : debouncedNoteSearchWord,
            ),
          },
        ]
      : EMPTY_NOTE_LIST_TARGETS;
  const noteList = useIssueList(noteListTargets);
  const noteListPending =
    noteListTargets.length > 0 && noteList.isPending && noteList.answers.length === 0;
  const noteWordPending =
    noteListTargets.length > 0 &&
    noteSearchWord !== "" &&
    noteSearchWord !== debouncedNoteSearchWord;
  const workspaceEntries = useComposerPathSearch(
    {
      environmentId,
      cwd: isPathTrigger ? gitCwd : null,
      query: isPathTrigger ? pathTriggerQuery : null,
    },
    messages,
  );

  const pullRequestListTargets =
    composerTriggerKind !== "pull-request" ||
    pullRequestProjectId === null ||
    (pullRequestTextQuery !== null && settledPullRequestTextQuery === null)
      ? EMPTY_PULL_REQUEST_LIST_TARGETS
      : [
          {
            environmentId,
            input: {
              state: "all" as const,
              projectId: pullRequestProjectId,
              limit: COMPOSER_PULL_REQUEST_LIST_LIMIT,
              ...(settledPullRequestTextQuery === null
                ? {}
                : { query: settledPullRequestTextQuery }),
            },
          },
        ];
  const pullRequestLookup = usePullRequestList(pullRequestListTargets);
  const pullRequestTriggerNumber = (() => {
    if (composerTrigger?.kind !== "pull-request" || composerTrigger.query.length === 0) {
      return null;
    }
    const number = Number(composerTrigger.query);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  })();
  const debouncedPullRequestNumber = useDebouncedValue(pullRequestTriggerNumber, 180);
  const settledPullRequestNumber =
    pullRequestTriggerNumber === debouncedPullRequestNumber ? pullRequestTriggerNumber : null;
  const recentHasExactPullRequest =
    settledPullRequestNumber !== null &&
    pullRequestLookup.data?.entries.some(
      (entry) =>
        entry.projectId === pullRequestProjectId &&
        entry.repository.trim().toLowerCase() === pullRequestRepository?.trim().toLowerCase() &&
        entry.number === settledPullRequestNumber,
    ) === true;
  const exactPullRequestLookup = useEnvironmentQuery(
    settledPullRequestNumber === null ||
      pullRequestProjectId === null ||
      pullRequestRepository === null ||
      recentHasExactPullRequest
      ? null
      : pullRequestEnvironment.detail({
          environmentId,
          input: {
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            number: settledPullRequestNumber,
          },
        }),
  );

  const linkedPullRequests =
    pullRequestProjectId === null
      ? []
      : composerPullRequestsFromLinks(threadPullRequests ?? [], pullRequestProjectId);

  const mentionableEnvironments = environmentIdentities.map((identity) => ({
    ...identity,
    machine: environmentMachines.get(identity.environmentId) ?? ("server" as const),
  }));

  // Empty-query menus stay as they are, so nothing is asked of Slack before a name is typed.
  const slackMentionables = useSlackMentionables(pathTriggerQuery === "" ? null : environmentId);
  const matchSlack = (kind: SlackMentionable["kind"]) =>
    matchSlackMentionables(slackMentionables, kind, pathTriggerQuery).map((mentionable) => ({
      id: `slack:${mentionable.id}`,
      type: "slack" as const,
      mentionable,
      label: kind === "channel" ? `#${mentionable.name}` : mentionable.name,
      description: gt`Slack`,
    }));

  const matchChief = (query: string) =>
    // An answer to an agent's question is not a message, so Chief could not get a copy of it.
    questionAttachmentTarget !== null
      ? null
      : matchComposerChiefItem(
          { chief: chiefThread, environmentId, linkedEnvironments, activeThreadId, query },
          messages,
        );
  const taggableChief = matchChief("chief")?.thread ?? null;

  const results = ((): ComposerCommandItem[] => {
    if (!composerTrigger) return [];
    if (composerTrigger.kind === "path") {
      const chief = matchChief(pathTriggerQuery);
      if (noteQuery === "" && noteListPending) return [];
      const notes =
        noteList.error === null && noteList.answers.length > 0
          ? matchComposerNoteItems({
              entries: noteList.answers.flatMap(([, result]) => result.entries),
              environmentId,
              query: noteQuery,
              now: new Date(`${nowMinute}:00Z`),
            })
          : [];
      return [
        ...(chief === null ? [] : [chief]),
        ...matchComposerThreadItems(
          {
            shells: environmentThreadShells,
            environmentId,
            linkedEnvironments,
            excludeThreadId: activeThreadId,
            query: pathTriggerQuery,
            now,
            threadOpens,
          },
          messages,
        ).filter(
          ({ thread }) =>
            chief?.thread.threadId !== thread.threadId ||
            chief.thread.environmentId !== thread.environmentId,
        ),
        ...matchSlack("person"),
        ...matchSlack("channel"),
        // An answer to an agent's question carries thread links, not machines.
        ...(questionAttachmentTarget === null && offersMachines
          ? matchComposerEnvironmentItems(
              {
                environments: mentionableEnvironments,
                linkedEnvironments,
                environmentId,
                query: pathTriggerQuery,
              },
              messages,
            ).map((item) => ({
              ...item,
              description: messages(ENVIRONMENT_MACHINE_KIND_LABELS[item.machine]),
            }))
          : []),
        ...notes,
        ...matchComposerModelItems({
          instanceEntries: modelMentions.instanceEntries,
          modelOptionsByInstance: modelMentions.modelOptionsByInstance,
          query: pathTriggerQuery,
        }),
        ...matchComposerProjectItems({
          projects,
          environmentId,
          query: pathTriggerQuery,
        }).map((item) => ({
          ...item,
          pathKind: "directory" as const,
          searchTarget: { environmentId, cwd: gitCwd, query: pathTriggerQuery.trim() },
        })),
        ...workspaceEntries.entries.map((entry) => ({
          id: `path:${entry.kind}:${entry.path}`,
          type: "path" as const,
          path: projectPanelPath(entry.path),
          pathKind: entry.kind,
          searchTarget: workspaceEntries.searchedTarget,
          label: basenameOfPath(entry.path).normalize("NFC"),
          description: entry.path
            .slice(0, Math.max(0, entry.path.lastIndexOf("/")))
            .normalize("NFC"),
        })),
      ];
    }
    if (composerTrigger.kind === "slash-command") {
      const builtInSlashCommandItems = [
        {
          id: "slash:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: messages(MODEL_COMMAND_DESCRIPTION),
        },
        {
          id: "slash:wrapped",
          type: "slash-command",
          command: "wrapped",
          label: "/wrapped",
          description: messages(WRAPPED_COMMAND_DESCRIPTION),
        },
        ...(secretAvailable
          ? ([
              {
                id: "slash:secret",
                type: "slash-command",
                command: "secret",
                label: "/secret",
                description: messages(SECRET_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(sideChatAvailable
          ? ([
              {
                id: "slash:side",
                type: "slash-command",
                command: "side",
                label: "/side",
                description: sideChatDisabledReason ?? messages(SIDE_COMMAND_DESCRIPTION),
              },
              {
                id: "slash:btw",
                type: "slash-command",
                command: "btw",
                label: "/btw",
                description: sideChatDisabledReason ?? messages(BTW_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(forkAvailable
          ? ([
              {
                id: "slash:fork",
                type: "slash-command",
                command: "fork",
                label: "/fork",
                description: messages(FORK_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(freshSessionAvailable
          ? ([
              {
                id: "slash:clear",
                type: "slash-command",
                command: "clear",
                label: "/clear",
                description: messages(CLEAR_COMMAND_DESCRIPTION),
              },
            ] as const)
          : []),
        ...(handoffAvailable
          ? ([
              {
                id: "slash:handoff",
                type: "slash-command",
                command: "handoff",
                label: "/handoff",
                description: gt`Hand this work off to a fresh thread`,
              },
            ] as const)
          : []),
        {
          id: "slash:note",
          type: "slash-command",
          command: "note",
          label: "/note",
          description: messages(NOTE_COMMAND_DESCRIPTION),
        },
        {
          id: "slash:flag",
          type: "slash-command",
          command: "flag",
          label: "/flag",
          description: messages(FLAG_COMMAND_DESCRIPTION),
        },
      ] satisfies ReadonlyArray<Extract<ComposerCommandItem, { type: "slash-command" }>>;
      const slashMenuSkills = getProviderSkillsForSlashMenu(
        selectedProviderSkills,
        showSkillsInSlashMenu,
      );
      const providerSlashCommandItems = getProviderSlashCommandsForSlashMenu(
        selectedProviderSlashCommands,
        selectedProviderSkills,
        selectedProvider,
        showSkillsInSlashMenu,
      ).map((command) => ({
        id: `provider-slash-command:${selectedProvider}:${command.name}`,
        type: "provider-slash-command" as const,
        provider: selectedProvider,
        command,
        label: `/${command.name}`,
        description: command.description ?? command.input?.hint ?? gt`Run provider command`,
      }));
      const query = composerTrigger.query.trim().toLowerCase();
      const skillItems = slashMenuSkills.map((skill) => ({
        id: `skill:${selectedProvider}:${skill.name}`,
        type: "skill" as const,
        provider: selectedProvider,
        skill,
        label: `/skill:${skill.name}`,
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope ? gt`${{ scope: skill.scope }} skill` : ""),
      }));
      // T3's `/clear` replaces the provider's, which would clear a session T3 still treats as live.
      const visibleProviderSlashCommandItems = providerSlashCommandItems.filter(
        (item) =>
          (item.command.name !== "compact" || compactSlashCommandAvailable) &&
          item.command.name !== "fork" &&
          // Sending these saves a note, so a provider's command of the same name cannot run.
          item.command.name !== "note" &&
          item.command.name !== "flag" &&
          (item.command.name !== "clear" || !freshSessionAvailable) &&
          (item.command.name !== "handoff" || !handoffAvailable),
      );
      const slashCommandItems = slashCommandItemsForPromptPosition(
        [...builtInSlashCommandItems, ...visibleProviderSlashCommandItems, ...skillItems],
        slashCommandAtPromptStart,
      );
      return dedupeSlashMenuItems(searchSlashCommandItems(slashCommandItems, query));
    }
    if (composerTrigger.kind === "skill") {
      return searchProviderSkills(selectedProviderSkills, composerTrigger.query).map((skill) => ({
        id: `skill:${selectedProvider}:${skill.name}`,
        type: "skill" as const,
        provider: selectedProvider,
        skill,
        label: formatProviderSkillDisplayName(skill),
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope ? gt`${{ scope: skill.scope }} skill` : gt`Run provider skill`),
      }));
    }
    if (
      composerTrigger.kind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null
    ) {
      const exactPullRequest =
        exactPullRequestLookup.data?.number === pullRequestTriggerNumber
          ? [
              {
                ...exactPullRequestLookup.data,
                // Only the host: the URL's full repository path would not match the project's selector.
                host: legacyThreadPullRequestKey(exactPullRequestLookup.data).host,
              },
            ]
          : [];
      const matches = /^\d*$/u.test(composerTrigger.query)
        ? filterComposerPullRequestMatches({
            keyOf: threadPullRequestKeyOf,
            entries: [...exactPullRequest, ...(pullRequestLookup.data?.entries ?? [])],
            linked: linkedPullRequests,
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            query: composerTrigger.query,
            limit: COMPOSER_PULL_REQUEST_RESULT_LIMIT,
          })
        : withLinkedComposerPullRequestsFirst({
            keyOf: threadPullRequestKeyOf,
            matches: rankPullRequestMatches(
              (pullRequestLookup.data?.entries ?? []).filter((entry) => {
                if (
                  entry.projectId !== pullRequestProjectId ||
                  entry.repository.trim().toLowerCase() !==
                    pullRequestRepository.trim().toLowerCase()
                ) {
                  return false;
                }
                const provider = pullRequestLookup.data?.providers.find(
                  (candidate) => candidate.host === entry.host,
                );
                return (
                  provider?.searchesOnHost === true ||
                  matchesPullRequestQuery(entry, composerTrigger.query)
                );
              }),
              composerTrigger.query,
            ),
            linked: linkedPullRequests,
            query: composerTrigger.query,
            limit: COMPOSER_PULL_REQUEST_RESULT_LIMIT,
          });
      return matches.map((pullRequest) => ({
        id: `pull-request:${pullRequest.projectId}:${threadPullRequestKeyOf(pullRequest)}`,
        type: "pull-request",
        pullRequest: {
          number: pullRequest.number,
          title: pullRequest.title,
          url: pullRequest.url,
          headBranch: pullRequest.headBranch,
          baseBranch: pullRequest.baseBranch,
          state: pullRequest.state,
          isDraft: pullRequest.isDraft,
        },
        label: `#${pullRequest.number}`,
        description:
          pullRequest.repository.trim().toLowerCase() === pullRequestRepository.trim().toLowerCase()
            ? pullRequest.title
            : `${pullRequest.repository} · ${pullRequest.title}`,
      }));
    }
    return [];
  })();
  const settled = settleComposerSearch({
    trigger: composerTrigger,
    results,
    isPending:
      workspaceEntries.isPending || isThreadSearchPending || noteListPending || noteWordPending,
  });
  // A note matches its title's words in any order, which the shared name check would drop.
  const notesPastSpace =
    composerTrigger?.kind === "path" &&
    /\s/u.test(composerTrigger.query) &&
    results.some((item) => item.type === "note");
  const items = notesPastSpace
    ? results.filter((item) => item.type === "note" || settled.items.includes(item))
    : settled.items;
  const settledTrigger = notesPastSpace ? (settled.trigger ?? composerTrigger) : settled.trigger;
  const isLoading =
    (isPathTrigger && workspaceEntries.isPending) ||
    noteListPending ||
    noteWordPending ||
    ((composerTriggerKind === "skill" || composerTriggerKind === "slash-command") &&
      workspaceSkillsScanning) ||
    (composerTriggerKind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null &&
      (pullRequestLookup.isPending ||
        pullRequestTextQuery !== debouncedPullRequestTextQuery ||
        pullRequestTriggerNumber !== debouncedPullRequestNumber ||
        exactPullRequestLookup.isPending));
  const emptyState = (() => {
    if (composerTriggerKind === "skill") {
      return gt`No skills found. Try / to browse provider commands.`;
    }
    if (composerTriggerKind === "pull-request") {
      if (pullRequestProjectId === null || pullRequestRepository === null) {
        return gt`Pull requests are not available for this project.`;
      }
      if (
        pullRequestLookup.error !== null ||
        pullRequestLookup.data?.errors.some((error) => error.projectId === pullRequestProjectId)
      ) {
        return gt`Pull requests could not be read for this project.`;
      }
      return composerTrigger?.query
        ? gt`No pull request matches ${{ query: composerTrigger.query }}.`
        : gt`No pull requests found in this repository.`;
    }
    return composerTriggerKind === "path"
      ? gt`No matching files or folders.`
      : gt`No matching command.`;
  })();

  return { items, settledTrigger, isLoading, emptyState, taggableChief };
}
