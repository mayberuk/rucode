import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: ({ threadRef }) => ({
    openMenu: () => openMenu(threadRef?.threadId),
    closeMenu: () => {},
    readMenu: () => null,
  }),
}));

const coordinatorHomes = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock(import("../coordinator/useCoordinator"), async (importOriginal) => ({
  ...(await importOriginal()),
  useCoordinatorHomes: (() => coordinatorHomes.current) as never,
}));

vi.mock(import("../../state/server"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const original = await importOriginal();
  const config = Atom.make({ settings: { chiefThreadId: "chief-thread" } });
  return {
    ...original,
    serverEnvironment: { ...original.serverEnvironment, configValueAtom: () => config as never },
  };
});

import { render } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it("heads a coordinator's thread with its name instead of a project and title", async () => {
  coordinatorHomes.current = [
    { environmentId: "environment", threadId: "thread", profile: { name: "Work" } },
  ];
  await using screen = await render(header("Work coordinator"));

  await expect.element(screen.getByRole("heading", { name: "Work", exact: true })).toBeVisible();
  await expect.element(screen.getByText(/^coordinator ·/)).toBeVisible();
  await screen.getByRole("button", { name: "Thread actions for Work" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
  coordinatorHomes.current = [];
  openMenu.mockClear();
});

it("heads Chief's chat with its name and no repository, branch, parent or title", async () => {
  const project = {
    environmentId: EnvironmentId.make("environment"),
    id: "project",
    title: "plain-repository",
    workspaceRoot: "/work/plain-repository",
    scripts: [],
  } as unknown as EnvironmentProject;
  const chat = (threadId: string) => (
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make(threadId)}
      activeThreadTitle="A generated title"
      isServerThread
      activeProject={project}
      originTitle="Parent chat"
      originDescription={null}
      onOpenOrigin={() => {}}
      rightPanelOpen={false}
      onNewThreadInProject={() => {}}
    />
  );
  await using screen = await render(chat("chief-thread"));

  await expect.element(screen.getByRole("heading", { name: "Chief", exact: true })).toBeVisible();
  expect(screen.container.textContent).toBe("Chief");
  await screen.getByRole("button", { name: "Thread actions for Chief" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
  openMenu.mockClear();

  await screen.rerender(chat("thread"));
  await expect.element(screen.getByText("plain-repository")).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "A generated title" })).toBeVisible();
});

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("does not open the current thread's menu when the parent is right-clicked", async () => {
  openMenu.mockClear();
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Child thread"
      isServerThread
      activeProject={null}
      originTitle="Parent thread"
      originDescription="Open parent thread: Parent thread"
      onOpenOrigin={() => {}}
      originThreadEnvironmentId={EnvironmentId.make("environment")}
      originThreadId={ThreadId.make("parent")}
      rightPanelOpen={false}
    />,
  );
  await screen
    .getByRole("button", { name: "Open parent thread: Parent thread" })
    .click({ button: "right" });
  expect(openMenu).not.toHaveBeenCalledWith("thread");
  expect(openMenu).toHaveBeenLastCalledWith("parent");

  await screen
    .getByRole("button", { name: "Thread actions for Child thread" })
    .click({ button: "right" });
  expect(openMenu).toHaveBeenLastCalledWith("thread");
});
