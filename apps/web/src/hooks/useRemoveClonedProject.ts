import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useRouter } from "@tanstack/react-router";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useMessages, msg } from "gt-react";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { releaseComposerDraftUploads, releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { draftHasUnsentWork } from "../lib/moveDraftToProject";
import { waitForProjectRemoval } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readThreadRouteTarget } from "./useThreadRouteTarget";


export function useRemoveClonedProject() {
  const m = useMessages();
  const router = useRouter();
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  return async (projectRef: ScopedProjectRef) => {
    const draftStore = useComposerDraftStore.getState();
    const result = await deleteProject({
      environmentId: projectRef.environmentId,
      // Leave deletion unforced so a thread created since the failed clone cannot be silently deleted.
      input: { projectId: projectRef.projectId },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to remove project")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
      return false;
    }
    await waitForProjectRemoval(projectRef);
    // Re-read the route after deletion; the user may have left this project.
<<<<<<< ours
    const routeTarget = readThreadRouteTarget(router);
    const viewingDraft =
      routeTarget?.kind === "draft" ? draftStore.getDraftSession(routeTarget.draftId) : null;
    const viewingThisProject =
      viewingDraft?.environmentId === projectRef.environmentId &&
      viewingDraft.projectId === projectRef.projectId;
    releaseProjectDraftUploads(projectRef);
    const projectDraft = draftStore.getDraftThreadByProjectRef(projectRef);
    if (projectDraft) draftStore.clearDraftThread(projectDraft.draftId);
    draftStore.clearProjectDraftThreadId(projectRef);
    if (viewingThisProject) void router.navigate({ to: "/", replace: true });
||||||| base
    const routeParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    const routeTarget = resolveThreadRouteTarget(routeParams);
    const viewingDraft =
      routeTarget?.kind === "draft" ? draftStore.getDraftSession(routeTarget.draftId) : null;
    const viewingThisProject =
      viewingDraft?.environmentId === projectRef.environmentId &&
      viewingDraft.projectId === projectRef.projectId;
    releaseProjectDraftUploads(projectRef);
    const projectDraft = draftStore.getDraftThreadByProjectRef(projectRef);
    if (projectDraft) draftStore.clearDraftThread(projectDraft.draftId);
    draftStore.clearProjectDraftThreadId(projectRef);
    if (viewingThisProject) void router.navigate({ to: "/", replace: true });
=======
    const routeParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    const routeTarget = resolveThreadRouteTarget(routeParams);
    let clearedOpenDraft = false;
    const drafts = Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey);
    for (const [key, draft] of drafts) {
      if (
        draft.environmentId !== projectRef.environmentId ||
        draft.projectId !== projectRef.projectId
      ) {
        continue;
      }
      const draftId = DraftId.make(key);
      // A draft without its project asks for another one before it can be sent.
      if (draft.promotedTo == null && draftHasUnsentWork(draftId)) continue;
      releaseComposerDraftUploads(draftId);
      draftStore.clearDraftThread(draftId);
      if (routeTarget?.kind === "draft" && routeTarget.draftId === draftId) clearedOpenDraft = true;
    }
    if (clearedOpenDraft) void router.navigate({ to: "/", replace: true });
>>>>>>> theirs
    return true;
  };
}
