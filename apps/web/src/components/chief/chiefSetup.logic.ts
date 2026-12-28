import type {
  AccountPoolBook,
  AccountPoolKey,
  EnvironmentId,
  EnvironmentMachineKind,
  SidebarProfile,
} from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";

export interface SetupMachine {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  /** The workspace the person sorted this machine into; the only sign of whose it is. */
  readonly workspace: SidebarProfile | null;
  readonly suggested: boolean;
}

const capitalised = (text: string) => text.slice(0, 1).toLocaleUpperCase() + text.slice(1);

/** Every machine by a plain name. An always-on one that has a coordinator comes suggested. */
export function setupMachines(
  servers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly kind: EnvironmentMachineKind;
    readonly hasCoordinator: boolean;
  }>,
  workspaces: ReadonlyArray<SidebarProfile>,
): ReadonlyArray<SetupMachine> {
  const laptops = servers.filter(({ kind }) => kind === "laptop").length;
  const placed = servers
    .map((server) => {
      const at = workspaces.findIndex(({ environmentIds }) =>
        environmentIds.includes(server.environmentId),
      );
      return { ...server, at: at < 0 ? workspaces.length : at, workspace: workspaces[at] ?? null };
    })
    .toSorted(
      (left, right) =>
        Number(left.kind === "laptop") - Number(right.kind === "laptop") || left.at - right.at,
    );
  const suggested =
    placed.find(({ kind, hasCoordinator }) => kind !== "laptop" && hasCoordinator) ??
    placed.find(({ kind }) => kind !== "laptop") ??
    placed[0];
  return placed.map((server) => {
    const { environmentId, kind, label, workspace } = server;
    const owner = workspace?.name.toLocaleLowerCase();
    const bare = label.toLocaleLowerCase().endsWith(`-${owner}`)
      ? label.slice(0, -`-${owner}`.length)
      : label;
    const name =
      kind === "laptop" && laptops === 1
        ? "Laptop"
        : `${capitalised(bare)}${owner ? ` (${owner})` : ""}`;
    return { environmentId, name, workspace, suggested: server === suggested };
  });
}

export interface SetupAccount {
  readonly id: string;
  readonly name: string;
  readonly providerInstanceId: string;
  /** Only Claude can be held to Chief's look-ups per turn. */
  readonly capped: boolean;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}

const plainModel = (name: string) => name.replace(/^Claude\s+/u, "");

/**
 * The account pools signed in on a machine, the one that suits the machine first. An instance that
 * shares another's login (Coordinator, Driver, Lean worker) is a way to launch, not an account.
 */
export function setupAccounts(
  book: AccountPoolBook | null,
  environmentId: EnvironmentId,
  workspace: SidebarProfile | null,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<SetupAccount> {
  if (book === null) return [];
  const usable = new Map(
    entries
      .filter(
        (entry) => entry.enabled && entry.installed && entry.isAvailable && entry.models.length > 0,
      )
      .map((entry) => [entry.instanceId as string, entry]),
  );
  const suits = (personal: boolean) =>
    workspace === null || personal === (workspace.id === "personal");
  return book.pools
    .flatMap(({ id, existence, provider }) => {
      if (existence.removed) return [];
      const entry = book.instances
        .filter(
          (row) =>
            row.environmentId === environmentId && row.poolId === id && row.sharesLoginOf === null,
        )
        .flatMap(({ instanceId }) => usable.get(instanceId) ?? [])[0];
      if (entry === undefined) return [];
      const personal = id.endsWith(":personal");
      const product = provider === "claudeAgent" ? "Claude" : "Codex";
      return {
        id,
        name: poolName(book, id) ?? `${personal ? "Personal" : "Work"} ${product}`,
        providerInstanceId: entry.instanceId as string,
        capped: provider === "claudeAgent",
        personal,
        models: entry.models.map(({ slug, name }) => ({ slug, name: plainModel(name) })),
      };
    })
    .toSorted(
      (left, right) =>
        Number(right.capped) - Number(left.capped) ||
        Number(suits(right.personal)) - Number(suits(left.personal)),
    );
}

const poolName = (book: AccountPoolBook, poolId: AccountPoolKey) =>
  book.pools.find(({ id }) => id === poolId)?.settings.name ?? null;

export interface SetupChat {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly accountId: string | null;
}

/** The chat already used as Chief. Nothing records that before set-up, so its title has to say it. */
export const actingChief = (chats: ReadonlyArray<SetupChat>) =>
  chats.find(({ name }) => /^chief$/iu.test(name.trim())) ?? null;
