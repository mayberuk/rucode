import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftRightIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { newMessageId } from "../../lib/utils";
import { readChiefSwitchCost } from "../../rpc/chief";
import { useQuietThreadProjection, useQuietThreadVisibleTurnItems } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { compactionOutcome, isSameSwitchTarget } from "./modelSwitch.logic";

type SelectModel = (
  instanceId: ProviderInstanceId,
  model: string,
  options?: { focusComposer?: boolean },
) => void;

interface PendingSwitch {
  readonly threadKey: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly contextTokens: number;
  /** Null until the server has priced it, and for good when it cannot. */
  readonly usd: number | null;
  /** The `/compact` message the switch waits for; null while the question is open. */
  readonly summary: MessageId | null;
  readonly choice: string | null;
}

/**
 * Asks before a model pick that makes the next message read the whole chat again. Disabled, or
 * with a context of unknown size, every pick applies at once.
 */
export function useModelSwitchAsk(input: {
  readonly enabled: boolean;
  readonly threadRef: ScopedThreadRef;
  /** What the picker shows, which re-picking does not change. */
  readonly shown: Pick<ModelSelection, "instanceId" | "model">;
  readonly freshSessionArmed: boolean;
  readonly driverOf: (instanceId: ProviderInstanceId) => ProviderDriverKind | undefined;
  readonly canSummarize: boolean;
  readonly onSelect: SelectModel;
  readonly onAsk: () => void;
  /** The account a person has pinned or picked, null for neither. */
  readonly accountChoice: string | null;
}): { readonly select: SelectModel; readonly bannerItem: ComposerBannerStackItem | null } {
  const { enabled, threadRef, onSelect } = input;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  // A server too old to price a switch leaves the question with the chat's size.
  const readCost = useAtomCommand(readChiefSwitchCost, { reportFailure: false });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const projection = useQuietThreadProjection(enabled ? threadRef : null)?.projection ?? null;
  const items = useQuietThreadVisibleTurnItems(enabled ? threadRef : null);
  const [held, setPending] = useState<PendingSwitch | null>(null);
  const threadKey = scopedThreadKey(threadRef);
  const pending = enabled && held?.threadKey === threadKey ? held : null;

  const providerThread = projection?.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const contextTokens =
    projection === null
      ? null
      : (deriveLatestContextWindowSnapshot(
          items,
          latestProviderTurnTokenUsage(keptProviderTurns(projection), projection, providerThread),
          providerThread,
        )?.usedTokens ?? null);
  // The model that holds this chat in its cache: the last one that ran, not one only picked.
  const ran = projection?.runs.findLast(
    (run) => run.status !== "queued" && run.status !== "cancelled",
  )?.modelSelection;
  const chosen = projection?.thread.modelSelection;
  const running = ran && chosen && isSameSwitchTarget(ran, chosen) ? chosen : (ran ?? chosen);

  const price = async (asked: PendingSwitch) => {
    const driver = input.driverOf(asked.instanceId);
    if (driver === undefined) return;
    const { model, contextTokens } = asked;
    const result = await readCost({
      environmentId: threadRef.environmentId,
      input: { model, driver, contextTokens },
    });
    if (result._tag !== "Success") return;
    const { usd } = result.value;
    setPending((current) =>
      current && isSameSwitchTarget(current, asked) && current.contextTokens === contextTokens
        ? { ...current, usd }
        : current,
    );
  };

  // Stable, so the model picker stays cached while the person types.
  const select = useStableCallback((...[instanceId, model, options]: Parameters<SelectModel>) => {
    const next = { instanceId, model };
    const changes =
      enabled &&
      !input.freshSessionArmed &&
      running !== undefined &&
      !isSameSwitchTarget(next, running) &&
      !isSameSwitchTarget(next, input.shown);
    if (!changes || contextTokens === null || contextTokens <= 0) {
      setPending(null);
      onSelect(instanceId, model, options);
      return;
    }
    const asked = {
      threadKey,
      ...next,
      contextTokens,
      usd: null,
      summary: pending?.summary ?? null,
      choice: input.accountChoice,
    };
    setPending(asked);
    input.onAsk();
    void price(asked);
  });

  const reportFailedSummary = (detail: string | null) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Couldn't summarize the chat`,
        description: detail ?? gt`The model was not changed.`,
      }),
    );
  };

  const summarize = async () => {
    if (!running || !projection) return;
    const messageId = newMessageId();
    setPending((current) => current && { ...current, summary: messageId });
    const result = await startTurn({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        message: { messageId, role: "user", text: "/compact", attachments: [] },
        modelSelection: running,
        runtimeMode: projection.thread.runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        createdAt: new Date().toISOString(),
      },
    });
    if (result._tag !== "Failure") return;
    setPending((current) => (current?.summary === messageId ? null : current));
    if (isAtomCommandInterrupted(result)) return;
    reportFailedSummary(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? null);
  };

  const outcome =
    pending?.summary && projection
      ? compactionOutcome(pending.summary, projection.runs, items)
      : "waiting";
  const settle = useStableCallback((ended: "done" | "failed") => {
    if (!pending) return;
    setPending(null);
    if (ended === "failed") reportFailedSummary(null);
    // An account pinned or picked while the chat was summarized is newer than the held pick.
    else if (input.accountChoice === null || input.accountChoice === pending.choice) {
      onSelect(pending.instanceId, pending.model, { focusComposer: false });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the summary ends on the server, and the held pick applies then
  useEffect(() => {
    if (outcome !== "waiting") settle(outcome);
  }, [outcome, settle]);

  const askTitle = ({ contextTokens, usd }: PendingSwitch) => {
    const size = gt`Switching reads the whole chat again: about ${{ tokens: formatContextWindowTokens(contextTokens, locale) }} tokens`;
    if (usd === null) return size;
    // The unseen size keeps the line's height, so the price replaces it in place.
    return (
      <span className="grid">
        <span aria-hidden className="invisible col-start-1 row-start-1">
          {size}
        </span>
        <span className="col-start-1 row-start-1">
          {gt`Switching reads the whole chat again: about ${{ price: formatUsd(usd, locale) }}`}
        </span>
      </span>
    );
  };
  const bannerItem: ComposerBannerStackItem | null =
    pending === null
      ? null
      : {
          id: "model-switch",
          variant: "info",
          icon: <ArrowLeftRightIcon />,
          wrap: true,
          title: pending.summary !== null ? gt`Summarizing, then switching` : askTitle(pending),
          actions:
            pending.summary !== null ? undefined : (
              <>
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!input.canSummarize}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => void summarize()}
                >
                  {gt`Summarize first`}
                </Button>
                <Button
                  size="xs"
                  variant="secondary"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setPending(null);
                    onSelect(pending.instanceId, pending.model);
                  }}
                >
                  {gt`Switch`}
                </Button>
              </>
            ),
          dismissLabel: gt`Keep the current model`,
          onDismiss: () => setPending(null),
        };

  return { select, bannerItem };
}
