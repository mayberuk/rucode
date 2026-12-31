import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import type { MachineAccountScope } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { SidebarProfile } from "@t3tools/contracts/settings";

import type { ProviderInstanceEntry } from "../../providerInstances";

export interface SetupMachine {
  readonly environmentId: EnvironmentId;
  /** Null for the only laptop, which needs no other name. */
  readonly name: string | null;
  /** The workspace the person sorted this machine into. */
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
        ? null
        : `${capitalised(bare)}${owner ? ` (${owner})` : ""}`;
    return { environmentId, name, workspace, suggested: server === suggested };
  });
}

export interface SetupAccount {
  readonly id: string;
  /** The name the person or the provider gave it, or null for one known by `personal` and `product`. */
  readonly name: string | null;
  readonly product: string;
  /** Null when nothing says whose it is. */
  readonly personal: boolean | null;
  readonly providerInstanceId: string;
  /** Only Claude can be held to Chief's look-ups per turn. */
  readonly capped: boolean;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}

const plainModel = (name: string) => name.replace(/^Claude\s+/u, "");

function isPersonalPool(book: AccountPoolBook | null, poolId: string): boolean {
  const owner = book?.pools.find(({ id }) => id === poolId)?.settings.owner ?? null;
  return owner === null ? poolId.endsWith(":personal") : owner === "personal";
}

const accountOf = (entry: ProviderInstanceEntry) => ({
  providerInstanceId: entry.instanceId as string,
  capped: entry.driverKind === "claudeAgent",
  models: entry.models.map(({ slug, name }) => ({ slug, name: plainModel(name) })),
});

export type MachineOwner = "personal" | "work" | null;

/**
 * Whose machine this is. Only the built-in workspaces have these ids, so a hand-made one says
 * nothing. Company work never runs on a personal account.
 */
export function machineOwner(
  workspace: SidebarProfile | null,
  scope: MachineAccountScope | undefined,
): MachineOwner {
  if (scope === "personal" || scope === "work") return scope;
  return workspace?.id === "personal" || workspace?.id === "work" ? workspace.id : null;
}

/**
 * The accounts signed in on a machine, the one that suits the machine first. An instance that
 * shares another's login (Coordinator, Driver, Lean worker) is a way to launch, not an account.
 */
export function setupAccounts(
  book: AccountPoolBook | null,
  environmentId: EnvironmentId,
  owner: MachineOwner,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<SetupAccount> {
  const usable = entries.filter(
    (entry) => entry.enabled && entry.installed && entry.isAvailable && entry.models.length > 0,
  );
  const here = book?.instances.filter((row) => row.environmentId === environmentId) ?? [];
  const pooled = (book?.pools ?? []).flatMap(({ id, existence, provider, settings }) => {
    if (existence.removed) return [];
    const logins = here.filter((row) => row.poolId === id && row.sharesLoginOf === null);
    const entry = usable.find(({ instanceId }) =>
      logins.some((login) => login.instanceId === instanceId),
    );
    if (entry === undefined) return [];
    const product = provider === "claudeAgent" ? "Claude" : "Codex";
    return [
      {
        ...accountOf(entry),
        id: id as string,
        name: settings.name,
        product,
        personal: isPersonalPool(book, id),
      },
    ];
  });
  const accounts: ReadonlyArray<SetupAccount> =
    pooled.length > 0
      ? pooled
      : usable
          .filter(
            ({ instanceId }) =>
              !here.some((row) => row.instanceId === instanceId && row.sharesLoginOf !== null),
          )
          .map((entry) => ({
            ...accountOf(entry),
            id: entry.instanceId as string,
            name: entry.displayName,
            product: entry.displayName,
            personal: null,
          }));
  const suits = ({ personal }: SetupAccount) =>
    owner === null || personal === (owner === "personal");
  return accounts
    .filter(({ personal }) => !(owner === "work" && personal === true))
    .toSorted(
      (left, right) =>
        Number(right.capped) - Number(left.capped) || Number(suits(right)) - Number(suits(left)),
    );
}

export interface SetupChat {
  readonly id: string;
  readonly name: string;
  /** Set when another chat has the same name. */
  readonly detail?: string;
  readonly model: string;
  readonly instanceId: string;
  readonly poolId: string | null;
  readonly pinned: boolean;
  /** A coordinator watches it, which ends when it becomes Chief. */
  readonly watched: boolean;
}

/** Nothing records which chat acted as Chief before set-up, so its title has to say it. */
export const isActingChief = ({ name }: Pick<SetupChat, "name">) => /^chief$/iu.test(name.trim());

/** The chats to offer, given newest first: those already used as Chief lead, a pinned one first. */
export function setupChats(
  chats: ReadonlyArray<SetupChat>,
  book: AccountPoolBook | null,
  environmentId: EnvironmentId,
  owner: MachineOwner,
): ReadonlyArray<SetupChat> {
  const rank = (chat: SetupChat) => (isActingChief(chat) ? (chat.pinned ? 0 : 1) : 2);
  return chats
    .map((chat) => ({
      ...chat,
      poolId:
        chat.poolId ??
        book?.instances.find(
          (row) => row.environmentId === environmentId && row.instanceId === chat.instanceId,
        )?.poolId ??
        null,
    }))
    .filter(({ poolId }) => !(owner === "work" && poolId && isPersonalPool(book, poolId)))
    .toSorted((left, right) => rank(left) - rank(right));
}
