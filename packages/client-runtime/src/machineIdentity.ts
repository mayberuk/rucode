import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

interface MachineIdentityEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKey: string | null;
  readonly machineLabel: string | null;
  readonly login: string | null;
  readonly devServer: boolean;
}

export function groupEnvironmentsByMachine<Entry extends MachineIdentityEntry>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<{
  readonly machineKey: string | null;
  readonly machineLabel: string;
  readonly logins: Entry[];
}> {
  const groups: Array<[Entry, ...Entry[]]> = [];
  const byKey = new Map<string, [Entry, ...Entry[]]>();
  for (const entry of entries) {
    const { machineKey } = entry;
    const group = machineKey === null ? undefined : byKey.get(machineKey);
    if (group !== undefined) {
      group.push(entry);
    } else {
      const members: [Entry, ...Entry[]] = [entry];
      groups.push(members);
      if (machineKey !== null) byKey.set(machineKey, members);
    }
  }
  return groups.map((logins) => ({
    machineKey: logins[0].machineKey,
    machineLabel:
      logins.find((entry) => entry.machineLabel !== null)?.machineLabel ?? logins[0].label,
    logins,
  }));
}

/**
 * The bare machine names a person can write. A machine with several logins means the chat's own
 * one; from another machine it could be any of them, so it is left out.
 */
export function writtenMachineNames(
  entries: ReadonlyArray<Pick<MachineIdentityEntry, "environmentId" | "machineLabel">>,
  ownEnvironmentId: EnvironmentId,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }> {
  return entries.flatMap(({ environmentId, machineLabel }) =>
    machineLabel !== null &&
    (environmentId === ownEnvironmentId ||
      entries.every(
        (other) => other.environmentId === environmentId || other.machineLabel !== machineLabel,
      ))
      ? [{ environmentId, label: machineLabel }]
      : [],
  );
}

export function environmentDisplayLabel(
  entry: MachineIdentityEntry,
  all: ReadonlyArray<MachineIdentityEntry>,
): string {
  if (
    entry.devServer ||
    entry.machineKey === null ||
    entry.machineLabel === null ||
    entry.login === null
  ) {
    return entry.label;
  }
  const hasSibling = all.some(
    (other) =>
      other.environmentId !== entry.environmentId &&
      !other.devServer &&
      other.machineKey === entry.machineKey,
  );
  return hasSibling ? `${entry.machineLabel} · ${entry.login}` : entry.label;
}
