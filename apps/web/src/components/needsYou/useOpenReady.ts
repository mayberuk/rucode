import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useOpenLink } from "~/browser/useOpenLink";
import { useComposerDraftStore } from "~/composerDraftStore";
import { buildThreadRouteParams } from "~/threadRoutes";

import { toastManager } from "../ui/toast";
import type { InboxReadyItem } from "./useQuestionInbox";

/** Where a ready item opens, and how to tell the chat that made it what is wrong. */
export function useOpenReady() {
  const gt = useGT();
  const navigate = useNavigate();
  const openLink = useOpenLink(null);

  /** The page to try the work on. A pull request shows the code, which is no way to try it. */
  const pageOf = ({ link }: InboxReadyItem) =>
    link !== null && /^https?:\/\//i.test(link) && parsePullRequestReference(link) === null
      ? link
      : null;
  const openPage = (url: string) =>
    void openLink(url).catch(() =>
      toastManager.add({ type: "error", title: gt`Could not open the link` }),
    );
  const openThread = ({ environmentId, threadId }: InboxReadyItem) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  return {
    pageOf,
    openPage,
    openThread,
    open: (item: InboxReadyItem) => {
      const page = pageOf(item);
      if (page === null) openThread(item);
      else openPage(page);
    },
    sayWhatIsWrong: (item: InboxReadyItem) => {
      const threadRef = scopeThreadRef(item.environmentId, item.threadId);
      const title = item.what ?? item.threadTitle;
      const drafts = useComposerDraftStore.getState();
      if (!drafts.getComposerDraft(threadRef)?.prompt.trim()) {
        drafts.setPrompt(threadRef, gt`I tried “${{ title }}” and it doesn't work: `);
      }
      openThread(item);
    },
  };
}
