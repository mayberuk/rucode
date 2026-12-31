import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { NoteError, type Note } from "@t3tools/contracts/note";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider } from "~/components/ui/toast";
import { confirmDialogsFor } from "~/confirmDialog";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import type { ComposerFileAttachment } from "~/composerDraftStore";
import "~/index.css";

import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { NoteCaptureDialogHost, openNoteCapture } from "./NoteCaptureDialog";

const confirmDialogs = confirmDialogsFor(window);

const calls = vi.hoisted(() => ({
  phase: "connected",
  add: vi.fn(),
  startUpload: vi.fn(),
  retryUpload: vi.fn(),
  releaseUpload: vi.fn(),
  refreshLists: vi.fn(),
}));

const environmentId = EnvironmentId.make("env-notes");
const projectId = ProjectId.make("project-notes");
const serverConfig = {
  environment: { capabilities: { issues: true, fileAttachments: { maxUploadBytes: 1024 } } },
};

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      { environmentId, label: "Workshop", connection: { phase: calls.phase }, serverConfig },
    ],
  })) as never,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ environmentId, id: projectId }]) as never,
  useServerConfigs: (() => new Map([[environmentId, serverConfig]])) as never,
}));

vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useHandleNewThread: (() => ({
    activeThread: { environmentId, projectId, id: "thread-open" },
    activeDraftThread: null,
  })) as never,
}));

vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  refreshIssueLists: calls.refreshLists,
}));

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { noteEnvironment } = await import("~/state/notes");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, noteEnvironment.add)
        ? (calls.add as never)
        : useAtomCommand(command, options),
  };
});

vi.mock(import("~/lib/attachmentUploadQueue"), async (original) => ({
  ...(await original()),
  startAttachmentUpload: calls.startUpload,
  retryAttachmentUpload: calls.retryUpload,
  releaseAttachmentUpload: calls.releaseUpload,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

const saved = AsyncResult.success({ key: "2026-12-01-example" } as Note);
const said = "  Check the fixtures.\nThen ship.  ";
const request = (input: object) => [{ environmentId, input }, { signal: expect.any(AbortSignal) }];

const dialog = () => page.getByRole("dialog", { name: "New note" });
const noteField = () => dialog().getByRole("textbox", { name: "Note" });
const saveButton = () => dialog().getByRole("button", { name: /^Save\b/ });

async function openDialog(phase = "connected") {
  calls.phase = phase;
  calls.add.mockReset().mockResolvedValue(saved);
  calls.startUpload.mockReset();
  calls.retryUpload.mockReset();
  calls.releaseUpload.mockReset();
  calls.refreshLists.mockReset();
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  const screen = await render(
    <ToastProvider>
      <NoteCaptureDialogHost />
    </ToastProvider>,
  );
  await act(openNoteCapture);
  return screen;
}

function fill(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  return act(() => {
    const field = noteField().element();
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function shortcut(modifiers: KeyboardEventInit) {
  return act(() => {
    noteField()
      .element()
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          ...modifiers,
        }),
      );
  });
}

function pngFile() {
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAJUlEQVR4nGM4ffsnHEXXnoYjXOIMg1ADMYqQxQejhkEYrCMxHgBs7iEfkspj1AAAAABJRU5ErkJggg==",
    ),
    (character) => character.charCodeAt(0),
  );
  return new File([png], "diagram.png", { type: "image/png" });
}

function transferOf(files: ReadonlyArray<File>) {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  return transfer;
}

function addFiles(kind: "paste" | "drop", files: ReadonlyArray<File> = [pngFile()]) {
  const transfer = transferOf(files);
  const event =
    kind === "paste"
      ? new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true })
      : new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true });
  return act(() => noteField().element().dispatchEvent(event));
}

function acceptUpload({ image }: { image: ComposerFileAttachment }) {
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [image.id]: { status: "ready", environmentId, attachmentId: "pending-image-1" },
    },
  });
}

async function dismiss(via: "Escape" | "Close" | "outside") {
  if (via === "Escape") await userEvent.keyboard("{Escape}");
  else if (via === "Close") await dialog().getByRole("button", { name: "Close" }).click();
  else {
    const viewport = document.querySelector('[data-slot="dialog-viewport"]')!;
    await page.elementLocator(viewport).click({ position: { x: 2, y: 2 } });
  }
}

describe("NoteCaptureDialog", () => {
  it("holds one text field and no title, label or repository controls", async () => {
    await using _screen = await openDialog();

    await expect.element(noteField()).toHaveFocus();
    await expect.element(noteField()).toHaveAttribute("maxlength", "65536");
    expect(dialog().getByRole("textbox").elements()).toHaveLength(1);
    expect(dialog().getByRole("combobox").elements()).toHaveLength(0);
    await expect.element(saveButton()).toBeDisabled();
  });

  it("saves the words as written, without a thread, then offers to open the note", async () => {
    await using screen = await openDialog();
    await fill(said);

    await saveButton().click();

    expect(calls.add).toHaveBeenCalledExactlyOnceWith(...request({ said, flag: false }));
    expect(calls.refreshLists).toHaveBeenCalledExactlyOnceWith(environmentId);
    await expect.element(dialog()).not.toBeInTheDocument();
    await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Open note" }).click();
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/notes"));
    expect(screen.router!.state.location.search).toMatchObject({
      environmentId,
      projectId,
      key: "2026-12-01-example",
    });
  });

  it.each([
    { name: "Ctrl+Enter", modifiers: { ctrlKey: true }, saves: 1 },
    { name: "Meta+Enter", modifiers: { metaKey: true }, saves: 1 },
    { name: "plain Enter", modifiers: {}, saves: 0 },
    { name: "Shift+Ctrl+Enter", modifiers: { ctrlKey: true, shiftKey: true }, saves: 0 },
    { name: "a repeated shortcut", modifiers: { ctrlKey: true, repeat: true }, saves: 0 },
    { name: "an IME composition", modifiers: { ctrlKey: true, isComposing: true }, saves: 0 },
  ])("saves $saves notes on $name", async ({ modifiers, saves }) => {
    await using _screen = await openDialog();
    await fill("Plan the release");

    await shortcut(modifiers);

    expect(calls.add).toHaveBeenCalledTimes(saves);
  });

  it.each(["paste", "drop"] as const)(
    "sends an image added by %s once, with no words needed",
    async (kind) => {
      await using _screen = await openDialog();
      using revoke = vi.spyOn(URL, "revokeObjectURL");

      await addFiles(kind);

      const thumbnail = dialog().getByRole("img", { name: "diagram.png" }).element();
      expect(thumbnail.getAttribute("src")).toMatch(/^blob:/);
      expect(calls.startUpload).toHaveBeenCalledOnce();
      await expect.element(dialog().getByRole("button", { name: "Uploading…" })).toBeDisabled();

      await act(() => acceptUpload(calls.startUpload.mock.calls[0]![0]));
      await saveButton().click();

      expect(calls.add).toHaveBeenCalledExactlyOnceWith(
        ...request({
          said: "",
          flag: false,
          attachmentIds: ["pending-image-1"],
          attachmentNames: ["diagram.png"],
        }),
      );
      await expect.element(dialog()).not.toBeInTheDocument();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(thumbnail.getAttribute("src"));
    },
  );

  it("releases a removed image and leaves it out of the note", async () => {
    await using _screen = await openDialog();
    calls.startUpload.mockImplementation(acceptUpload);
    using revoke = vi.spyOn(URL, "revokeObjectURL");
    await fill("Plan the release");
    await addFiles("paste");
    const thumbnail = dialog().getByRole("img", { name: "diagram.png" });
    const source = thumbnail.element().getAttribute("src");

    await dialog().getByRole("button", { name: "Remove diagram.png" }).click();

    await expect.element(thumbnail).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(source);
    expect(calls.releaseUpload).toHaveBeenCalledExactlyOnceWith(
      calls.startUpload.mock.calls[0]![0].image.id,
    );
    await saveButton().click();
    expect(calls.add).toHaveBeenCalledExactlyOnceWith(
      ...request({ said: "Plan the release", flag: false }),
    );
  });

  it("opens a file picker for any file from the attachment button", async () => {
    await using _screen = await openDialog();
    const fileInput = dialog().element().querySelector<HTMLInputElement>('input[type="file"]')!;
    using open = vi.spyOn(fileInput, "click").mockImplementation(() => {});
    expect(fileInput.accept).toBe("");

    await dialog().getByRole("button", { name: "Attach file" }).click();

    expect(open).toHaveBeenCalledOnce();
    await act(() => {
      fileInput.files = transferOf([pngFile()]).files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await expect.element(dialog().getByRole("img", { name: "diagram.png" })).toBeVisible();
    expect(calls.startUpload).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "a.txt", type: "text/plain", bytes: 1, error: null },
    { name: "a.png", type: "image/png", bytes: 0, error: "'a.png' is empty or could not be read." },
    { name: "a.png", type: "image/png", bytes: 1_024, error: null },
    {
      name: "a.png",
      type: "image/png",
      bytes: 1_025,
      error: "'a.png' exceeds the 1 KB attachment limit.",
    },
  ])("checks a $bytes-byte $type before uploading", async ({ name, type, bytes, error }) => {
    await using _screen = await openDialog();

    await addFiles("paste", [new File([new Uint8Array(bytes)], name, { type })]);

    expect(calls.startUpload).toHaveBeenCalledTimes(error === null ? 1 : 0);
    if (error === null) expect(dialog().getByRole("alert").query()).toBeNull();
    else await expect.element(dialog().getByRole("alert")).toHaveTextContent(error);
  });

  it("lists a file that is not an image by its name and saves it with the note", async () => {
    await using _screen = await openDialog();
    calls.startUpload.mockImplementation(acceptUpload);
    await addFiles("paste", [new File(["boom"], "crash.log", { type: "text/plain" })]);

    await expect.element(dialog().getByText("crash.log")).toBeVisible();
    expect(dialog().getByRole("img", { name: "crash.log" }).query()).toBeNull();
    await saveButton().click();

    expect(calls.add).toHaveBeenCalledExactlyOnceWith(
      ...request({
        said: "",
        flag: false,
        attachmentIds: ["pending-image-1"],
        attachmentNames: ["crash.log"],
      }),
    );
  });

  it("keeps twenty images and refuses a twenty-first", async () => {
    await using _screen = await openDialog();

    await addFiles(
      "paste",
      Array.from(
        { length: 21 },
        (_, index) => new File(["x"], `shot-${index + 1}.png`, { type: "image/png" }),
      ),
    );

    expect(calls.startUpload).toHaveBeenCalledTimes(20);
    expect(dialog().getByRole("button", { name: "Remove shot-21.png" }).query()).toBeNull();
    await expect
      .element(dialog().getByRole("alert"))
      .toHaveTextContent("A note can have up to 20 files.");
  });

  it("blocks saving while an upload has failed, until it is retried", async () => {
    await using _screen = await openDialog();
    calls.startUpload.mockImplementation(({ image }) => {
      useAttachmentUploadStore.setState({
        uploadsByImageId: {
          [image.id]: { status: "failed", environmentId, reason: "Upload refused." },
        },
      });
    });
    calls.retryUpload.mockImplementation(acceptUpload);
    await fill("Plan the release");
    await addFiles("paste");

    await expect.element(dialog().getByText("Upload refused.")).toBeVisible();
    await expect.element(saveButton()).toBeDisabled();
    await shortcut({ ctrlKey: true });
    expect(calls.add).not.toHaveBeenCalled();

    await dialog().getByRole("button", { name: "Retry upload for diagram.png" }).click();
    await saveButton().click();
    expect(calls.add).toHaveBeenCalledExactlyOnceWith(
      ...request({
        said: "Plan the release",
        flag: false,
        attachmentIds: ["pending-image-1"],
        attachmentNames: ["diagram.png"],
      }),
    );
  });

  it("sends one note and stays open while the save is pending", async () => {
    await using _screen = await openDialog();
    const response = Promise.withResolvers<typeof saved>();
    calls.add.mockReturnValueOnce(response.promise);
    await fill("Plan the release");

    await saveButton().click();
    await expect.element(dialog().getByRole("button", { name: "Saving…" })).toBeDisabled();
    await shortcut({ ctrlKey: true });
    await dismiss("Escape");
    expect(calls.add).toHaveBeenCalledOnce();
    await expect.element(dialog()).toBeVisible();

    await act(() => response.resolve(saved));
    await expect.element(dialog()).not.toBeInTheDocument();
  });

  it.each([
    {
      name: "the server refuses",
      cause: Cause.fail(new NoteError({ reason: "failed", detail: "The disk is full." })),
      message: "The disk is full.",
    },
    {
      name: "the outcome is unknown",
      cause: Cause.die(new Error("socket closed")),
      message: "The server did not answer. The note may already be saved.",
    },
  ])("keeps the text and image and offers Retry when $name", async ({ cause, message }) => {
    await using _screen = await openDialog();
    calls.startUpload.mockImplementation(acceptUpload);
    calls.add.mockResolvedValueOnce(AsyncResult.failure(cause));
    await fill("Plan the release");
    await addFiles("paste");

    await saveButton().click();

    await expect
      .element(dialog().getByRole("alert").getByText(message, { exact: true }))
      .toBeVisible();
    await expect.element(noteField()).toHaveValue("Plan the release");
    await expect.element(dialog().getByRole("img", { name: "diagram.png" })).toBeVisible();
    expect(calls.releaseUpload).not.toHaveBeenCalled();
    await dialog().getByRole("button", { name: "Retry", exact: true }).click();
    expect(calls.add).toHaveBeenCalledTimes(2);
    expect(calls.add.mock.calls[1]![0]).toEqual(calls.add.mock.calls[0]![0]);
    await expect.element(dialog()).not.toBeInTheDocument();
  });

  it("gives up after thirty seconds, keeps the text and says it may be saved", async () => {
    await using _screen = await openDialog();
    calls.add.mockReturnValueOnce(Promise.withResolvers().promise);
    await fill("Plan the release");
    using _timers = fakeTimers();

    await clickWithFakeTimers(saveButton());
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(dialog().getByRole("alert").query()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));

    expect(dialog().getByRole("alert").element().textContent).toContain(
      "The server did not answer. The note may already be saved.",
    );
    expect(noteField().element()).toHaveValue("Plan the release");
    expect(calls.add.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it.each(["Escape", "Close", "outside"] as const)(
    "closes an empty dialog via %s without asking",
    async (via) => {
      using _confirm = { [Symbol.dispose]: confirmDialogs.subscribe(() => {}) };
      await using _screen = await openDialog();

      await dismiss(via);

      await expect.element(dialog()).not.toBeInTheDocument();
      expect(confirmDialogs.read()).toEqual({ status: "idle" });
    },
  );

  it.each(["Escape", "Close", "outside"] as const)(
    "asks before discarding an image via %s",
    async (via) => {
      using _confirm = { [Symbol.dispose]: confirmDialogs.subscribe(() => {}) };
      await using _screen = await openDialog();
      using revoke = vi.spyOn(URL, "revokeObjectURL");
      await addFiles("paste");
      const source = dialog()
        .getByRole("img", { name: "diagram.png" })
        .element()
        .getAttribute("src");

      await dismiss(via);
      expect(confirmDialogs.read()).toMatchObject({
        status: "confirming",
        variant: "destructive",
        message: "Discard this note?\nWhat you wrote and any attached files will be lost.",
      });
      await act(() => {
        confirmDialogs.respond(confirmDialogs.read(), false);
        confirmDialogs.completeClose(confirmDialogs.read());
      });
      await expect.element(dialog().getByRole("img", { name: "diagram.png" })).toBeVisible();
      expect(revoke).not.toHaveBeenCalled();

      await dismiss(via);
      await act(() => {
        confirmDialogs.respond(confirmDialogs.read(), true);
        confirmDialogs.completeClose(confirmDialogs.read());
      });
      await expect.element(dialog()).not.toBeInTheDocument();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(source);
    },
  );

  it("shows the reconnect message and no editor for a disconnected environment", async () => {
    await using _screen = await openDialog("disconnected");

    await expect
      .element(
        dialog().getByText(
          "Notes cannot be saved to Workshop right now. Reconnect it, then try again.",
          { exact: true },
        ),
      )
      .toBeVisible();
    expect(dialog().getByRole("textbox").query()).toBeNull();
    expect(saveButton().query()).toBeNull();
    expect(calls.add).not.toHaveBeenCalled();
  });
});
