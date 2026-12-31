import { groupEnvironmentsByMachine } from "@t3tools/client-runtime/machine-identity";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentPlatform,
  SameMachineServer,
} from "@t3tools/contracts/environment";

export interface MachineEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKey: string | null;
  readonly machineLabel: string | null;
  readonly login: string | null;
  readonly devServer: boolean;
  readonly origin: string | null;
  readonly platform: ExecutionEnvironmentPlatform | null;
}

export type SameMachineDiscovery = ReadonlyMap<EnvironmentId, ReadonlyArray<SameMachineServer>>;

export interface DiscoveredLink {
  readonly sourceId: EnvironmentId;
  readonly target: SameMachineServer;
  readonly reverse: SameMachineServer | undefined;
}

/**
 * Any login on this machine can claim another server's id and machine key, so a claim counts only
 * with the login read over our own connection or, where neither side can tell, when it is the only one.
 */
export function discoveredServer(
  servers: ReadonlyArray<SameMachineServer>,
  environmentId: EnvironmentId,
  knownLogin: string | null,
): SameMachineServer | undefined {
  const claims = servers.filter((server) => server.environmentId === environmentId);
  if (knownLogin !== null) {
    const match = claims.find((server) => server.login === knownLogin);
    if (match !== undefined) return match;
    if (claims.some((server) => server.login !== null)) return undefined;
  }
  const [only, ...others] = claims;
  return only === undefined || others.length > 0
    ? undefined
    : { ...only, login: knownLogin ?? only.login };
}

export function linkStatus({ target, reverse }: DiscoveredLink) {
  if (target.linked && reverse?.linked) return "both";
  if (target.linked) return "forward";
  return "found";
}

export function machinesSettingsModel(
  known: ReadonlyArray<MachineEnvironment>,
  claimed: SameMachineDiscovery,
  currentId: EnvironmentId | null,
) {
  const knownIds = new Map(known.map((environment) => [environment.environmentId, environment]));
  const discovery: SameMachineDiscovery = new Map(
    [...claimed].map(([sourceId, servers]) => [
      sourceId,
      [...new Set(servers.map((server) => server.environmentId))].flatMap(
        (id) => discoveredServer(servers, id, knownIds.get(id)?.login ?? null) ?? [],
      ),
    ]),
  );
  const entries = new Map(
    known
      .filter((environment) => !environment.devServer)
      .map((entry) => [entry.environmentId, entry]),
  );
  const sources = [...entries.values()].toSorted(
    (left, right) =>
      Number(right.environmentId === currentId) - Number(left.environmentId === currentId),
  );
  const sightings = new Set<EnvironmentId>();
  for (const source of sources) {
    for (const server of discovery.get(source.environmentId) ?? []) {
      const saved = knownIds.get(server.environmentId);
      if (saved?.devServer || sightings.has(server.environmentId)) continue;
      sightings.add(server.environmentId);
      entries.set(server.environmentId, {
        environmentId: server.environmentId,
        label: saved?.label ?? server.label,
        machineKey: saved?.machineKey ?? source.machineKey,
        machineLabel: saved?.machineLabel ?? source.machineLabel ?? source.label,
        login: server.login,
        devServer: false,
        origin: server.origin,
        platform: saved?.platform ?? source.platform,
      });
    }
  }

  const currentMachineKey =
    currentId === null ? null : (knownIds.get(currentId)?.machineKey ?? null);
  const machines = groupEnvironmentsByMachine([...entries.values()]).map((machine) => {
    const anchor =
      machine.logins.find((row) => row.environmentId === currentId) ??
      machine.logins.find((row) => discovery.has(row.environmentId));
    const observers = [anchor, ...machine.logins].flatMap((source) =>
      source === undefined || !discovery.has(source.environmentId) ? [] : [source.environmentId],
    );
    const logins = machine.logins.map((row) => {
      let link: DiscoveredLink | undefined;
      if (row !== anchor) {
        for (const sourceId of observers) {
          const target = discovery
            .get(sourceId)
            ?.find((server) => server.environmentId === row.environmentId);
          if (target === undefined) continue;
          const reverse = discovery
            .get(row.environmentId)
            ?.find((server) => server.environmentId === sourceId);
          link = { sourceId, target, reverse };
          break;
        }
      }
      return { ...row, link };
    });
    return {
      ...machine,
      logins,
      thisMachine:
        (currentMachineKey !== null && machine.machineKey === currentMachineKey) ||
        logins.some((row) => row.environmentId === currentId),
      platform: logins.find((row) => row.platform !== null)?.platform ?? null,
    };
  });
  return { machines, devServers: known.filter((environment) => environment.devServer) };
}

export function environmentPort(origin: string | null): string | null {
  if (origin === null) return null;
  return URL.parse(origin)?.port || null;
}
