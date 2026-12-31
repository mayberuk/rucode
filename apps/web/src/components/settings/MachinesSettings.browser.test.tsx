import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import type {
  AuthMcpClientAccess,
  AuthPairingCredentialResult,
  AuthRevokePairingLinkInput,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SameMachineServer } from "@t3tools/contracts/environment";
import { PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "~/state/environments";
import type { peerLinkEnvironment } from "~/state/peerLinks";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { MachinesSettings } from "./MachinesSettings";

type LinkTarget = Parameters<typeof peerLinkEnvironment.link.run>[1];

const state = vi.hoisted(() => ({
  environments: [] as Array<EnvironmentPresentation>,
  discover: vi.fn<(id: EnvironmentId) => Effect.Effect<ReadonlyArray<SameMachineServer>, Error>>(),
  link: vi.fn<(target: LinkTarget) => Effect.Effect<void, Error>>(),
  list: vi.fn<(id: EnvironmentId) => { links: Array<PeerLinkSummary> }>(),
  mint: vi.fn<
    (
      id: EnvironmentId,
      access: AuthMcpClientAccess,
    ) => Promise<Result.Result<AuthPairingCredentialResult, unknown>>
  >(),
  revoke:
    vi.fn<(target: { environmentId: EnvironmentId; input: AuthRevokePairingLinkInput }) => void>(),
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const discovery = Atom.family((id: EnvironmentId) =>
    Atom.make(Effect.suspend(() => state.discover(id))),
  );
  return {
    ...actual,
    createEnvironmentQueryAtomFamily: ((runtime, options) =>
      options.label === "environment-data:same-machine"
        ? ({ environmentId }: { environmentId: EnvironmentId }) => discovery(environmentId)
        : actual.createEnvironmentQueryAtomFamily(
            runtime,
            options,
          )) as typeof actual.createEnvironmentQueryAtomFamily,
  };
});

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    environments: state.environments,
    isReady: true,
    networkStatus: "online",
    presentationById: new Map(),
  }),
  useEnvironment: (id) => state.environments.find((entry) => entry.environmentId === id) ?? null,
}));

vi.mock("~/state/primaryEnvironment", async (original) => ({
  ...(await original<typeof import("~/state/primaryEnvironment")>()),
  localEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: () => Option.none(),
  useEnvironmentScope: () => false,
  useEnvironmentsWithScope: (environments) =>
    new Set(environments.map(({ environmentId }) => environmentId)),
}));

vi.mock("~/state/peerLinks", () => {
  const allowed = Atom.make(true);
  const command = { label: "test link", permissionAtom: () => allowed };
  const list = Atom.family((id: EnvironmentId) => Atom.make(Effect.sync(() => state.list(id))));
  return {
    peerLinkEnvironment: {
      list: ({ environmentId }: LinkTarget) => list(environmentId),
      link: {
        ...command,
        permissionAtom: (id: EnvironmentId) => linkPermissionAtom(id),
        run: (_: unknown, target: LinkTarget) => state.link(target),
      },
      pairLink: command,
    },
    useLinkableMachines: () => [],
    useLinkThroughRoutes: () => new Map(),
    useLinkBackOffers: () => ({ offerFor: () => ({ kind: "hidden" }), source: null }),
  };
});

vi.mock("~/state/peerPairingCode", () => ({
  mintPairingCodeOn: async (id: EnvironmentId, access: AuthMcpClientAccess) =>
    Result.map(await state.mint(id, access), (minted) => minted.credential),
  mintPeerPairingCredentialOn: state.mint,
}));

vi.mock("~/state/auth", () => ({
  authEnvironment: {
    revokePairingLink: {
      label: "test revoke",
      run: (_: unknown, target: Parameters<typeof state.revoke>[0]) =>
        Effect.sync(() => {
          state.revoke(target);
          return { revoked: true };
        }),
    },
  },
}));

vi.mock("../coordinator/useCoordinator", () => ({
  useCoordinatorFeed: () => ({ kind: "loading" }),
}));

const personal = EnvironmentId.make("personal");
const work = EnvironmentId.make("work");
const dev = EnvironmentId.make("dev");
const at = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");
const linkPermissionAtom = Atom.family((_: EnvironmentId) => Atom.make(true));
const mintedCode = (id: EnvironmentId) =>
  Result.succeed({ id: `grant-${id}`, credential: `code-${id}`, expiresAt: at });
const mintFailure = {
  _tag: "PeerPairingCodeError",
  message: "Your session there cannot create pairing codes. Paste a code from there instead.",
};

function setup({
  both = true,
  login = "socket-work",
  disabled = false,
  devServer = false,
}: {
  both?: boolean;
  login?: string | null;
  disabled?: boolean;
  devServer?: boolean;
} = {}) {
  const port = 20_000 + (crypto.getRandomValues(new Uint16Array(1))[0]! % 30_000);
  const personalOrigin = `http://127.0.0.1:${port}`;
  const workOrigin = `http://127.0.0.1:${port + 1}`;
  const origins = new Map([
    [personal, personalOrigin],
    [work, workOrigin],
    [dev, `http://127.0.0.1:${port + 2}`],
  ]);
  const linked = new Set<EnvironmentId>();
  state.environments = [...(both ? [personal, work] : [personal]), ...(devServer ? [dev] : [])].map(
    (environmentId) =>
      ({
        environmentId,
        label: `Saved ${environmentId}`,
        displayUrl: origins.get(environmentId) ?? null,
        serverConfig: {
          environment: {
            platform: { os: "linux", machine: "server" },
            host: { machineKey: "machine", machineLabel: "Devbox" },
            capabilities: { peerLinks: true },
            devServer: environmentId === dev,
          },
          host: { login: `socket-${environmentId}` },
          managedPolicy: disabled ? { limits: { linkedEnvironments: false } } : undefined,
        },
        connection: { phase: "connected" },
      }) as unknown as EnvironmentPresentation,
  );
  state.mint.mockReset().mockImplementation(async (id) => mintedCode(id));
  state.revoke.mockReset();
  const targetFor = (id: EnvironmentId): SameMachineServer => {
    const other = id === personal ? work : personal;
    return {
      environmentId: other,
      label: `Server ${other}`,
      origin: origins.get(other)!,
      login: other === work ? login : "socket-personal",
      linked: linked.has(id),
    };
  };
  state.discover.mockReset().mockImplementation((id) => Effect.succeed([targetFor(id)]));
  state.link.mockReset().mockImplementation(({ environmentId }) =>
    Effect.sync(() => {
      linked.add(environmentId);
    }),
  );
  state.list.mockReset().mockImplementation((id) => {
    if (!linked.has(id)) return { links: [] };
    const target = targetFor(id);
    return {
      links: [
        {
          environmentId: target.environmentId,
          label: target.label,
          urls: [target.origin],
          access: "approval-required",
          linkedAt: at,
          expiresAt: DateTime.add(at, { days: 30 }),
          lastReachedAt: at,
          lastError: null,
          status: "reachable",
        },
      ],
    };
  });
  const registry = AtomRegistry.make({ initialValues: [[localEnvironmentIdAtom, personal]] });
  return {
    personalOrigin,
    workOrigin,
    targetFor,
    linked,
    registry,
    ui: (
      <RegistryContext.Provider value={registry}>
        <MachinesSettings />
      </RegistryContext.Provider>
    ),
  };
}

describe("Machines settings", () => {
  it("shows the discovered socket owner and links both ways with codes minted on the two sessions", async () => {
    const { ui, personalOrigin, workOrigin } = setup();
    await using screen = await render(ui);
    const machine = screen.getByRole("region", { name: "Devbox" });
    await expect.element(machine.getByText("This machine")).toBeVisible();
    await expect.element(machine.getByText("You're here")).toBeVisible();
    await expect.element(machine.getByText("socket-work", { exact: true })).toBeVisible();
    await expect.element(machine.getByText("Found on this machine")).toBeVisible();
    await machine.getByRole("button", { name: "Link", exact: true }).click();
    await expect.element(machine.getByText("Linked both ways")).toBeVisible();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(state.mint).toHaveBeenCalledTimes(2);
    expect(state.mint).toHaveBeenCalledWith(personal, "approval-required");
    expect(state.mint).toHaveBeenCalledWith(work, "approval-required");
    expect(state.link.mock.calls).toEqual(
      expect.arrayContaining([
        [
          {
            environmentId: personal,
            input: {
              access: "approval-required",
              url: workOrigin,
              expectedEnvironmentId: work,
              expectedLabel: "Server work",
              expectedLogin: "socket-work",
              pairingCode: "code-work",
            },
          },
        ],
        [
          {
            environmentId: work,
            input: {
              access: "approval-required",
              url: personalOrigin,
              expectedEnvironmentId: personal,
              expectedLabel: "Server personal",
              expectedLogin: "socket-personal",
              pairingCode: "code-personal",
            },
          },
        ],
      ]),
    );
    expect(state.link).toHaveBeenCalledTimes(2);
  });

  it.each(["socket-work", null])(
    "asks only for a code without a second session, for login %s",
    async (login) => {
      const { ui, workOrigin } = setup({ both: false, login });
      await using screen = await render(ui);
      await screen.getByRole("button", { name: "Link", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect
        .element(dialog.getByRole("heading"))
        .toHaveTextContent(login === null ? "Link a same-machine server" : `Link to ${login}`);
      await expect.element(dialog).not.toHaveTextContent("127.0.0.1");
      expect(dialog.getByRole("textbox").elements()).toHaveLength(1);
      await dialog.getByRole("textbox", { name: "Pairing code" }).fill("manual-code");
      await dialog.getByRole("button", { name: "Link", exact: true }).click();
      await expect.element(screen.getByText("Linked", { exact: true })).toBeVisible();
      expect(state.mint).not.toHaveBeenCalled();
      expect(state.link).toHaveBeenCalledExactlyOnceWith({
        environmentId: personal,
        input: {
          url: workOrigin,
          expectedEnvironmentId: work,
          expectedLabel: "Server work",
          pairingCode: "manual-code",
          access: "approval-required",
          ...(login === null ? {} : { expectedLogin: login }),
        },
      });
    },
  );

  it.each([work, personal])(
    "cleans up minted codes and opens the pairing code dialog after minting fails on %s",
    async (id) => {
      const { ui, targetFor } = setup();
      const from = id === work ? personal : work;
      const target = targetFor(from);
      state.mint.mockImplementation(async (environmentId) =>
        environmentId === id ? Result.fail(mintFailure) : mintedCode(environmentId),
      );
      await using screen = await render(ui);
      await screen.getByRole("button", { name: "Link", exact: true }).click();
      await expect.element(screen.getByRole("alert")).toHaveTextContent(mintFailure.message);
      const initialMints = id === work ? [work] : [work, personal];
      expect(state.mint.mock.calls).toEqual(initialMints.map((id) => [id, "approval-required"]));
      if (id === work) {
        expect(state.revoke).not.toHaveBeenCalled();
      } else {
        expect(state.revoke).toHaveBeenCalledExactlyOnceWith({
          environmentId: work,
          input: { id: `grant-${work}` },
        });
      }
      expect(state.link).not.toHaveBeenCalled();
      await screen.getByRole("button", { name: "Retry" }).click();
      const dialog = page.getByRole("dialog");
      await expect
        .element(dialog.getByRole("heading"))
        .toHaveTextContent(`Link to ${target.login}`);
      await dialog.getByRole("textbox", { name: "Pairing code" }).fill("pasted-code");
      await dialog.getByRole("button", { name: "Link", exact: true }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      expect(state.mint).toHaveBeenCalledTimes(initialMints.length);
      expect(state.link).toHaveBeenCalledExactlyOnceWith({
        environmentId: from,
        input: {
          url: target.origin,
          expectedEnvironmentId: id,
          expectedLabel: target.label,
          expectedLogin: target.login,
          pairingCode: "pasted-code",
          access: "approval-required",
        },
      });
      await screen.getByRole("button", { name: "Link", exact: true }).click();
      await expect.element(screen.getByText("Linked both ways")).toBeVisible();
      expect(state.mint).toHaveBeenCalledTimes(initialMints.length + 1);
    },
  );

  it("uses the target's link permission when Retry opens the reverse pairing dialog", async () => {
    const { ui, registry } = setup();
    state.mint.mockImplementation(async (id) =>
      id === personal ? Result.fail(mintFailure) : mintedCode(id),
    );
    await using screen = await render(ui);
    await screen.getByRole("button", { name: "Link", exact: true }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent(mintFailure.message);
    registry.set(linkPermissionAtom(personal), false);
    const retry = screen.getByRole("button", { name: "Retry" });
    await expect.element(retry).toBeEnabled();
    registry.set(linkPermissionAtom(work), false);
    await expect.element(retry).toBeDisabled();
    registry.set(linkPermissionAtom(work), true);
    await retry.click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("heading")).toHaveTextContent("Link to socket-personal");
    await dialog.getByRole("textbox", { name: "Pairing code" }).fill("pasted-code");
    await dialog.getByRole("button", { name: "Link", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(state.link).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentId: work }),
    );
  });

  it("shows the server refusal on the login row and retries only the missing direction", async () => {
    const { ui, linked } = setup();
    const refusal = "The listening login changed, so the link was removed.";
    state.link.mockImplementationOnce(() =>
      Effect.fail(new PeerLinkError({ reason: "pairing_rejected", message: refusal })),
    );
    await using screen = await render(ui);
    await screen.getByRole("button", { name: "Link", exact: true }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent(refusal);
    expect(linked).toEqual(new Set([work]));
    expect(state.revoke).toHaveBeenCalledExactlyOnceWith({
      environmentId: work,
      input: { id: `grant-${work}` },
    });
    await screen.getByRole("button", { name: "Retry" }).click();
    await expect.element(screen.getByText("Linked both ways")).toBeVisible();
    expect(state.link.mock.calls.map(([call]) => call.environmentId)).toEqual([
      personal,
      work,
      personal,
    ]);
  });

  it("shows a discovery skeleton, keeps known machines on failure, and retries to an empty result", async () => {
    const { ui } = setup({ both: false });
    const pending = Promise.withResolvers<void>();
    state.discover
      .mockImplementationOnce(() =>
        Effect.promise(() => pending.promise).pipe(
          Effect.andThen(
            Effect.fail(
              new PeerLinkError({ reason: "unreachable", message: "Discovery unavailable" }),
            ),
          ),
        ),
      )
      .mockImplementation(() => Effect.succeed([]));
    await using screen = await render(ui);
    const skeleton = screen.getByRole("status", { name: "Looking for other logins" });
    await expect.element(skeleton).toBeVisible();
    pending.resolve();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Couldn't look for other logins");
    await expect.element(screen.getByRole("heading", { name: "Devbox" })).toBeVisible();
    await expect.element(skeleton).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Retry" }).click();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await expect.element(skeleton).not.toBeInTheDocument();
    await expect.element(screen.getByText("Found on this machine")).not.toBeInTheDocument();
    expect(state.discover.mock.calls).toEqual([[personal], [personal]]);
  });

  it("shows the disabled note and keeps temporary dev servers collapsed", async () => {
    const { ui } = setup({ both: false, disabled: true, devServer: true });
    await using screen = await render(ui);
    await expect.element(screen.getByText("Linked environments off")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Connections" }))
      .toHaveAttribute("href", "/settings/connections");
    await expect.element(screen.getByRole("heading", { name: "Devbox" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "1 temporary dev server" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("socket-dev")).not.toBeInTheDocument();
    expect(state.discover).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "re-reads link status on timeout when the write persisted=%s",
    async (persisted) => {
      const { ui, linked } = setup();
      state.link.mockImplementationOnce(() =>
        Effect.suspend(() => {
          if (persisted) linked.add(personal);
          return Effect.fail(new Cause.TimeoutError());
        }),
      );
      await using screen = await render(ui);
      await screen.getByRole("button", { name: "Link", exact: true }).click();
      if (persisted) {
        await expect.element(screen.getByText("Linked both ways")).toBeVisible();
        await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
      } else {
        await expect
          .element(screen.getByRole("alert"))
          .toHaveTextContent("The link request timed out.");
        await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
      }
      expect(state.list).toHaveBeenCalledWith(personal);
    },
  );
});
