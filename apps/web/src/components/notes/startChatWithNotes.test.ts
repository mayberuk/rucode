import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { startChatWithNotes } from "./startChatWithNotes";

it("opens one unsent draft on the shared repository and keeps same-key notes from different machines distinct", async () => {
  const first = EnvironmentId.make("first");
  const second = EnvironmentId.make("second");
  const absent = EnvironmentId.make("absent");
  const project = ProjectId.make("project");
  const draftId = DraftId.make("notes-draft");
  const open = vi.fn(async () => ({ draftId, threadId: ThreadId.make("thread") }));
  const notes = [first, second, absent].map((environmentId) => ({
    environmentId,
    row: { key: "same", title: `From ${environmentId}`, repository: "sample/widgets" },
  }));
  const projects = [
    { environmentId: first, id: project, archivedAt: null, repositoryIdentity: null },
    {
      environmentId: second,
      id: project,
      archivedAt: null,
      repositoryIdentity: {
        canonicalKey: "sample/widgets",
        owner: "Sample",
        name: "Widgets",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://example.org/sample/widgets",
        },
      },
    },
  ];
  const fallback = scopeProjectRef(first, project);
  expect(await startChatWithNotes(notes, [], fallback, open)).toEqual({ status: "unavailable" });
  expect(open).not.toHaveBeenCalled();
  expect(await startChatWithNotes(notes, projects, fallback, open)).toEqual({
    status: "opened",
    skipped: 1,
  });
  expect(open).toHaveBeenCalledExactlyOnceWith(scopeProjectRef(second, project));
  const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
  expect(draft?.noteContexts.map((note) => note.environmentId)).toEqual([first, second]);
  expect(collectComposerContextReferences(draft?.prompt ?? "").map((ref) => ref.label)).toEqual([
    "From first",
    "From second",
  ]);
});
