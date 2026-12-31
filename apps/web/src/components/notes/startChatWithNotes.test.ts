import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  expect(await startChatWithNotes(notes, [], fallback, open, [first, second])).toEqual({
    status: "unavailable",
  });
  expect(open).not.toHaveBeenCalled();
  expect(await startChatWithNotes(notes, projects, fallback, open, [first, second])).toEqual({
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

it.each([
  {
    reason: "prefers the machine holding the notes",
    firstOnline: true,
    local: true,
    path: "sample/widgets",
  },
  {
    reason: "skips a cached offline match",
    firstOnline: false,
    local: false,
    path: "sample/widgets",
  },
  {
    reason: "matches the full subgroup path",
    firstOnline: true,
    local: true,
    path: "sample/sub/widgets",
  },
])("$reason", async ({ firstOnline, local, path }) => {
  const first = EnvironmentId.make("first");
  const second = EnvironmentId.make("second");
  const id = ProjectId.make("project");
  const projects = [first, second].map((environmentId) => ({
    environmentId,
    id,
    archivedAt: null,
    repositoryIdentity: {
      canonicalKey: path,
      displayName: environmentId === second ? path : "sample/widgets",
      owner: "sample",
      name: "widgets",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://example.org/" + path,
      },
    },
  }));
  const notes = [
    {
      environmentId: local ? second : first,
      row: { key: "a", title: "A", repository: path.toUpperCase() },
    },
  ];
  const open = vi.fn(async () => null);
  await startChatWithNotes(
    notes,
    projects,
    scopeProjectRef(first, id),
    open,
    firstOnline ? [first, second] : [second],
  );
  expect(open).toHaveBeenCalledExactlyOnceWith(scopeProjectRef(second, id));
});
