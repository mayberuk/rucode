import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { AuthSessionState } from "@t3tools/contracts/auth";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { ReactNode, ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, render, type Screen } from "../../test/render";
import { resetConfirmDialogForTests, confirmDialogsFor } from "~/confirmDialog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ServerUpdateAction,
  ServerUpdatesAction,
  type ServerUpdateTarget,
  OutdatedServerUpdateAction,
  ServerUpdateProgress,
  ServerUpdateWaiting,
  type ServerUpdateOutcome,
  useServerUpdate,
} from "./ServerUpdateAction";
import {
  type ServerUpdateState,
  serverUpdateStateAtom,
} from "@t3tools/client-runtime/state/server";
import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import { useSystemComposerBanners } from "./chat/useSystemComposerBanners";
import { ConfirmDialogHost } from "./ConfirmDialogHost";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const testState = vi.hoisted(() => ({
  updateServer: vi.fn(),
  updateWhenIdle: vi.fn(),
  cancelUpdateWhenIdle: vi.fn(),
  updateState: { status: "idle" } as ServerUpdateState,
  serverConfigsAtom: null as unknown,
  toast: vi.fn(),
  clipboard: vi.fn(),
  sessionAtom: null as unknown,
  serverVersions: new Map<string, string>(),
}));

vi.mock(import("~/hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  useCopyToClipboard: ((options: { onCopy: (context: { command: string }) => void }) => ({
    copyToClipboard: (command: string, context: { command: string }) => {
      testState.clipboard(command);
      options.onCopy(context);
    },
    isCopied: false,
  })) as never,
}));
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => testState.sessionAtom) as never,
    },
    environmentSessionStatesAtom: (() =>
      Atom.make((get) => [get(testState.sessionAtom as typeof sessionAtom)])) as never,
    useEnvironmentScope: (_environmentId, scope) =>
      useAtomValue(
        testState.sessionAtom as typeof sessionAtom,
        (result) => AsyncResult.isSuccess(result) && result.value.scopes?.includes(scope) === true,
      ),
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map(
      [...testState.serverVersions].map(([id, serverVersion]) => [
        id,
        { environment: { serverVersion } },
      ]),
    )) as never,
}));
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      get serverConfigsAtom() {
        return testState.serverConfigsAtom as never;
      },
    },
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateStateAtom: () => Atom.make(testState.updateState),
    },
    environmentUpdateStatesAtom: () => Atom.make([testState.updateState]),
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("~/state/server");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.updateServerWhenIdle
        ? testState.updateWhenIdle
        : command === serverEnvironment.cancelUpdateWhenIdle
          ? testState.cancelUpdateWhenIdle
          : testState.updateServer) as never,
  };
});
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  Link: (({
    params,
    to: _to,
    ...props
  }: ComponentProps<"a"> & { params: { threadId: string }; to: string }) => (
    <a {...props} href={`#${params.threadId}`} />
  )) as never,
  useNavigate: (() => vi.fn()) as never,
  useRouter: (() => ({ latestLocation: { pathname: "/" } })) as never,
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: testState.toast } };
});

const decodeSessionState = Schema.decodeUnknownSync(AuthSessionState);

const legacyAuth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "t3_session",
} as const;

const currentSession = {
  authenticated: true,
  scopes: ["environment:maintain"],
  auth: {
    ...legacyAuth,
    serverUpdateScope: "environment:maintain",
  },
} as const satisfies AuthSessionState;

const success = (method: "boot-service" | "desktop-app" = "boot-service", version = "0.0.31") =>
  AsyncResult.success({ targetVersion: version, method });

let sessionAtom: Atom.Writable<SessionResult>;

function setSession(session: SessionResult) {
  appAtomRegistry.set(sessionAtom, session);
}

function setup(): Disposable {
  testState.updateServer.mockReset();
  testState.updateWhenIdle.mockReset();
  testState.cancelUpdateWhenIdle.mockReset();
  testState.updateState = { status: "idle" };
  testState.serverConfigsAtom = Atom.make(new Map());
  testState.toast.mockReset();
  testState.clipboard.mockReset();
  testState.serverVersions.clear();
  sessionAtom = Atom.make<SessionResult>(AsyncResult.success(currentSession));
  testState.sessionAtom = sessionAtom;
  resetConfirmDialogForTests();
  return { [Symbol.dispose]: resetConfirmDialogForTests };
}

function renderUpdate(element: ReactNode) {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>{element}</RegistryContext.Provider>,
  );
}

function button(screen: Screen, name?: string) {
  const buttons = [...screen.container.querySelectorAll("button")];
  return name === undefined
    ? buttons[0]
    : buttons.find((element) => element.textContent?.trim() === name);
}

async function click(screen: Screen, name?: string) {
  await act(async () => button(screen, name)!.click());
}

function renderAction(props: Partial<Parameters<typeof ServerUpdateAction>[0]> = {}) {
  return renderUpdate(
    <ServerUpdateAction
      environmentId={"env-test" as EnvironmentId}
      serverLabel="Test server"
      selfUpdate="boot-service"
      targetVersion="0.0.31"
      {...props}
    />,
  );
}

describe("ServerUpdateAction", () => {
  it.each([
    { serverUpdateScope: undefined, scopes: ["orchestration:operate"], allowed: true },
    {
      serverUpdateScope: "environment:maintain",
      scopes: ["orchestration:operate"],
      allowed: false,
    },
  ] as const)(
    "uses the advertised update scope $serverUpdateScope with grant $scopes",
    async ({ serverUpdateScope, scopes, allowed }) => {
      using _state = setup();
      setSession(
        AsyncResult.success(
          decodeSessionState({
            ...currentSession,
            scopes,
            auth: {
              ...legacyAuth,
              ...(serverUpdateScope === undefined ? {} : { serverUpdateScope }),
            },
          }),
        ),
      );
      testState.updateServer.mockResolvedValue(success());

      await using screen = await renderAction();
      expect(button(screen, "Update")!.disabled).toBe(!allowed);
      await click(screen, "Update");

      expect(testState.updateServer).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );
});

describe("ServerUpdatesAction", () => {
  const targets: ReadonlyArray<ServerUpdateTarget> = [
    {
      environmentId: "batch-a" as EnvironmentId,
      serverLabel: "Laptop",
      selfUpdate: "boot-service",
      targetVersion: "0.0.31",
    },
    {
      environmentId: "batch-b" as EnvironmentId,
      serverLabel: "Office",
      selfUpdate: "respawn",
      targetVersion: "0.0.31",
    },
    {
      environmentId: "batch-c" as EnvironmentId,
      serverLabel: "Manual",
      selfUpdate: null,
      targetVersion: "0.0.31",
    },
  ];

  const mount = (batch = targets) => renderUpdate(<ServerUpdatesAction targets={batch} />);

  it("names a failed machine while letting the other machine complete", async () => {
    using _state = setup();
    testState.updateServer
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Download failed"))))
      .mockResolvedValueOnce(success());
    await using screen = await mount();
    await click(screen, "Update all");

    expect(testState.updateServer).toHaveBeenCalledTimes(2);
    expect(testState.toast).toHaveBeenCalledWith({
      type: "error",
      title: "Laptop update failed",
      description: "Download failed",
    });
    expect(testState.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "Office updated" }),
    );
    expect(button(screen, "Update all")!.disabled).toBe(false);
  });

  it("skips a machine whose update would cross Stable and Nightly", async () => {
    using _state = setup();
    testState.serverVersions.set("batch-a", "0.0.30-nightly.20261001.1");
    testState.updateServer.mockResolvedValue(success());
    await using screen = await mount();
    await click(screen, "Update all");

    expect(testState.updateServer).toHaveBeenCalledTimes(1);
    expect(testState.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "Office updated" }),
    );
  });
});

describe("updating while work is running", () => {
  const refusal = (workingThreads: number, runningParts: number) =>
    AsyncResult.failure(
      Cause.fail(
        new ServerSelfUpdateError({
          reason: "Work is running on this server.",
          workInProgress: { workingThreads, runningParts },
        }),
      ),
    );

  const mount = () =>
    renderUpdate(
      <>
        <ServerUpdateAction
          environmentId={"env-test" as EnvironmentId}
          serverLabel="Test server"
          selfUpdate="boot-service"
          targetVersion="0.0.31"
        />
        <ConfirmDialogHost />
      </>,
    );

  const dialog = () => document.querySelector('[role="alertdialog"]');
  const answer = (name: string) =>
    act(async () =>
      [...dialog()!.querySelectorAll("button")]
        .find((element) => element.textContent?.trim() === name)!
        .click(),
    );
  const inputs = () => testState.updateServer.mock.calls.map(([request]) => request.input);
  const dialogButtons = () =>
    [...dialog()!.querySelectorAll("button")].map((element) => element.textContent?.trim());

  it("names the working threads and parts, then re-sends with force", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValueOnce(refusal(1, 2)).mockResolvedValueOnce(success());
    await using screen = await mount();
    await click(screen, "Update");

    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    const text = dialog()!.textContent;
    expect(text).toContain("Restart while work is running?");
    expect(text).toContain("1 thread is working");
    expect(text).toContain("2 branches are running in dispatch");
    expect(text).toContain(
      "Restarting stops them. Threads continue after the restart where they can, and dispatch checks its runs before starting more work.",
    );
    expect(dialogButtons()).toEqual(["Cancel", "Restart anyway"]);
    expect(confirmDialogsFor(window).read()).toMatchObject({ variant: "destructive" });
    expect(testState.updateServer).toHaveBeenCalledTimes(1);
    expect(testState.toast).not.toHaveBeenCalled();

    await answer("Restart anyway");

    expect(inputs()).toEqual([
      { targetVersion: "0.0.31" },
      { targetVersion: "0.0.31", force: true },
    ]);
    expect(testState.updateServer.mock.calls.map(([sent]) => sent.confirmsRunningWork)).toEqual([
      true,
      false,
    ]);
    expect(testState.toast.mock.calls).toEqual([
      [
        {
          type: "success",
          title: "Test server updated",
          description: "Reconnected on t3@0.0.31.",
        },
      ],
    ]);
  });

  it.each([
    { threads: 2, parts: 0, shown: "2 threads are working", absent: "in dispatch" },
    { threads: 0, parts: 1, shown: "1 branch is running in dispatch", absent: "thread is working" },
  ])("names only what is working: $shown", async ({ threads, parts, shown, absent }) => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(threads, parts));
    await using screen = await mount();
    await click(screen, "Update");

    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.textContent).toContain(shown);
    expect(dialog()!.textContent).not.toContain(absent);
    expect(dialog()!.textContent).not.toContain("0 ");
    await answer("Cancel");
  });

  it("sends nothing more on cancel and leaves the update available", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(1, 0));
    await using screen = await mount();
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Cancel");

    expect(testState.updateServer).toHaveBeenCalledTimes(1);
    expect(testState.toast).not.toHaveBeenCalled();
    expect(button(screen, "Update")!.disabled).toBe(false);
    await vi.waitFor(() => expect(dialog()).toBeNull());

    await click(screen, "Update");
    expect(testState.updateServer).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Cancel");
  });

  it.each([
    {
      name: "another reason",
      result: AsyncResult.failure(Cause.fail(new Error("Download failed"))),
    },
    { name: "an empty refusal", result: refusal(0, 0) },
  ])("shows $name as a plain failure", async ({ result }) => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(result);
    await using screen = await mount();
    await click(screen, "Update");

    expect(testState.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", title: "Test server update failed" }),
    );
    expect(dialog()).toBeNull();
    expect(testState.updateServer).toHaveBeenCalledTimes(1);
  });

  it("reports a failed forced update without asking again", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(1, 0));
    await using screen = await mount();
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Restart anyway");

    expect(testState.updateServer).toHaveBeenCalledTimes(2);
    expect(testState.toast.mock.calls).toEqual([
      [
        {
          type: "error",
          title: "Test server update failed",
          description: "Server update failed: Work is running on this server.",
        },
      ],
    ]);
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("keeps Confirm on a confirm that names no action", async () => {
    using _state = setup();
    await using screen = await renderUpdate(
      <>
        <ServerUpdateAction
          environmentId={"env-test" as EnvironmentId}
          serverLabel="Test server"
          selfUpdate="desktop-managed"
          desktopAppUpdate
          targetVersion="0.0.31"
        />
        <ConfirmDialogHost />
      </>,
    );
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());

    expect(dialogButtons()).toEqual(["Cancel", "Confirm"]);
    await answer("Cancel");
    expect(testState.updateServer).not.toHaveBeenCalled();
  });

  describe("on a server that can update when idle", () => {
    const canUpdateWhenIdle = () => {
      testState.serverConfigsAtom = Atom.make(
        new Map([["env-test", { environment: { capabilities: { serverUpdateWhenIdle: true } } }]]),
      );
    };

    it.each([
      { name: "Update when idle", forced: [], waits: [{ targetVersion: "0.0.31" }] },
      { name: "Update now anyway", forced: [{ targetVersion: "0.0.31", force: true }], waits: [] },
      { name: "Cancel", forced: [], waits: [] },
    ])("offers the wait first and does only what $name says", async ({ name, forced, waits }) => {
      using _state = setup();
      canUpdateWhenIdle();
      testState.updateServer.mockResolvedValueOnce(refusal(2, 0)).mockResolvedValueOnce(success());
      testState.updateWhenIdle.mockResolvedValue(AsyncResult.success({}));
      await using screen = await mount();
      await click(screen, "Update");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());

      expect(dialog()!.textContent).toContain("Update Test server?");
      expect(dialog()!.textContent).toContain("2 threads are working. Updating now stops them.");
      expect(dialogButtons()).toEqual(["Cancel", "Update now anyway", "Update when idle"]);
      await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Update when idle"));

      await answer(name);
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(inputs()).toEqual([{ targetVersion: "0.0.31" }, ...forced]);
      expect(testState.updateWhenIdle.mock.calls.map(([request]) => request.input)).toEqual(waits);
      expect(testState.toast).toHaveBeenCalledTimes(forced.length);
    });

    it.each([
      {
        name: "ends a failure the server holds",
        heldByServer: true,
        scope: "environment:maintain",
      },
      { name: "shows it to a reader without the button", heldByServer: true, scope: "none" },
      {
        name: "leaves this client's own failure alone",
        heldByServer: false,
        scope: "environment:maintain",
      },
    ])("$name", async ({ heldByServer, scope }) => {
      using _state = setup();
      setSession(
        AsyncResult.success(
          decodeSessionState({
            ...currentSession,
            scopes: scope === "none" ? ["orchestration:read"] : [scope],
          }),
        ),
      );
      await using screen = await renderUpdate(
        <ServerUpdateProgress
          environmentId={"env-test" as EnvironmentId}
          state={{
            status: "failed",
            stage: "installing",
            fromVersion: "0.0.30",
            targetVersion: "0.0.31",
            message: "The backup does not fit.",
            ...(heldByServer ? { heldByServer } : {}),
          }}
        />,
      );
      expect(screen.container.textContent).toContain("The backup does not fit.");
      const canDismiss = heldByServer && scope !== "none";
      expect(screen.container.querySelectorAll("button")).toHaveLength(canDismiss ? 1 : 0);
      if (canDismiss) await click(screen);
      expect(testState.cancelUpdateWhenIdle.mock.calls).toEqual(
        canDismiss ? [[{ environmentId: "env-test", input: {} }]] : [],
      );
    });

    it.each([
      {
        name: "a maintainer dismisses",
        scope: "environment:maintain",
        cancelled: ["env-test", "env-auto"],
      },
      { name: "a reader only sees", scope: "orchestration:read", cancelled: [] },
    ] as const)(
      "$name a failure the server holds in both banners",
      async ({ scope, cancelled }) => {
        using _state = setup();
        setSession(AsyncResult.success(decodeSessionState({ ...currentSession, scopes: [scope] })));
        testState.updateState = {
          status: "failed",
          stage: "installing",
          fromVersion: "0.0.30",
          targetVersion: "0.0.31",
          message: "The backup does not fit.",
          heldByServer: true,
        };
        function Banners() {
          const banners = useSystemComposerBanners({
            activeEnvironment: null,
            activeEnvironmentUnavailable: false,
            activeEnvironmentUnavailableState: null,
            activeThreadEnvironmentId: "env-test" as EnvironmentId,
            serverConfig: null,
            hasMultipleRegisteredEnvironments: false,
            automaticEnvironment: false,
            autoUpdateEnvironments: [
              {
                environmentId: "env-auto",
                label: "Other",
                serverConfig: null,
                connection: { phase: "connected" },
              } as never,
            ],
          });
          return banners.map((banner) => (
            <section key={banner.id}>
              {banner.onDismiss ? (
                <button type="button" onClick={banner.onDismiss}>
                  {banner.dismissLabel}
                </button>
              ) : null}
            </section>
          ));
        }
        await using screen = await renderUpdate(<Banners />);
        expect(screen.container.querySelectorAll("section")).toHaveLength(2);
        const dismissals = [...screen.container.querySelectorAll("button")];
        expect(dismissals).toHaveLength(cancelled.length);
        await act(async () => dismissals.forEach((dismissal) => dismissal.click()));
        expect(
          testState.cancelUpdateWhenIdle.mock.calls.map(([request]) => request.environmentId),
        ).toEqual(cancelled);
      },
    );

    it("names what a waiting update waits for, and can cancel it or update now", async () => {
      using _state = setup();
      canUpdateWhenIdle();
      const work = (id: number, needsAnswer = false) => ({
        threadId: ThreadId.make(`thread:${id}`),
        title: `Thread ${id}`,
        ...(needsAnswer ? { needsAnswer } : {}),
      });
      const state = {
        status: "waiting" as const,
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        waitingFor: [work(1), work(2), work(3), work(4), work(5, true)],
        unreadable: false,
      };
      testState.updateState = state;
      testState.updateServer.mockResolvedValue(refusal(5, 0));
      await using screen = await renderUpdate(
        <>
          <ServerUpdateWaiting
            environmentId={"env-test" as EnvironmentId}
            serverLabel="Test server"
            selfUpdate="boot-service"
            state={state}
          />
          <ConfirmDialogHost />
        </>,
      );
      expect(screen.container.textContent).toContain("Update waiting for 5 threads");
      expect([...screen.container.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
        "Thread 5needs your answer",
        "Thread 1",
        "Thread 2",
        "+2 more",
      ]);
      expect(
        [...screen.container.querySelectorAll("li a")].map((link) => link.getAttribute("href")),
      ).toEqual(["#thread:5", "#thread:1", "#thread:2"]);

      await click(screen, "Cancel");
      expect(testState.cancelUpdateWhenIdle).toHaveBeenCalledWith({
        environmentId: "env-test",
        input: {},
      });

      await click(screen, "Update now");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      expect(dialog()!.textContent).toContain("Update Test server?");
      expect(dialog()!.textContent).toContain("5 threads are working. Updating now stops them.");
      expect(dialogButtons()).toEqual(["Cancel", "Update now anyway"]);
      await answer("Cancel");
      expect(inputs()).toEqual([{ targetVersion: state.targetVersion }]);
      await vi.waitFor(() => expect(dialog()).toBeNull());

      await click(screen, "Update now");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      await answer("Update now anyway");
      expect(inputs().at(-1)).toEqual({ targetVersion: state.targetVersion, force: true });
      expect(testState.updateWhenIdle).not.toHaveBeenCalled();
    });
  });

  it("reports a declined update as neither failed nor updated to a caller that tallies outcomes", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(1, 0));
    const outcomes: Array<Promise<ServerUpdateOutcome>> = [];
    function Run() {
      const update = useServerUpdate();
      return (
        <button
          type="button"
          onClick={() =>
            outcomes.push(
              update(
                {
                  environmentId: "env-test" as EnvironmentId,
                  serverLabel: "Test server",
                  selfUpdate: "boot-service",
                  targetVersion: "0.0.31",
                },
                { quiet: true },
              ),
            )
          }
        >
          Run
        </button>
      );
    }
    await using screen = await renderUpdate(
      <>
        <Run />
        <ConfirmDialogHost />
      </>,
    );
    await click(screen, "Run");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Cancel");

    expect(await outcomes[0]).toEqual({ status: "declined" });
  });

  it("offers the same confirm for a host that needs updating before it can connect", async () => {
    using _state = setup();
    const stateAtom = serverUpdateStateAtom("env-test" as EnvironmentId);
    using _mounted = { [Symbol.dispose]: appAtomRegistry.mount(stateAtom) };
    testState.updateServer
      .mockImplementationOnce(async () => {
        appAtomRegistry.set(stateAtom, {
          status: "failed",
          stage: "downloading",
          fromVersion: "0.0.30",
          targetVersion: "0.0.31",
          message: "Work is running on this server.",
        });
        return refusal(1, 0);
      })
      .mockResolvedValueOnce(success());
    await using screen = await renderUpdate(
      <>
        <OutdatedServerUpdateAction
          environmentId={"env-test" as EnvironmentId}
          serverLabel="Test server"
          fromVersion={undefined}
          targetVersion="0.0.31"
          switchedOn
        />
        <ConfirmDialogHost />
      </>,
    );
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(appAtomRegistry.get(stateAtom)).toEqual({ status: "idle" });
    expect(dialogButtons()).toEqual(["Cancel", "Restart anyway"]);
    await answer("Restart anyway");

    expect(inputs()).toEqual([
      { targetVersion: "0.0.31" },
      { targetVersion: "0.0.31", force: true },
    ]);
  });
});
