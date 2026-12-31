import type {
  PendingInboxAnswer,
  PendingInboxItem,
  PendingInboxQuestion,
} from "@t3tools/contracts/pendingRequestInbox";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
  type PendingUserInputQuestion,
} from "@t3tools/client-runtime/state/pending-user-input";
import * as DateTime from "effect/DateTime";

export type PanelLook = "morning" | "dusk" | "system";

export interface PanelParams {
  readonly token: string | null;
  readonly look: PanelLook;
  readonly scale: number;
}

const DEFAULT_SCALE = 1.5;
const MIN_SCALE = 1;
const MAX_SCALE = 2;

/** The token comes from the fragment, which never reaches a request line or a Referer. */
export function parsePanelParams(url: URL): PanelParams {
  const token = new URLSearchParams(url.hash.slice(1)).get("token");
  const rawLook = url.searchParams.get("look");
  const rawScale = url.searchParams.get("scale")?.trim() ?? "";
  const scale = rawScale === "" ? Number.NaN : Number(rawScale);
  return {
    token: token === null || token === "" ? null : token,
    look: rawLook === null ? "system" : rawLook === "dusk" ? "dusk" : "morning",
    scale: Number.isFinite(scale) ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale)) : DEFAULT_SCALE,
  };
}

export type PanelCardMode = "answer-in-rucode" | "approval" | "one-tap" | "select-and-send";

export function cardMode(item: PendingInboxItem): PanelCardMode {
  if (!item.answerable) return "answer-in-rucode";
  const { prompt } = item;
  if (prompt.type === "approval") return "approval";
  const [only] = prompt.questions;
  return prompt.questions.length === 1 && only && !only.multiSelect ? "one-tap" : "select-and-send";
}

export type PanelDraft = Readonly<Record<string, PendingUserInputDraftAnswer>>;

// The panel offers no text field, and the answer endpoint refuses anything but option values.
function answerShape(question: PendingInboxQuestion): PendingUserInputQuestion {
  return {
    id: question.id,
    options: question.options.map((option) => ({ label: option.label, value: option.value })),
    multiSelect: question.multiSelect,
    allowCustomAnswer: false,
    required: true,
  };
}

export function toggleOption(
  draft: PanelDraft,
  question: PendingInboxQuestion,
  optionValue: string,
): PanelDraft {
  return {
    ...draft,
    [question.id]: togglePendingUserInputOptionSelection(
      answerShape(question),
      draft[question.id],
      optionValue,
    ),
  };
}

export function isOptionSelected(
  draft: PanelDraft,
  question: PendingInboxQuestion,
  optionValue: string,
): boolean {
  return isPendingUserInputOptionSelected(answerShape(question), draft[question.id], optionValue);
}

/** The body to post, or null until every question has a selection. Approvals have no draft. */
export function buildAnswer(item: PendingInboxItem, draft: PanelDraft): PendingInboxAnswer | null {
  if (item.prompt.type !== "questions") return null;
  const answers = buildPendingUserInputAnswers(item.prompt.questions.map(answerShape), {
    ...draft,
  });
  return answers === null ? null : { type: "answers", answers };
}

export function canSend(item: PendingInboxItem, draft: PanelDraft): boolean {
  return buildAnswer(item, draft) !== null;
}

export function panelItemKey(item: Pick<PendingInboxItem, "threadId" | "requestId">): string {
  return `${item.threadId}\u0000${item.requestId}`;
}

export type PanelListResult =
  | { readonly kind: "items"; readonly items: ReadonlyArray<PendingInboxItem> }
  | { readonly kind: "revoked" }
  | { readonly kind: "unreachable" };

export type PanelAnswerOutcome =
  | "answered"
  | "alreadyAnswered"
  | "notAnswerable"
  | "revoked"
  | "unknown";

export type PanelDecision = Extract<PendingInboxAnswer, { type: "decision" }>["decision"];

const CONFIRMATION_HOLD_MS = 2_000;

export type PanelCardState =
  | { readonly status: "sending"; readonly decision: PanelDecision | null }
  | { readonly status: "notSent" }
  | { readonly status: "notAnswerable" }
  | {
      readonly status: "answered" | "answeredInRucode";
      readonly item: PendingInboxItem;
      /** A list already in flight when the answer settled may still include the request. */
      readonly shownAfterList: number;
      readonly keepUntil?: number;
      readonly decision?: PanelDecision;
    };

export interface PanelState {
  readonly view: "loading" | "items" | "revoked" | "unreachable";
  readonly items: ReadonlyArray<PendingInboxItem>;
  readonly appliedList: number;
  readonly cards: Readonly<Record<string, PanelCardState>>;
}

export const initialPanelState: PanelState = {
  view: "loading",
  items: [],
  appliedList: 0,
  cards: {},
};

export type PanelAction =
  | {
      readonly type: "listed";
      /** Lists are numbered as they start, so a slow older one never replaces a newer one. */
      readonly list: number;
      readonly result: PanelListResult;
      /** A request whose answer had an unknown outcome, settled by this list. */
      readonly checking: PendingInboxItem | null;
      readonly at?: number;
    }
  | {
      readonly type: "sending";
      readonly key: string;
      readonly decision: PanelDecision | null;
    }
  | {
      readonly type: "outcome";
      readonly item: PendingInboxItem;
      readonly outcome: Exclude<PanelAnswerOutcome, "unknown">;
      readonly lastStartedList: number;
      readonly at?: number;
    };

function byCreatedAt(left: PendingInboxItem, right: PendingInboxItem): number {
  return DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt);
}

function withCard(
  cards: PanelState["cards"],
  key: string,
  card: PanelCardState | null,
): PanelState["cards"] {
  const { [key]: _previous, ...rest } = cards;
  return card === null ? rest : { ...rest, [key]: card };
}

function applyList(
  state: PanelState,
  { list, result, at = Infinity }: Extract<PanelAction, { type: "listed" }>,
): PanelState {
  const items = result.kind === "items" ? result.items.toSorted(byCreatedAt) : state.items;
  const listedKeys = new Set(items.map(panelItemKey));
  const cards = Object.fromEntries(
    Object.entries(state.cards).filter(
      ([key, card]) =>
        result.kind !== "items" ||
        listedKeys.has(key) ||
        card.status === "sending" ||
        ((card.status === "answered" || card.status === "answeredInRucode") &&
          (card.shownAfterList >= list || at < (card.keepUntil ?? 0))),
    ),
  );
  return { view: result.kind, items, appliedList: list, cards };
}

function confirmation(
  state: PanelState,
  item: PendingInboxItem,
  status: "answered" | "answeredInRucode",
  shownAfterList: number,
  at: number | undefined,
): PanelCardState {
  const previous = state.cards[panelItemKey(item)];
  const decision = previous?.status === "sending" ? previous.decision : null;
  return {
    status,
    item,
    shownAfterList,
    ...(at === undefined ? {} : { keepUntil: at + CONFIRMATION_HOLD_MS }),
    ...(decision === null || status === "answeredInRucode" ? {} : { decision }),
  };
}

// Status only moves from pending to a terminal value, so a request missing from a list taken
// after the post has been answered, by this post or by someone else.
function settleUnknownOutcome(
  state: PanelState,
  item: PendingInboxItem,
  at: number | undefined,
): PanelState {
  const key = panelItemKey(item);
  const gone =
    state.view === "items" && !state.items.some((listed) => panelItemKey(listed) === key);
  return {
    ...state,
    cards: withCard(
      state.cards,
      key,
      gone ? confirmation(state, item, "answered", state.appliedList, at) : { status: "notSent" },
    ),
  };
}

export function panelReducer(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case "sending":
      return {
        ...state,
        cards: withCard(state.cards, action.key, { status: "sending", decision: action.decision }),
      };
    case "outcome": {
      const key = panelItemKey(action.item);
      const card: PanelCardState | null =
        action.outcome === "answered" || action.outcome === "alreadyAnswered"
          ? confirmation(
              state,
              action.item,
              action.outcome === "answered" ? "answered" : "answeredInRucode",
              action.lastStartedList,
              action.at,
            )
          : action.outcome === "notAnswerable"
            ? { status: "notAnswerable" }
            : null;
      return { ...state, cards: withCard(state.cards, key, card) };
    }
    case "listed": {
      const next = action.list > state.appliedList ? applyList(state, action) : state;
      return action.checking === null
        ? next
        : settleUnknownOutcome(next, action.checking, action.at);
    }
  }
}

/** The cards to draw: the listed requests plus answered ones kept until a later list. */
export function visibleItems(state: PanelState): ReadonlyArray<PendingInboxItem> {
  const listedKeys = new Set(state.items.map(panelItemKey));
  const kept = Object.values(state.cards).flatMap((card) =>
    (card.status === "answered" || card.status === "answeredInRucode") &&
    !listedKeys.has(panelItemKey(card.item))
      ? [card.item]
      : [],
  );
  return kept.length === 0 ? state.items : [...state.items, ...kept].toSorted(byCreatedAt);
}
