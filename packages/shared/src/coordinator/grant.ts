import type {
  GrantAction,
  GrantEntry,
  GrantEntryId,
  GrantFacts,
  GrantRequest,
  GrantVerdict,
} from "@t3tools/contracts/coordinator";

type Refusal = Extract<GrantVerdict, { allowed: false }>["reason"];

const DRAFT_PULL_REQUEST_REPOSITORIES = ["github.com/mayberuk/*"];
// Float products such as 3 × 1.1 can land a hair under the exact limit.
const RAISE_TOLERANCE = 1e-9;

const refuse = (
  reason: Refusal,
  entryId: GrantEntryId | null,
  needsCallCard: boolean,
  repositories?: ReadonlyArray<string>,
): GrantVerdict => ({
  allowed: false,
  reason,
  entryId,
  needsCallCard,
  ...(repositories === undefined ? {} : { repositories }),
});

const grantedBy = (entryId: GrantEntryId): GrantVerdict => ({ allowed: true, entryId });

const actionOf = (request: GrantRequest): GrantAction => {
  switch (request.action) {
    case "open-pull-request":
      return "open-draft-pull-request";
    case "delete":
      return "delete-own-creation";
    case "edit-files":
      return "edit-in-overseen-worktree";
    default:
      return request.action;
  }
};

const repositoryOf = (request: GrantRequest): string | null =>
  request.action === "merge" || request.action === "open-pull-request" ? request.repository : null;

const normalizeRepository = (repository: string): string | undefined => {
  const urlPath = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/?$/i.exec(repository)?.[1];
  const selector =
    urlPath === undefined ? repository : `github.com/${urlPath.replace(/\.git$/i, "")}`;
  const [first = "", ...segments] = selector.split("/");
  const hasHost = /^[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(first);
  const host = hasHost ? first : "github.com";
  const path = hasHost ? segments : [first, ...segments];
  const [owner, name, ...rest] = path;
  if (
    owner === undefined ||
    name === undefined ||
    path.some((segment) => !/^[a-z\d_.-]+$/i.test(segment) || segment === "." || segment === "..")
  ) {
    return undefined;
  }
  if (
    host.toLowerCase() === "github.com" &&
    (rest.length > 0 || owner.includes(".") || /\.git$/i.test(name))
  ) {
    return undefined;
  }
  return `${host}/${path.join("/")}`;
};

const globMatches = (glob: string, value: string): boolean =>
  new RegExp(
    `^${glob
      .toLowerCase()
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*")}$`,
  ).test(value.toLowerCase());

/** Resolves `..` and doubled slashes lexically; a path never climbs above `/`. */
export const normalizePath = (path: string): string => {
  const segments: string[] = [];
  for (const segment of path.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
};

const isInside = (path: string, root: string): boolean => {
  const normalizedRoot = normalizePath(root);
  const normalizedPath = normalizePath(path);
  return (
    normalizedRoot === "/" ||
    normalizedPath === normalizedRoot ||
    normalizedPath.startsWith(`${normalizedRoot}/`)
  );
};

const stillYoursEntry = (
  entries: ReadonlyArray<GrantEntry>,
  action: GrantAction,
): GrantEntryId | null =>
  entries.find((entry) => entry.action === action && entry.section === "still-yours")?.id ?? null;

/**
 * Pure verdict on one request against the recorded grant. `needsCallCard` is true when the person
 * could unblock the action by deciding; it is false when the caller should wait or route elsewhere.
 */
export function evaluateGrant(
  request: GrantRequest,
  entries: ReadonlyArray<GrantEntry>,
  facts: GrantFacts,
): GrantVerdict {
  if (request.action === "make-public") {
    return refuse("still-yours", stillYoursEntry(entries, "make-public"), true);
  }
  if (request.action === "answer-dispatch-decision" && request.personOnly !== null) {
    const entry = request.personOnly === "secret" ? "secrets" : "merge-outside-grant";
    return refuse("person-only", stillYoursEntry(entries, entry), true);
  }
  if (request.action === "edit-files") {
    return facts.overseenWorktrees.some((root) => isInside(request.path, root))
      ? refuse("still-yours", stillYoursEntry(entries, "edit-in-overseen-worktree"), false)
      : refuse("outside-grant", null, true);
  }

  const action = actionOf(request);
  const sameAction = entries.filter((entry) => entry.action === action);
  const repository = repositoryOf(request);
  const normalizedRepository = repository === null ? undefined : normalizeRepository(repository);
  const repositoryLimits = (entry: GrantEntry) =>
    entry.limits.repositories ??
    (request.action === "open-pull-request" ? DRAFT_PULL_REQUEST_REPOSITORIES : undefined);
  const inScope = (entry: GrantEntry): boolean => {
    if (repository === null) return true;
    if (normalizedRepository === undefined) return false;
    const globs = repositoryLimits(entry);
    return (
      globs === undefined ||
      globs.some((glob) => globMatches(glob, normalizedRepository) || globMatches(glob, repository))
    );
  };
  const withoutAsking = sameAction.filter((entry) => entry.section === "without-asking");
  const scoped = withoutAsking.filter(inScope);
  const entry = scoped.find((candidate) => candidate.enabled && candidate.retiredAt === null);
  if (entry === undefined) {
    if (scoped[0] !== undefined) return refuse("disabled", scoped[0].id, true);
    const stillYours = sameAction.find((candidate) => candidate.section === "still-yours");
    if (stillYours !== undefined) return refuse("still-yours", stillYours.id, true);
    if (repository !== null) {
      const limits = withoutAsking
        .filter((candidate) => candidate.enabled && candidate.retiredAt === null)
        .map(repositoryLimits);
      if (limits.length > 0 && limits.every((limit) => limit !== undefined)) {
        return refuse("outside-grant", null, true, [...new Set(limits.flat())]);
      }
    }
    return refuse("outside-grant", null, true);
  }

  switch (request.action) {
    case "open-pull-request":
      return request.draft ? grantedBy(entry.id) : refuse("outside-grant", null, true);
    case "raise-spend-ceiling": {
      const ceiling = (agreedUsd: number) =>
        agreedUsd * (1 + (entry.limits.maxRaiseFraction ?? 0)) + RAISE_TOLERANCE;
      // Raises within the grant never start outside this range, so one that does means somebody
      // agreed a new limit.
      const agreedUsd = [...(facts.raisedFromUsd ?? []), request.currentUsd].reduce(
        (agreed, from) => (from < agreed || from > ceiling(agreed) ? from : agreed),
      );
      return request.newUsd <= ceiling(agreedUsd)
        ? grantedBy(entry.id)
        : {
            allowed: false,
            reason: "limit-exceeded",
            entryId: entry.id,
            needsCallCard: true,
            agreedUsd,
          };
    }
    case "restart-rucode": {
      if (request.environmentId !== undefined && facts.namedEnvironment !== "self") {
        return facts.namedEnvironment === "idle"
          ? grantedBy(entry.id)
          : refuse("not-idle", entry.id, false);
      }
      const busy =
        entry.limits.requireIdle === "no-pending-wait-or-subagent"
          ? facts.pendingWaits > 0 || facts.pendingSubagents > 0
          : entry.limits.requireIdle === "no-run-mid-step" && facts.runsMidStep > 0;
      return busy ? refuse("not-idle", entry.id, false) : grantedBy(entry.id);
    }
    case "delete":
      return facts.ownCreation ? grantedBy(entry.id) : refuse("not-own-creation", entry.id, true);
    case "start-driver":
      return request.briefApproved
        ? grantedBy(entry.id)
        : refuse("brief-not-approved", entry.id, true);
    default:
      return grantedBy(entry.id);
  }
}
