import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  type IssueDetail,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ContextType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { NoteCaptureDialogHost } from "~/components/issue/NoteCaptureDialog";
import { environmentCatalog } from "~/connection/catalog";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { refreshIssueLists } from "~/state/issues";
import { fetchNoteText } from "~/state/notes";
import { applyThemePalette } from "~/themePalette";
import "~/index.css";

import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  addSecondEnvironment,
  answerRpc,
  fakeDriver,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../../test/fakeEnvironment";
import { act, render } from "../../../../test/render";
import { NotePicker } from "./NotePicker";
import { OpenSentNoteAction } from "./OpenNoteAction";
import { TimelineRowCtx } from "../timelineRowContext";

await installFakeDriver();

vi.mock(import("~/hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-06-12T18:10",
}));

function openNote(
  key: string,
  title: string,
  createdAt: string,
  extra: Partial<IssueListEntry> = {},
): IssueListEntry {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    projectId: PROJECT_ID,
    projectTitle: "Widgets",
    state: { category: "open", name: "Open" },
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...extra,
  };
}

const checklist = openNote(
  "checklist",
  "Tighten the release checklist",
  "2026-06-12T18:10:00.000Z",
  { repository: "acme/widgets", attachmentCount: 2 },
);
const calendar = openNote("calendar", "Review the release calendar", "2026-06-12T18:09:00.000Z", {
  repository: "acme/widgets",
  attachmentCount: 1,
  state: { category: "open", name: "In progress" },
});
const onboarding = openNote(
  "onboarding",
  "Sketch the onboarding copy",
  "2026-06-12T18:05:00.000Z",
  {
    repository: "mayberuk/rucode",
    attachmentCount: 0,
    author: { login: "agent", name: null, avatarUrl: null },
  },
);
const unnamed = openNote("parking", "Confirm the parking plan", "2026-06-12T18:09:00.000Z");
const yesterday = openNote("agenda", "Review the meeting agenda", "2026-06-11T18:05:00.000Z", {
  repository: "mayberuk/rucode",
});
const earlier = openNote("poster", "Draft the workshop poster", "2026-06-07T18:05:00.000Z", {
  repository: "acme/widgets",
});
const done = openNote("done", "Finish the release checklist", "2026-06-12T18:05:00.000Z", {
  repository: "acme/archive",
  state: { category: "closed", name: "Done" },
  closedAt: "2026-06-12T18:05:00.000Z",
});

const rows = [earlier, calendar, yesterday, onboarding, done, checklist, unnamed];

const checklistRef = {
  environmentId: ENVIRONMENT_ID,
  projectId: PROJECT_ID,
  tracker: "notes" as const,
  host: "notes",
  scope: "notes",
  key: "checklist",
  title: "Tighten the release checklist",
};
const calendarRef = {
  ...checklistRef,
  key: "calendar",
  title: "Review the release calendar",
};

const issueAnswer = (
  entries: ReadonlyArray<IssueListEntry>,
  errors: IssueListResult["errors"] = [],
): IssueListResult => ({ entries, errors, viewers: {}, trackers: [], nextCursors: {} });

function setup() {
  appAtomRegistry.reset();
  const thread = {
    ...threadWithHistory("note-picker", 0),
    issues: [{ ...checklist, source: "manual" as const, linkedAt: checklist.createdAt }],
  };
  const environment = installFakeEnvironment([thread]);
  const onAttach = vi.fn<Parameters<typeof NotePicker>[0]["onAttach"]>();
  const onClose = vi.fn();
  return {
    onAttach,
    onClose,
    ui: (
      <AppAtomRegistryProvider>
        <div className="w-96 max-w-full">
          <NotePicker
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            onAttach={onAttach}
            onClose={onClose}
          />
        </div>
        <NoteCaptureDialogHost />
      </AppAtomRegistryProvider>
    ),
    [Symbol.dispose]: () => {
      appAtomRegistry.reset();
      environment[Symbol.dispose]();
    },
  };
}

const search = page.getByPlaceholder("Search notes", { exact: true });
const row = (title: string) => page.getByRole("option", { name: new RegExp(title) });
const attach = (count: number) =>
  page.getByRole("button", {
    name: count === 0 ? "Attach" : `Attach ${count} ${count === 1 ? "note" : "notes"}`,
    exact: true,
  });

it.each([
  ["t3-chat", "light"],
  ["t3-chat", "dark"],
  ["ocean", "dark"],
] as const)("shows ordered groups and attachment metadata in %s %s", async (theme, mode) => {
  using picker = setup();
  const root = document.documentElement;
  const previousTheme = root.dataset.themeId ?? "system";
  const wasDark = root.classList.contains("dark");
  applyThemePalette(theme, mode);
  root.classList.toggle("dark", mode === "dark");
  using _theme = {
    [Symbol.dispose]: () => {
      applyThemePalette(previousTheme, wasDark ? "dark" : "light");
      root.classList.toggle("dark", wasDark);
    },
  };
  const request = vi.fn((_input: IssueListInput) => Effect.succeed(issueAnswer(rows)));
  using _rpc = answerRpc(WS_METHODS.issuesList, request);
  await using screen = await render(picker.ui);

  await expect.element(row(checklist.title)).toBeVisible();
  expect(request).toHaveBeenCalledExactlyOnceWith(
    {
      projectId: PROJECT_ID,
      state: "open",
      host: "notes",
      limit: 200,
      sort: "created",
    },
    ENVIRONMENT_ID,
  );
  const groups = screen.getByRole("group").elements();
  expect(
    groups.map((group) => group.querySelector("[data-slot=command-group-label]")?.textContent),
  ).toEqual(["Yours", "Agents"]);
  expect(groups.map((group) => Array.from(group.querySelectorAll("[role=option]")))).toEqual(
    [
      [
        "Tighten the release checklist",
        "Review the release calendar",
        "Confirm the parking plan",
        "Review the meeting agenda",
        "Draft the workshop poster",
      ],
      ["Sketch the onboarding copy"],
    ].map((titles) => titles.map((title) => row(title).element())),
  );
  expect(
    row(checklist.title).getByText("acme/widgets · 2 images · Open", { exact: true }).element(),
  ).toBeVisible();
  expect(
    row(calendar.title)
      .getByText("acme/widgets · 1 image · In progress", { exact: true })
      .element(),
  ).toBeVisible();
  expect(
    row(onboarding.title).getByText("mayberuk/rucode · Open", { exact: true }).element(),
  ).toBeVisible();
  expect(row(unnamed.title).getByText("Open", { exact: true }).element()).toBeVisible();
  expect(row(done.title).query()).toBeNull();
  expect(screen.getByText("No open notes", { exact: true }).query()).toBeNull();
  expect(screen.getByText("No notes match", { exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Retry" }).query()).toBeNull();
});

it("keeps a typed space without ticking the highlighted note and matches words in any order", async () => {
  using picker = setup();
  const request = vi.fn(() => Effect.succeed(issueAnswer(rows)));
  using _rpc = answerRpc(WS_METHODS.issuesList, request);
  await using screen = await render(picker.ui);

  await expect.element(row(checklist.title)).toBeVisible();
  expect(search.element()).toHaveFocus();
  await userEvent.keyboard("release");
  await expect.element(row(calendar.title)).toBeVisible();
  await userEvent.keyboard(" ");
  expect(search.element()).toHaveValue("release ");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(row(calendar.title).element()).toHaveAttribute("aria-selected", "false");
  await userEvent.keyboard("tighten");
  expect(search.element()).toHaveValue("release tighten");
  expect(screen.getByRole("option").elements()).toEqual([row(checklist.title).element()]);
  expect(attach(1).element()).toBeEnabled();
  expect(request).toHaveBeenCalledOnce();
});

it("toggles two notes with Tab, keeps focus, and attaches in selection order on Enter", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([calendar, checklist])),
  );
  await using _screen = await render(picker.ui);

  await expect.element(row(checklist.title)).toBeVisible();
  await userEvent.keyboard("{ArrowDown}{Tab}");
  expect(row(calendar.title).element()).toHaveAttribute("aria-selected", "true");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(search.element()).toHaveFocus();

  await userEvent.keyboard("{ArrowUp}{Tab}");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "true");
  expect(attach(2).element()).toBeEnabled();
  expect(search.element()).toHaveFocus();

  await userEvent.keyboard("{Tab}");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(row(calendar.title).element()).toHaveAttribute("aria-selected", "true");
  expect(attach(1).element()).toBeEnabled();
  await userEvent.keyboard("{Tab}{Enter}{Enter}");
  expect(picker.onAttach).toHaveBeenCalledExactlyOnceWith([calendarRef, checklistRef]);
  expect(picker.onClose).toHaveBeenCalledOnce();
  expect(picker.onAttach).toHaveBeenCalledBefore(picker.onClose);
});

it("toggles on click and attaches a selected note that the current search hides", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([calendar, checklist])),
  );
  await using _screen = await render(picker.ui);

  await row(checklist.title).click();
  await row(calendar.title).click();
  expect(attach(2).element()).toBeEnabled();
  await row(checklist.title).click();
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(search.element()).toHaveFocus();

  await userEvent.keyboard("tighten");
  expect(row(calendar.title).query()).toBeNull();
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  await attach(1).click();
  expect(picker.onAttach).toHaveBeenCalledExactlyOnceWith([calendarRef]);
  expect(picker.onClose).toHaveBeenCalledOnce();
  expect(picker.onAttach).toHaveBeenCalledBefore(picker.onClose);
});

it.each(["Enter", "footer"] as const)(
  "attaches the highlighted note with %s when none is selected",
  async (action) => {
    using picker = setup();
    using _rpc = answerRpc(WS_METHODS.issuesList, () =>
      Effect.succeed(issueAnswer([calendar, checklist])),
    );
    await using _screen = await render(picker.ui);

    await expect.element(attach(1)).toBeEnabled();
    await userEvent.keyboard("{ArrowDown}");
    if (action === "Enter") await userEvent.keyboard("{Enter}");
    else await attach(1).click();

    expect(picker.onAttach).toHaveBeenCalledExactlyOnceWith([calendarRef]);
    expect(picker.onClose).toHaveBeenCalledOnce();
    expect(picker.onAttach).toHaveBeenCalledBefore(picker.onClose);
  },
);

it("closes on Escape without attaching any selected note", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  await using _screen = await render(picker.ui);

  await expect.element(attach(1)).toBeEnabled();
  await userEvent.keyboard("{Tab}{Escape}{Escape}");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "true");
  expect(picker.onAttach).not.toHaveBeenCalled();
  expect(picker.onClose).toHaveBeenCalledOnce();
});

it.each(["notes", "empty"] as const)(
  "shows the loading row until the list settles on %s",
  async (result) => {
    using picker = setup();
    const reply = Promise.withResolvers<IssueListResult>();
    using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.promise(() => reply.promise));
    await using screen = await render(picker.ui);

    const loading = screen.getByText("Loading notes", { exact: true });
    await expect.element(loading).toBeVisible();
    expect(row(checklist.title).query()).toBeNull();
    expect(screen.getByText("No open notes", { exact: true }).query()).toBeNull();
    expect(attach(0).element()).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(picker.onAttach).not.toHaveBeenCalled();
    expect(picker.onClose).not.toHaveBeenCalled();
    await act(() => reply.resolve(issueAnswer(result === "notes" ? [checklist] : [])));
    if (result === "notes") await expect.element(row(checklist.title)).toBeVisible();
    else await expect.element(screen.getByText("No open notes", { exact: true })).toBeVisible();
    expect(loading.query()).toBeNull();
  },
);

it("offers New note when the project only has done notes and opens quick capture", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([done])));
  await using screen = await render(picker.ui);

  await expect.element(screen.getByText("No open notes", { exact: true })).toBeVisible();
  expect(screen.getByText("No notes match", { exact: true }).query()).toBeNull();
  expect(attach(0).element()).toBeDisabled();
  const newNote = screen.getByRole("button", { name: "New note", exact: true });
  await userEvent.tab();
  expect(newNote.element()).toHaveFocus();
  await userEvent.keyboard("{Enter}");

  const capture = page.getByRole("dialog", { name: "New note", exact: true });
  await expect.element(capture).toBeVisible();
  expect(picker.onAttach).not.toHaveBeenCalled();
  await capture.getByRole("button", { name: "Close", exact: true }).first().click();
});

it("keeps a query with no matches and re-enables attach when the query is cleared", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  await using screen = await render(picker.ui);

  await expect.element(attach(1)).toBeEnabled();
  await userEvent.keyboard("release absent");
  expect(search.element()).toHaveValue("release absent");
  expect(screen.getByText("No notes match", { exact: true }).element()).toBeVisible();
  expect(screen.getByRole("button", { name: "New note", exact: true }).query()).toBeNull();
  expect(attach(0).element()).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(picker.onAttach).not.toHaveBeenCalled();
  expect(picker.onClose).not.toHaveBeenCalled();
  await search.fill("");
  await expect.element(row(checklist.title)).toBeVisible();
  expect(attach(1).element()).toBeEnabled();
});

it.each(["notes", "error"] as const)(
  "retries a failed request once and settles on %s",
  async (result) => {
    using picker = setup();
    const retried = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const firstError = new IssueOperationError({ operation: "list", detail: "Notes unavailable" });
    const secondError = new IssueOperationError({
      operation: "list",
      detail: "Notes still unavailable",
    });
    const request = vi
      .fn<(input: IssueListInput) => Effect.Effect<IssueListResult, IssueOperationError>>()
      .mockReturnValueOnce(Effect.fail(firstError))
      .mockReturnValueOnce(
        Effect.promise(() => {
          retried.resolve();
          return reply.promise;
        }).pipe(
          Effect.andThen(
            result === "notes"
              ? Effect.succeed(issueAnswer([checklist]))
              : Effect.fail(secondError),
          ),
        ),
      );
    using _rpc = answerRpc(WS_METHODS.issuesList, request);
    await using screen = await render(picker.ui);

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Issue operation list failed: Notes unavailable");
    expect(attach(0).element()).toBeDisabled();
    const retry = screen.getByRole("button", { name: "Retry", exact: true });
    await act(() => {
      const button = retry.element() as HTMLButtonElement;
      button.click();
      button.click();
    });
    await expect.element(screen.getByText("Loading notes", { exact: true })).toBeVisible();
    // The loading state shows before the request is sent.
    await retried.promise;
    expect(request).toHaveBeenCalledTimes(2);
    await act(() => reply.resolve());
    if (result === "notes") {
      await expect.element(row(checklist.title)).toBeVisible();
      expect(screen.getByRole("alert").query()).toBeNull();
    } else {
      await expect
        .element(screen.getByRole("alert"))
        .toHaveTextContent("Issue operation list failed: Notes still unavailable");
      expect(retry.element()).toBeEnabled();
    }
  },
);

it("retries a folder error returned with an empty list", async () => {
  using picker = setup();
  const request = vi
    .fn((_input: IssueListInput) => Effect.succeed(issueAnswer([checklist])))
    .mockReturnValueOnce(
      Effect.succeed(
        issueAnswer(
          [],
          [
            {
              projectId: PROJECT_ID,
              projectTitle: "Widgets",
              message: "Unable to read the notes folder",
            },
          ],
        ),
      ),
    );
  using _rpc = answerRpc(WS_METHODS.issuesList, request);
  await using screen = await render(picker.ui);

  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Unable to read the notes folder");
  await screen.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(row(checklist.title)).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
});

it("shows the keyboard hints and a plain Attach while nothing can be attached", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([])));
  await using screen = await render(picker.ui);

  await expect.element(screen.getByText("No open notes", { exact: true })).toBeVisible();
  const footer = screen.getByRole("button", { name: "Attach", exact: true });
  await expect.element(footer).toBeDisabled();
  const hints = footer.element().closest('[data-slot="command-footer"]')?.textContent ?? "";
  expect(hints).toContain("TabSelect");
  expect(hints).toContain("↑↓Move");
  expect(hints).toContain("EscClose");
});

it("shows Untitled note, not the id, for a note without a title", async () => {
  using picker = setup();
  const id = "2026-12-01-ab12cd34";
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([openNote(id, id, "2026-06-12T18:08:00.000Z", {})])),
  );
  await using screen = await render(picker.ui);

  await expect.element(row("Untitled note")).toBeVisible();
  expect(screen.getByText(id).query()).toBeNull();
});

function rgba(color: string): [number, number, number, number] {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = color;
  context.clearRect(0, 0, 1, 1);
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!, a! / 255];
}

function contrastRatio(foreground: string, background: string): number {
  const [br, bg, bb, ba] = rgba(background);
  const [fr, fg, fb, fa] = rgba(foreground);
  const over = (top: number, bottom: number, alpha: number) => top * alpha + bottom * (1 - alpha);
  const luminance = (channels: ReadonlyArray<number>) => {
    const [r, g, b] = channels.map((channel) => {
      const unit = channel / 255;
      return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const surface = [br, bg, bb].map((channel) => over(channel, 0, ba));
  const text = [fr, fg, fb].map((channel, index) => over(channel, surface[index]!, fa));
  const [light, dark] = [luminance(text), luminance(surface)].toSorted((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

it("keeps the highlighted Untitled note row readable in Ember dark", async () => {
  using picker = setup();
  const root = document.documentElement;
  const previousTheme = root.dataset.themeId ?? "system";
  const wasDark = root.classList.contains("dark");
  applyThemePalette("ember", "dark");
  root.classList.add("dark");
  using _theme = {
    [Symbol.dispose]: () => {
      applyThemePalette(previousTheme, wasDark ? "dark" : "light");
      root.classList.toggle("dark", wasDark);
    },
  };
  const id = "2026-12-01-ab12cd34";
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([openNote(id, id, "2026-06-12T18:08:00.000Z", {})])),
  );
  await using _screen = await render(picker.ui);

  const option = row("Untitled note");
  await expect.element(option).toHaveAttribute("data-active", "true");
  const surface = getComputedStyle(option.element()).backgroundColor;
  const title = option.getByText("Untitled note", { exact: true }).element();
  const meta = option.getByText("Open", { exact: true }).element();
  expect(contrastRatio(getComputedStyle(title).color, surface)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(getComputedStyle(meta).color, surface)).toBeGreaterThanOrEqual(4.5);
});

const LAPTOP_ID = EnvironmentId.make("laptop");
const DEVBOX_ID = EnvironmentId.make("devbox");

/** `addSecondEnvironment` has no option for a server that takes notes; Devbox never connects. */
function otherMachines(options: {
  readonly laptopTakesNotes: boolean;
  readonly devboxStillConnecting?: boolean;
}) {
  const { connect } = fakeDriver;
  const takingNotes = (config: ServerConfig): ServerConfig => ({
    ...config,
    environment: {
      ...config.environment,
      platform: { ...config.environment.platform, machine: "laptop" },
      capabilities: { ...config.environment.capabilities, issues: true },
    },
  });
  return vi.spyOn(fakeDriver, "connect").mockImplementation((entry) => {
    if (entry.target.environmentId === DEVBOX_ID) {
      if (options.devboxStillConnecting) return Effect.never;
      return Effect.fail(
        new ConnectionBlockedError({ reason: "configuration", detail: "Devbox is off." }),
      );
    }
    if (entry.target.environmentId !== LAPTOP_ID || !options.laptopTakesNotes) {
      return connect(entry);
    }
    return connect(entry).pipe(
      Effect.map(({ session, ...lease }) => ({
        ...lease,
        session: {
          ...session,
          initialConfig: session.initialConfig.pipe(Effect.map(takingNotes)),
          subscribeServerConfig: () =>
            session
              .subscribeServerConfig()
              .pipe(
                Stream.map((event) =>
                  event.type === "snapshot"
                    ? { ...event, config: takingNotes(event.config) }
                    : event,
                ),
              ),
        },
      })),
    );
  });
}

async function addLaptop(
  list: (input: IssueListInput) => Effect.Effect<IssueListResult, IssueOperationError>,
  label = "Laptop",
) {
  return addSecondEnvironment([], {
    environmentId: LAPTOP_ID,
    label,
    answers: { [WS_METHODS.issuesList]: list },
  });
}

async function addDevbox() {
  const connectionId = "fake-devbox";
  const target = { environmentId: DEVBOX_ID, label: "Devbox", connectionId };
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget(target),
      profile: new BearerConnectionProfile({
        ...target,
        httpBaseUrl: "https://devbox.test",
        wsBaseUrl: "wss://devbox.test",
      }),
      credential: new BearerConnectionCredential({ token: "fake" }),
    }),
  );
  return {
    [Symbol.asyncDispose]: async () => {
      await runAtomCommand(appAtomRegistry, environmentCatalog.remove, DEVBOX_ID);
    },
  };
}

const laptopChecklist = openNote(
  "checklist",
  "Charge the travel battery",
  "2026-06-12T18:07:00.000Z",
  { projectId: ProjectId.make("laptop-project"), repository: "acme/widgets" },
);
const searching = () => page.getByText("Searching your other machines", { exact: true });
const notSearched = (names: string) => page.getByText(`Not searched: ${names}`, { exact: true });
const retry = page.getByRole("button", { name: "Retry" });
const unreadable = new IssueOperationError({
  operation: "list",
  detail: "The notes folder could not be read.",
});

it("lists another machine's notes beside this project's, marked with its machine", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  const laptopList = vi.fn((_input: IssueListInput) =>
    Effect.succeed(issueAnswer([laptopChecklist])),
  );
  await using _laptop = await addLaptop(laptopList);
  await using _screen = await render(picker.ui);

  const remote = row(laptopChecklist.title);
  await expect.element(remote).toBeVisible();
  await expect.element(row(checklist.title)).toBeVisible();
  expect(laptopList).toHaveBeenCalledExactlyOnceWith(
    { state: "open", host: "notes", limit: 200, sort: "created" },
    LAPTOP_ID,
  );
  const marked = remote.getByText("acme/widgets · Open · Laptop", { exact: true }).element();
  expect(marked.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(marked.querySelector("svg")?.classList).toContain("lucide-laptop");
  const unmarked = row(checklist.title)
    .getByText("acme/widgets · 2 images · Open", { exact: true })
    .element();
  expect(unmarked.querySelector("svg")).toBeNull();
  expect(marked.getBoundingClientRect().height).toBe(unmarked.getBoundingClientRect().height);
  await expect.element(searching()).not.toBeInTheDocument();
  expect(page.getByText(/^Not searched/).query()).toBeNull();

  await remote.click();
  await attach(1).click();
  expect(picker.onAttach).toHaveBeenCalledExactlyOnceWith([
    {
      environmentId: LAPTOP_ID,
      projectId: "laptop-project",
      tracker: "notes",
      host: "notes",
      scope: "notes",
      key: "checklist",
      title: "Charge the travel battery",
    },
  ]);
});

it("keeps this machine's rows while another is silent, and asks it again after it fails", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  const here = vi.fn(() => Effect.succeed(issueAnswer([checklist])));
  using _rpc = answerRpc(WS_METHODS.issuesList, here);
  const silence = Promise.withResolvers<void>();
  const laptopList = vi
    .fn<(input: IssueListInput) => Effect.Effect<IssueListResult, IssueOperationError>>()
    .mockReturnValue(Effect.succeed(issueAnswer([laptopChecklist])))
    .mockReturnValueOnce(
      Effect.promise(() => silence.promise).pipe(Effect.andThen(Effect.fail(unreadable))),
    );
  await using _laptop = await addLaptop(laptopList);
  await using _screen = await render(picker.ui);

  await expect.element(row(checklist.title)).toBeVisible();
  await expect.element(searching()).toBeVisible();
  expect(searching().element()).toHaveAttribute("role", "status");
  expect(page.getByText(/^Not searched/).query()).toBeNull();
  await row(checklist.title).click();
  expect(attach(1).element()).toBeEnabled();

  await act(() => silence.resolve());
  await expect.element(notSearched("Laptop")).toBeVisible();
  await expect.element(searching()).not.toBeInTheDocument();
  await expect.element(row(checklist.title)).toBeVisible();

  await retry.click();
  await expect.element(row(laptopChecklist.title)).toBeVisible();
  await expect.element(notSearched("Laptop")).not.toBeInTheDocument();
  expect(retry.query()).toBeNull();
  expect(laptopList).toHaveBeenCalledTimes(2);
  expect(here).toHaveBeenCalledOnce();
  expect(search.element()).toHaveFocus();
});

it("does not silently drop a machine whose refetch fails while its earlier rows stay", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  const laptopList = vi
    .fn<(input: IssueListInput) => Effect.Effect<IssueListResult, IssueOperationError>>()
    .mockReturnValue(Effect.succeed(issueAnswer([laptopChecklist])))
    .mockReturnValueOnce(Effect.succeed(issueAnswer([laptopChecklist])))
    .mockReturnValueOnce(Effect.fail(unreadable));
  await using _laptop = await addLaptop(laptopList);
  await using _screen = await render(picker.ui);

  await expect.element(row(laptopChecklist.title)).toBeVisible();
  await act(() => refreshIssueLists(LAPTOP_ID));
  await expect.element(notSearched("Laptop")).toBeVisible();
  await expect.element(row(laptopChecklist.title)).toBeVisible();

  await retry.click();
  await expect.element(notSearched("Laptop")).not.toBeInTheDocument();
  expect(retry.query()).toBeNull();
  expect(laptopList).toHaveBeenCalledTimes(3);
});

it("keeps searching, not empty, while another machine is still connecting", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true, devboxStillConnecting: true });
  const here = vi.fn(() => Effect.succeed(issueAnswer([])));
  using _rpc = answerRpc(WS_METHODS.issuesList, here);
  await using _devbox = await addDevbox();
  await using _screen = await render(picker.ui);

  await vi.waitFor(() => expect(here).toHaveBeenCalled());
  await expect.element(page.getByText("Loading notes", { exact: true })).toBeVisible();
  expect(page.getByText("No open notes", { exact: true }).query()).toBeNull();
  expect(page.getByText(/^Not searched/).query()).toBeNull();
});

it("shows this machine's failure with Retry under the other machines' notes", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  const here = vi
    .fn((): Effect.Effect<IssueListResult, IssueOperationError> =>
      Effect.succeed(issueAnswer([checklist])),
    )
    .mockImplementationOnce(() => Effect.fail(unreadable));
  using _rpc = answerRpc(WS_METHODS.issuesList, here);
  await using _laptop = await addLaptop(() => Effect.succeed(issueAnswer([laptopChecklist])));
  await using _screen = await render(picker.ui);

  await expect.element(row(laptopChecklist.title)).toBeVisible();
  const alert = page.getByRole("alert");
  await expect
    .element(alert)
    .toHaveTextContent("Issue operation list failed: The notes folder could not be read.");
  expect(alert.element().getBoundingClientRect().top).toBeGreaterThan(
    row(laptopChecklist.title).element().getBoundingClientRect().bottom,
  );
  expect(page.getByText("No open notes", { exact: true }).query()).toBeNull();

  await retry.click();
  await expect.element(row(checklist.title)).toBeVisible();
  await expect.element(alert).not.toBeInTheDocument();
});

it("names every machine it could not search and keeps the rows it has", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  await using _laptop = await addLaptop(() =>
    Effect.succeed(
      issueAnswer(
        [laptopChecklist],
        [
          {
            projectId: ProjectId.make("laptop-project"),
            projectTitle: "Widgets",
            message: "One folder is unreadable.",
          },
        ],
      ),
    ),
  );
  await using _devbox = await addDevbox();
  await using _screen = await render(picker.ui);

  await expect.element(row(laptopChecklist.title)).toBeVisible();
  await expect.element(row(checklist.title)).toBeVisible();
  await expect
    .element(page.getByText(/^Not searched: (Laptop, Devbox|Devbox, Laptop)$/))
    .toBeVisible();
  // Neither failed to answer, so there is nothing to ask again.
  expect(retry.query()).toBeNull();
});

it("says No open notes only once every machine has settled, and names one without notes", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: false });
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([])));
  const laptopList = vi.fn(() => Effect.succeed(issueAnswer([laptopChecklist])));
  await using _laptop = await addLaptop(laptopList);
  await using _screen = await render(picker.ui);

  await expect.element(notSearched("Laptop")).toBeVisible();
  await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "New note" })).toBeVisible();
  expect(laptopList).not.toHaveBeenCalled();
  expect(retry.query()).toBeNull();
});

it("waits for a silent machine before saying the list is empty", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([])));
  const silence = Promise.withResolvers<IssueListResult>();
  const laptopList = vi.fn(() => Effect.promise(() => silence.promise));
  await using _laptop = await addLaptop(laptopList);
  await using _screen = await render(picker.ui);

  await vi.waitFor(() => expect(laptopList).toHaveBeenCalled());
  await expect.element(page.getByText("Loading notes", { exact: true })).toBeVisible();
  expect(page.getByText("No open notes", { exact: true }).query()).toBeNull();

  await act(() => silence.resolve(issueAnswer([])));
  await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();
});

it("fits a long machine name at phone width and lets a tap select the row", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 760);
  using _viewport = {
    [Symbol.dispose]: () => void page.viewport(innerWidth, innerHeight),
  };
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  const label = "Workshop laptop by the far window with the cracked hinge and two stickers";
  await using _laptop = await addLaptop(
    () => Effect.succeed(issueAnswer([laptopChecklist])),
    label,
  );
  await using _screen = await render(picker.ui);

  const remote = row(laptopChecklist.title);
  await expect.element(remote).toBeVisible();
  // The composer is narrower than the phone, and the key hints pushed Attach off its edge.
  const hints = document.querySelector('[data-slot="command-footer"] > span');
  expect(hints?.textContent).toContain("Move");
  expect(hints).not.toBeVisible();
  const line = remote.getByText(`acme/widgets · Open · ${label}`, { exact: true }).element();
  expect(line.scrollWidth).toBeGreaterThan(line.clientWidth);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  expect(remote.element().getBoundingClientRect().right).toBeLessThanOrEqual(390);
  await remote.click();
  expect(remote.element()).toHaveAttribute("aria-selected", "true");
});

it("offers to open a sent note on the machine it came from", async () => {
  using _picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  await using _laptop = await addLaptop(() => Effect.succeed(issueAnswer([])));
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, threadWithHistory("note-picker", 0).id);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <TimelineRowCtx value={{ threadRef } as ContextType<typeof TimelineRowCtx>}>
        <OpenSentNoteAction
          note={{
            ...checklistRef,
            environmentId: LAPTOP_ID,
            projectId: ProjectId.make("laptop-project"),
          }}
        />
      </TimelineRowCtx>
    </AppAtomRegistryProvider>,
    { router: "/" },
  );

  const link = screen.getByRole("link", { name: "Open note" });
  await expect.element(link).toBeVisible();
  const url = new URL(link.element().getAttribute("href")!, window.location.origin);
  expect(Object.fromEntries(url.searchParams)).toStrictEqual({
    environmentId: LAPTOP_ID,
    projectId: "laptop-project",
    key: checklistRef.key,
  });
});

it("reads another machine's note afresh for sending, naming its files", async () => {
  using picker = setup();
  using _machines = otherMachines({ laptopTakesNotes: true });
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([])));
  let body = "before the edit";
  let attachments: ReadonlyArray<{ name: string }> | undefined = [{ name: "battery.png" }];
  const detail = vi.fn(() =>
    Effect.succeed({
      ...laptopChecklist,
      body,
      ...(attachments ? { attachments } : {}),
    } as unknown as IssueDetail),
  );
  await using _laptop = await addSecondEnvironment([], {
    environmentId: LAPTOP_ID,
    label: "Laptop",
    answers: {
      [WS_METHODS.issuesList]: () => Effect.succeed(issueAnswer([laptopChecklist])),
      [WS_METHODS.issuesDetail]: detail,
    },
  });
  await using _screen = await render(picker.ui);
  await expect.element(row(laptopChecklist.title)).toBeVisible();

  const ref = {
    ...checklistRef,
    environmentId: LAPTOP_ID,
    projectId: ProjectId.make("laptop-project"),
  };
  await fetchNoteText(ref, new AbortController().signal);
  body = "after the edit";

  expect(await fetchNoteText(ref, new AbortController().signal)).toStrictEqual({
    title: "Charge the travel battery",
    state: { category: "open", name: "Open" },
    repository: "acme/widgets",
    body: "after the edit",
    url: laptopChecklist.url,
    fileNames: ["battery.png"],
  });
  attachments = undefined;
  expect((await fetchNoteText(ref, new AbortController().signal)).fileNames).toBeNull();
  expect(detail).toHaveBeenLastCalledWith(
    {
      projectId: "laptop-project",
      tracker: "notes",
      host: "notes",
      scope: "notes",
      key: "checklist",
    },
    LAPTOP_ID,
  );
});
