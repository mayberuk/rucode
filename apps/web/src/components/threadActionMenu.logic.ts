import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import type { ThreadGroup, OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { mSource, msg, plural } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorFeed } from "./coordinator/coordinatorView.logic";


export type CoordinatorMenuId = "coordinate-thread" | "stop-coordinating";

export type ThreadActionMenuId =
  | "find"
  | "recap"
  | "popout"
  | "new-thread-on-branch"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "dismiss-question"
  | GroupMenuId
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "organize"
  | "hand-off"
  | "share-guest"
  | "continue-in-terminal"
  | "move-workspace"
  | "continue-elsewhere"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete"
  | "send-instruction"
  | CoordinatorMenuId
  | ChiefMenuId;

export type ChiefMenuId = "make-chief" | "change-chief" | "switch-off-chief";

/** `group` opens the dialog. `group:<id>` joins that group. `groups` is the submenu itself. */
export type GroupMenuId = "groups" | "group" | `group:${string}` | "ungroup";

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg({ context: "copy the file path" })`Path`),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  /** Where the thread stands with its server's coordinator. Null or unavailable offers no coordinator items; unavailable also hides Make this Chief. */
  readonly coordinator?: {
    readonly isCoordinated: boolean;
    readonly isCoordinator: boolean;
    readonly available: boolean;
  } | null;
  /** Null without the settings permission, which offers neither Chief item. */
  readonly chief?: {
    readonly isChief: boolean;
    readonly isOn: boolean;
    /** Switching Chief off is a different permission from choosing its chat. */
    readonly canSwitchOff?: boolean;
    readonly isTopLevel: boolean;
    readonly isClaude: boolean;
  } | null;
  /** Settle, snooze and their undo stay available until the host denies the operate scope. */
  readonly canTriage?: boolean;
  readonly canFind?: boolean;
  /** Absent where no chat view can show a recap; false while the thread has no messages to recap. */
  readonly canRecap?: boolean;
  /** Labs pop-out windows are on, or the thread has a window to return from. */
  readonly canPopout?: boolean;
  readonly isPoppedOut?: boolean;
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly grouped?: boolean;
  /** The groups this thread can join. */
  readonly groups?: ReadonlyArray<ThreadGroup>;
  readonly branch: string | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  /** Recorded questions the thread waits on. A provider's own answer box is not one. */
  readonly dismissibleQuestionCount: number;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  /** The server marks unread against the latest run's completion, so in-flight runs cannot be. */
  readonly hasCompletedRun: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** The thread's machine offers links, this client may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  readonly canMoveWorkspace?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Set for Claude threads only. Translated here because native menus show labels as given. */
  readonly continueInTerminal?: { readonly label: string; readonly disabled: boolean } | null;
  /** Only for the open thread's menu: elsewhere these shortcuts would act on another thread. */
  readonly shortcutLabel?: (command: KeybindingCommand) => string | null;
}

const COORDINATOR_MENU_IDS: ReadonlySet<string> = new Set<CoordinatorMenuId>([
  "coordinate-thread",
  "stop-coordinating",
]);

const COORDINATOR_THREAD_REFUSED: ReadonlySet<ThreadActionMenuId> = new Set([
  "archive",
  "delete",
  "settle",
  "move-workspace",
  "turn-into-project",
  "continue-elsewhere",
]);

export const isCoordinatorMenuId = (id: string): id is CoordinatorMenuId =>
  COORDINATOR_MENU_IDS.has(id);

/** Null without a coordinator; `available` is false while the feed cannot say how it stands. */
export function coordinatorMenuState(
  feed: CoordinatorFeed,
  threadId: ThreadId,
): NonNullable<ThreadActionMenuState["coordinator"]> | null {
  if (feed.kind === "unavailable" && feed.reason !== "no-permission") return null;
  if (feed.kind !== "live") return { isCoordinated: false, isCoordinator: false, available: false };
  const { coordinatorThreadId, threads } = feed.snapshot;
  if (coordinatorThreadId === null) return null;
  return {
    isCoordinated: threads.some(
      (record) => record.threadId === threadId && record.link.releasedAt === null,
    ),
    isCoordinator: coordinatorThreadId === threadId,
    available: true,
  };
}

function buildCoordinatorMenuItems(
  coordinator: NonNullable<ThreadActionMenuState["coordinator"]>,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!coordinator.available || coordinator.isCoordinator) return [];
  return [
    coordinator.isCoordinated
      ? {
          id: "stop-coordinating",
          label: resolve(
            msg({ context: "the coordinator stops overseeing this thread" })`Stop coordinating`,
          ),
          icon: "orbit",
        }
      : {
          id: "coordinate-thread",
          label: resolve(
            msg({ context: "ask the coordinator to oversee this thread" })`Coordinate this`,
          ),
          icon: "orbit",
        },
  ];
}

/** A subagent, side chat or agent-started thread sits under another one; a fork stands on its own. */
export function isTopLevelThread(
  lineage: Pick<
    OrchestrationV2ThreadShell["lineage"],
    "parentThreadId" | "relationshipToParent" | "sideChat"
  >,
): boolean {
  if (lineage.relationshipToParent === "subagent" || lineage.sideChat === true) return false;
  return lineage.relationshipToParent !== null || lineage.parentThreadId == null;
}

/** The one rule for which chats are offered as Chief. */
export function canBecomeChief(
  chief: { readonly isTopLevel: boolean; readonly isClaude: boolean },
  coordinator: ThreadActionMenuState["coordinator"],
): boolean {
  // An answer is recorded by quoting it from the chat's Claude transcript, so one posted on another
  // agent's thread, the coordinator's or an overseen one cannot be recorded.
  if (!chief.isTopLevel || !chief.isClaude) return false;
  return (
    !coordinator ||
    (coordinator.available && !coordinator.isCoordinator && !coordinator.isCoordinated)
  );
}

function buildChiefMenuItems(
  state: Pick<ThreadActionMenuState, "chief" | "coordinator">,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const { chief, coordinator } = state;
  if (!chief) return [];
  if (chief.isChief) {
    return [
      { id: "change-chief", label: resolve(msg("Use another chat")), icon: "refresh-cw" },
      ...(chief.isOn && chief.canSwitchOff !== false
        ? [
            {
              id: "switch-off-chief" as const,
              label: resolve(msg("Switch off Chief")),
              icon: "pin-off",
            },
          ]
        : []),
    ];
  }
  if (!canBecomeChief(chief, coordinator)) return [];
  return [{ id: "make-chief", label: resolve(msg("Make this Chief")), icon: "message-square" }];
}

/**
 * The sidebar row menu leaves out header-only actions such as Find and Auto-settle. Group choices
 * open the group dialog, which lists the groups itself.
 */
export type SidebarThreadMenuState = Omit<
  ThreadActionMenuState,
  "canFind" | "autoSettleEnabled" | "groups" | "supports"
> & {
  readonly supports: Omit<ThreadActionMenuState["supports"], "autoSettleOptOut">;
  /** Delete asks first only while the confirm setting is on, so only then does it read Delete…. */
  readonly confirmsDelete: boolean;
};

/**
 * Local navigation, read markers, and copying remain available to read-only clients. Organize and
 * Hand off are only submenus; their children decide.
 */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "organize",
    "hand-off",
    "popout",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
    // These write a server setting, which has its own permission.
    "make-chief",
    "change-chief",
    "switch-off-chief",
  ].includes(action);
}

/**
 * A stopped run and a scheduled check that said nothing have no result of their own to mark
 * unread, so the menus leave the action out after one.
 */
export function canMarkLatestRunUnread(
  run: { readonly status: string; readonly completedAt?: string | null } | null | undefined,
  source?: { readonly latestRunQuiet?: boolean | undefined } | undefined,
): boolean {
  return (
    run?.completedAt != null &&
    run.status !== "interrupted" &&
    run.status !== "cancelled" &&
    source?.latestRunQuiet !== true
  );
}

export function isThreadTriageAction(action: string): boolean {
  return (
    action === "settle" ||
    action === "unsettle" ||
    action === "snooze" ||
    action === "unsnooze" ||
    action.startsWith("snooze:")
  );
}

/** What leads the thread's own actions on every surface, each item behind its own permission. */
function buildOperatorMenuItems(
  state: Pick<ThreadActionMenuState, "canOperate" | "coordinator" | "chief">,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const operate: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = state.canOperate
    ? [
        {
          id: "send-instruction",
          label: resolve(
            msg({ context: "dispatch operator instruction to this thread" })`Send instruction…`,
          ),
        },
        ...(state.coordinator ? buildCoordinatorMenuItems(state.coordinator, resolve) : []),
      ]
    : [];
  return [...operate, ...buildChiefMenuItems(state, resolve)];
}

/** The server refuses some actions on a coordinator's thread; only Remove in Settings puts it away. */
function offeredTo(
  state: Pick<ThreadActionMenuState, "coordinator">,
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return state.coordinator?.isCoordinator
    ? items.filter((item) => !COORDINATOR_THREAD_REFUSED.has(item.id))
    : items;
}

function dismissQuestionItem(count: number, resolve: MessageResolver) {
  return {
    id: "dismiss-question" as const,
    label: resolve(
      msg`${plural({ count }, { one: "Dismiss question", other: "Dismiss questions" })}`,
    ),
  };
}

/** Lists the groups to join. With none to join, the entry opens the dialog for a new group. */
export function buildGroupMenuItems(
  state: {
    readonly grouped: boolean;
    readonly groups: ReadonlyArray<ThreadGroup>;
    readonly disabled?: boolean;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<GroupMenuId>> {
  const { grouped, groups } = state;
  const lock = state.disabled ? { disabled: true } : {};
  return [
    groups.length === 0
      ? {
          id: "group",
          label: grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          icon: "list-tree",
          ...lock,
        }
      : {
          id: "groups",
          label: grouped ? resolve(msg("Move to group")) : resolve(msg("Add to group")),
          icon: "list-tree",
          ...lock,
          children: [
            ...groups.map((group) => ({
              id: `group:${group.id}` as const,
              label: group.name,
              ...lock,
            })),
            { id: "group", label: resolve(msg("New group…")), separatorBefore: true, ...lock },
          ],
        },
    ...(grouped
      ? [
          {
            id: "ungroup" as const,
            label: resolve(msg("Remove from group")),
            icon: "ungroup",
            ...lock,
          },
        ]
      : []),
  ];
}

/** Thread actions whose keyboard shortcut runs the same action on the open thread. */
export const THREAD_ACTION_SHORTCUTS: Partial<Record<ThreadActionMenuId, KeybindingCommand>> = {
  recap: "thread.recap",
  popout: "thread.popout",
  settle: "thread.settle",
  unsettle: "thread.settle",
  pin: "thread.pin",
  unpin: "thread.pin",
  "regenerate-title": "thread.regenerateTitle",
};

function withShortcutDetails(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  shortcutLabel: ThreadActionMenuState["shortcutLabel"],
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!shortcutLabel) return items;
  return items.map((item) => {
    const command = THREAD_ACTION_SHORTCUTS[item.id];
    const label = command ? shortcutLabel(command) : null;
    return label ? { ...item, detail: label } : item;
  });
}

function snoozeChildren(
  presets: ReadonlyArray<SnoozePreset>,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}` as const,
      label: preset.label,
      detail: preset.whenLabel,
    })),
    {
      id: "snooze:custom" as const,
      label: resolve(msg("Custom…")),
      separatorBefore: presets.length > 0,
    },
  ];
}

/** Thread identifiers first, then workspace details. */
function copyChildren(
  branch: string | null,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
    ...(branch
      ? [
          {
            id: "copy-branch" as const,
            label: resolve(msg({ context: "copy the git branch name" })`Branch`),
            icon: "git-branch",
            separatorBefore: true,
          },
        ]
      : []),
    {
      id: "copy-path",
      label: resolve(msg({ context: "copy the file path" })`Path`),
      icon: "folder",
      separatorBefore: !branch,
    },
  ];
}

/** Joins groups of items with a separator before each group after the first non-empty one. */
export function joinMenuGroups<T extends string>(
  groups: ReadonlyArray<ReadonlyArray<ContextMenuItem<T>>>,
): ReadonlyArray<ContextMenuItem<T>> {
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) =>
      group.map((item, itemIndex) =>
        index > 0 && itemIndex === 0 ? { ...item, separatorBefore: true } : item,
      ),
    );
}

/** A submenu, or its only entry shown directly so a single choice needs no extra step. */
function submenuOrSingle(
  item: ContextMenuItem<ThreadActionMenuId>,
  children: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (children.length <= 1) return children;
  return [{ ...item, children }];
}

/** Without the operate scope, disable what needs it. A submenu is disabled when all its entries are. */
function lockForReadOnly(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  canTriage: boolean,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return items.map((item) => {
    const locked =
      threadActionRequiresOperate(item.id) && !(canTriage && isThreadTriageAction(item.id));
    if (locked) {
      return {
        ...item,
        disabled: true,
        ...(item.children
          ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
          : {}),
      };
    }
    if (!item.children) return item;
    const children = lockForReadOnly(item.children, canTriage);
    return children.every((child) => child.disabled)
      ? { ...item, disabled: true, children }
      : { ...item, children };
  });
}

<<<<<<< ours
/**
 * The sidebar row menu: text only, in five groups (operator items, status, edit and organize,
 * transfer and copy, remove). Header-only actions such as New thread on branch and Auto-settle stay in the thread
 * header and command palette, and project settings and filters stay in the project controls.
 */
||||||| base
/**
 * The sidebar row menu: text only, in four groups (status, edit and organize, transfer and copy,
 * remove). Header-only actions such as New thread on branch and Auto-settle stay in the thread
 * header and command palette, and project settings and filters stay in the project controls.
 */
=======
function newThreadOnBranchItem(branch: string, resolve: MessageResolver) {
  return {
    id: "new-thread-on-branch" as const,
    label: resolve(msg`New thread on ${{ branch }}`),
  };
}

/** The sidebar row menu uses text only. Project settings and filters live in the project controls. */
>>>>>>> theirs
export function buildSidebarThreadMenuItems(
  state: SidebarThreadMenuState,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const status: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? {
                id: "unpin" as const,
                label: resolve(msg({ context: "verb, unpin the thread" })`Unpin`),
              }
            : { id: "pin" as const, label: resolve(msg({ context: "verb, pin the thread" })`Pin`) },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? {
                id: "unsnooze" as const,
                label: resolve(msg({ context: "verb, wake a snoozed thread" })`Wake`),
              }
            : {
                id: "snooze" as const,
                label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                disabled: !state.canSnoozeNow,
                children: snoozeChildren(state.snoozePresets, resolve),
              },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg({ context: "verb, un-settle the thread" })`Un-settle`),
              }
            : {
                id: "settle" as const,
                label: resolve(msg({ context: "verb, settle the thread" })`Settle`),
              },
        ]
      : []),
    ...(state.dismissibleQuestionCount > 0
      ? [dismissQuestionItem(state.dismissibleQuestionCount, resolve)]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")) }]
      : []),
  ];
  const organize: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.grouped !== undefined
      ? [
          {
            id: "group" as const,
            label: state.grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          },
          ...(state.grouped
            ? [{ id: "ungroup" as const, label: resolve(msg("Remove from group")) }]
            : []),
        ]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            disabled: state.isRunning,
          },
        ]
      : []),
  ];
  const handOff: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest…")) }]
      : []),
  ];
  const groupedItems = joinMenuGroups([
    buildOperatorMenuItems(state, resolve).map(({ icon: _icon, ...item }) => item),
    offeredTo(state, status),
    [
      {
        id: "rename",
        label: resolve(msg("Rename…")),
        disabled: state.canRename === false,
      },
      ...(state.supports.titleRegeneration
        ? [
            {
              id: "regenerate-title" as const,
              label: state.isRegeneratingTitle
                ? resolve(msg("Regenerating…"))
                : resolve(msg("Regenerate title")),
              disabled: state.isRegeneratingTitle,
            },
          ]
        : []),
      ...submenuOrSingle(
        {
          id: "organize",
          label: resolve(msg({ context: "submenu, organize the thread" })`Organize`),
        },
        offeredTo(state, organize),
      ),
    ],
    [
      ...(state.branch ? [newThreadOnBranchItem(state.branch, resolve)] : []),
      ...(state.canPopout
        ? [
            {
              id: "popout" as const,
              label: state.isPoppedOut
                ? resolve(msg("Return to main window"))
                : resolve(msg("Pop out into window")),
            },
          ]
        : []),
      ...submenuOrSingle(
        {
          id: "hand-off",
          label: resolve(msg({ context: "submenu, move or share the thread" })`Hand off`),
        },
        offeredTo(state, handOff),
      ),
      { id: "copy-thread", label: resolve(msg("Copy link")) },
      {
        id: "copy",
        label: resolve(msg({ context: "submenu of other things to copy" })`Copy other`),
        children: copyChildren(state.branch, resolve).map(({ icon: _icon, ...child }) => child),
      },
    ],
    offeredTo(state, [
      {
        id: "archive",
        label: resolve(msg({ context: "verb, archive the thread" })`Archive`),
        disabled: state.isRunning,
      },
      {
        id: "delete",
        label: state.confirmsDelete
          ? resolve(msg({ context: "verb, delete the thread" })`Delete…`)
          : resolve(msg({ context: "verb, delete the thread" })`Delete`),
        destructive: true,
      },
    ]),
  ]);
  const items = withShortcutDetails(groupedItems, state.shortcutLabel);
  return state.canOperate ? items : lockForReadOnly(items, state.canTriage === true);
}

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const menuItems: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    // The way back leads a popped-out thread's menu.
    ...(state.canPopout && state.isPoppedOut
      ? [
          {
            id: "popout" as const,
            label: resolve(msg("Return to main window")),
            icon: "square-arrow-down-left",
          },
        ]
      : []),
    ...(state.canFind
      ? [{ id: "find" as const, label: resolve(msg("Find in thread")), icon: "text-search" }]
      : []),
    ...(state.canRecap !== undefined
      ? [
          {
            id: "recap" as const,
            label: resolve(msg({ context: "verb, writes a short summary of the thread" })`Recap`),
            icon: "scroll-text",
            disabled: !state.canRecap,
          },
        ]
      : []),
    ...(state.canPopout && !state.isPoppedOut
      ? [
          {
            id: "popout" as const,
            label: resolve(msg("Pop out into window")),
            icon: "square-arrow-out-up-right",
          },
        ]
      : []),
    ...(state.branch
      ? [{ ...newThreadOnBranchItem(state.branch, resolve), icon: "message-square-plus" }]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin" as const, label: resolve(msg("Unpin thread")), icon: "pin-off" }
            : { id: "pin" as const, label: resolve(msg("Pin thread")), icon: "pin" },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg("Un-settle thread")),
                icon: "circle-check",
              }
            : { id: "settle" as const, label: resolve(msg("Settle thread")), icon: "circle-check" },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze" as const, label: resolve(msg("Wake thread")), icon: "clock" }
            : {
                id: "snooze" as const,
                label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                icon: "clock",
                disabled: !state.canSnoozeNow,
                children: snoozeChildren(state.snoozePresets, resolve),
              },
        ]
      : []),
    ...(state.dismissibleQuestionCount > 0
      ? [
          {
            ...dismissQuestionItem(state.dismissibleQuestionCount, resolve),
            icon: "message-square",
          },
        ]
      : []),
    ...(state.grouped !== undefined
      ? buildGroupMenuItems({ grouped: state.grouped, groups: state.groups ?? [] }, resolve)
      : []),
    {
      id: "rename",
      label: resolve(msg("Rename thread")),
      icon: "pencil",
      disabled: state.canRename === false,
      separatorBefore: true,
    },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle
              ? resolve(msg("Regenerating…"))
              : resolve(msg("Regenerate title")),
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")), icon: "mail-open" }]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest")), icon: "user-plus" }]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            icon: "folder",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            icon: "monitor-up",
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.continueInTerminal
      ? [
          {
            id: "continue-in-terminal" as const,
            label: state.continueInTerminal.label,
            icon: "square-terminal",
            disabled: state.continueInTerminal.disabled,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            icon: "folder-plus",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: resolve(msg("Auto-settle behavior")),
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: resolve(msg({ context: "auto-settle never" })`Never`),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    {
      id: "copy-thread",
      label: resolve(msg("Copy link")),
      icon: "message-square",
      separatorBefore: true,
    },
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of other things to copy" })`Copy other`),
      icon: "copy",
      children: copyChildren(state.branch, resolve),
    },
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
    {
      id: "archive",
      label: resolve(msg("Archive thread")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg({ context: "verb, delete the thread" })`Delete`),
      destructive: true,
      icon: "trash",
    },
  ];
  const offered = offeredTo(state, menuItems);
  const [first, ...rest] = offered;
  const operatorItems = buildOperatorMenuItems(state, resolve);
  const items = withShortcutDetails(
    operatorItems.length > 0 && first !== undefined
      ? [...operatorItems, { ...first, separatorBefore: true }, ...rest]
      : offered,
    state.shortcutLabel,
  );
  return state.canOperate ? items : lockForReadOnly(items, state.canTriage === true);
}
