import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { Route as RootRoute } from "~/routes/__root";

import { act, render } from "../../../../test/render";
import { InstructionDialogHost, openInstructionDialog } from "./InstructionDialogHost";

const environmentId = EnvironmentId.make("devbox-env");
const driver = ThreadId.make("thread:checkout:driver");
const other = ThreadId.make("thread:other");

const state = vi.hoisted(() => ({
  mounts: [] as string[],
  close: null as (() => void) | null,
}));

vi.mock("./InstructionDialog", async () => {
  const { useEffect } = await import("react");
  return {
    InstructionDialog: (props: {
      environmentId: string;
      threadId: string;
      threadTitle: string;
      slug?: string;
      onClose: () => void;
    }) => {
      state.close = props.onClose;
      useEffect(() => {
        state.mounts.push(props.threadId);
      }, [props.threadId]);
      return (
        <div
          data-instruction-dialog=""
          data-environment={props.environmentId}
          data-thread={props.threadId}
          data-title={props.threadTitle}
          data-slug={props.slug ?? "(none)"}
        >
          <button type="button" onClick={props.onClose}>
            stub close
          </button>
        </div>
      );
    },
  };
});

// The target lives in a module-level atom, so each test closes what it opened.
function resetDialog(): AsyncDisposable {
  state.mounts = [];
  return {
    async [Symbol.asyncDispose]() {
      const close = state.close;
      state.close = null;
      if (close !== null) await act(() => close());
    },
  };
}

const renderHost = () =>
  render(
    <AppAtomRegistryProvider>
      <InstructionDialogHost />
    </AppAtomRegistryProvider>,
  );

const shown = (screen: Awaited<ReturnType<typeof renderHost>>) =>
  screen.container.ownerDocument.querySelector<HTMLElement>("[data-instruction-dialog]");

describe("InstructionDialogHost", () => {
  it("renders no dialog until one is opened", async () => {
    await using _reset = resetDialog();
    await using screen = await renderHost();
    expect(shown(screen)).toBeNull();
  });

  it("opens the dialog for the thread, title and run it was given", async () => {
    await using _reset = resetDialog();
    await using screen = await renderHost();
    await act(() =>
      openInstructionDialog({
        environmentId,
        threadId: driver,
        threadTitle: "Checkout driver",
        slug: "checkout",
      }),
    );
    const dialog = shown(screen);
    expect(dialog?.dataset).toMatchObject({
      environment: "devbox-env",
      thread: "thread:checkout:driver",
      title: "Checkout driver",
      slug: "checkout",
    });
  });

  it("passes no run when the target has none", async () => {
    await using _reset = resetDialog();
    await using screen = await renderHost();
    await act(() =>
      openInstructionDialog({ environmentId, threadId: other, threadTitle: "Some thread" }),
    );
    expect(shown(screen)?.dataset.slug).toBe("(none)");
  });

  it("removes the dialog when it closes, and opens again for the same thread", async () => {
    await using _reset = resetDialog();
    await using screen = await renderHost();
    const target = { environmentId, threadId: driver, threadTitle: "Checkout driver" };
    await act(() => openInstructionDialog(target));
    await act(() => shown(screen)?.querySelector("button")?.click());
    expect(shown(screen)).toBeNull();
    await act(() => openInstructionDialog(target));
    expect(shown(screen)?.dataset.thread).toBe(driver);
  });

  it("shows the newest target when a second thread is opened while one is open", async () => {
    await using _reset = resetDialog();
    await using screen = await renderHost();
    await act(() =>
      openInstructionDialog({ environmentId, threadId: driver, threadTitle: "Checkout driver" }),
    );
    await act(() =>
      openInstructionDialog({ environmentId, threadId: other, threadTitle: "Some thread" }),
    );
    expect(
      screen.container.ownerDocument.querySelectorAll("[data-instruction-dialog]"),
    ).toHaveLength(1);
    expect(shown(screen)?.dataset).toMatchObject({ thread: "thread:other", title: "Some thread" });
    expect(state.mounts).toEqual([driver, other]);
  });

  // Menus and commands only set the target, so nothing shows unless the root mounts the host.
  it("is mounted by the root route", async () => {
    await using _reset = resetDialog();
    const root = createRootRoute({ component: RootRoute.options.component! });
    const router = createRouter({
      // /welcome mounts the app's hosts without the first-run gate or a server connection.
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/welcome", component: () => null }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/welcome"] }),
      context: { authGateState: { status: "hosted-static" } },
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <RouterProvider router={router} />
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await act(() =>
      openInstructionDialog({ environmentId, threadId: driver, threadTitle: "Checkout driver" }),
    );

    await expect.poll(() => shown(screen)?.dataset.thread).toBe(driver);
  });
});
