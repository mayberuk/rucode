import {
  GrantEntryId,
  StandingOrderId,
  type GrantAction,
  type GrantEntry,
} from "@t3tools/contracts/coordinator";

type SeedEntry = Pick<
  GrantEntry,
  "section" | "action" | "label" | "words" | "saidOn" | "limits"
> & {
  readonly id: GrantEntryId;
};

const entry = (
  id: string,
  section: GrantEntry["section"],
  action: GrantAction,
  label: string,
  words: string,
  saidOn: string,
  limits: GrantEntry["limits"] = {},
): SeedEntry => ({ id: GrantEntryId.make(id), section, action, label, words, saidOn, limits });

const MERGE_AND_PUBLISH_WORDS =
  "make it such that they are merged in without me… same thing for publishing";
const STILL_YOURS_WORDS =
  "Still Biruk's: secrets, merges outside the grant, posts in his name, making anything public (a repository or page), spend beyond a quarter";

export const MERGE_SEED = entry(
  "grant_seed-01-merge",
  "without-asking",
  "merge",
  "Merge finished, reviewed pull requests",
  "Yes to: may the coordinators merge finished, reviewed work in all your own GitHub repositories?",
  "2026-12-28",
  { repositories: ["github.com/mayberuk/*"] },
);

/** The merge scope seeded before 2026-12-28; an entry still holding it unedited takes MERGE_SEED. */
export const FIRST_MERGE_REPOSITORIES = [
  "github.com/mayberuk/cc-plugins",
  "github.com/mayberuk/rucode",
];

/** Ids sort in seed order, which is the order the grant is listed in. */
export const GRANT_SEED: ReadonlyArray<SeedEntry> = [
  MERGE_SEED,
  entry(
    "grant_seed-02-publish",
    "without-asking",
    "publish",
    "Publish dispatch and RuCode",
    MERGE_AND_PUBLISH_WORDS,
    "2026-12-11",
    { repositories: ["github.com/mayberuk/cc-plugins", "github.com/mayberuk/rucode"] },
  ),
  entry(
    "grant_seed-03-answer-decisions",
    "without-asking",
    "answer-dispatch-decision",
    "Answer dispatch decisions",
    "on top of merging dispatch and RuCode pull requests and answering dispatch decisions",
    "2026-12-12",
  ),
  entry(
    "grant_seed-04-restart",
    "without-asking",
    "restart-rucode",
    "Restart RuCode",
    "restart the RuCode server when no run is mid-step",
    "2026-12-12",
    { requireIdle: "no-pending-wait-or-subagent" },
  ),
  entry(
    "grant_seed-05-start-driver",
    "without-asking",
    "start-driver",
    "Start a driver",
    "start a new driver from a brief Biruk already approved",
    "2026-12-12",
  ),
  entry(
    "grant_seed-06-stop-process",
    "without-asking",
    "stop-process",
    "Stop runaway processes and test jobs",
    "stop runaway processes and test jobs it didn't start",
    "2026-12-12",
  ),
  entry(
    "grant_seed-07-raise-spend",
    "without-asking",
    "raise-spend-ceiling",
    "Raise a run's spend ceiling by up to a quarter",
    "raise a run's spend ceiling by up to a quarter",
    "2026-12-12",
    { maxRaiseFraction: 0.25 },
  ),
  entry(
    "grant_seed-08-draft-pull-requests",
    "without-asking",
    "open-draft-pull-request",
    "Open draft pull requests",
    "allow PR/MR creation as long as its draft by default",
    "2026-12-07",
    { repositories: ["github.com/mayberuk/*"] },
  ),
  entry(
    "grant_seed-09-delete-own",
    "without-asking",
    "delete-own-creation",
    "Delete what it or its threads created",
    "the coordinator may delete what it or its own threads created (merged branches, finished worktrees, temporary folders) without asking; never anything of Biruk's own",
    "2026-12-12",
  ),
  entry(
    "grant_seed-10-secrets",
    "still-yours",
    "secrets",
    "Secrets",
    STILL_YOURS_WORDS,
    "2026-12-12",
  ),
  entry(
    "grant_seed-11-merge-outside",
    "still-yours",
    "merge-outside-grant",
    "Merges outside the grant",
    STILL_YOURS_WORDS,
    "2026-12-12",
  ),
  entry(
    "grant_seed-12-post-in-name",
    "still-yours",
    "post-in-your-name",
    "Posts in your name",
    STILL_YOURS_WORDS,
    "2026-12-12",
  ),
  entry(
    "grant_seed-13-make-public",
    "still-yours",
    "make-public",
    "Making anything public",
    STILL_YOURS_WORDS,
    "2026-12-12",
  ),
  entry(
    "grant_seed-14-spend-beyond",
    "still-yours",
    "spend-beyond-limit",
    "Spend beyond a quarter",
    STILL_YOURS_WORDS,
    "2026-12-12",
  ),
  entry(
    "grant_seed-15-edit-overseen",
    "still-yours",
    "edit-in-overseen-worktree",
    "Edits inside an overseen thread's worktree",
    "code changes to an overseen run go through its owner as a directive",
    "2026-12-12",
  ),
];

export const STANDING_ORDER_SEED = [
  {
    id: StandingOrderId.make("order_seed-1"),
    text: "Measure before scaling: change workers or shares only with a measured share-versus-use reading.",
  },
  {
    id: StandingOrderId.make("order_seed-2"),
    text: "Route about half of the work to Codex while its headroom is above 20%.",
  },
];
