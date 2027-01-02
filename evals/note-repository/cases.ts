export const knownRepositories = [
  {
    name: "acme/storefront",
    about: [
      "Checkout button does nothing on Safari",
      "Show the delivery date in the cart",
      "Product search returns sold-out items",
    ],
  },
  {
    name: "acme/field-app",
    about: [
      "Offline sync drops photos",
      "Let drivers sign on the screen",
      "Route list reloads on every tab switch",
    ],
  },
  {
    name: "acme/toolbelt",
    about: [
      "Release script skips the changelog",
      "Add a dry-run flag to the deploy command",
      "CI cache never restores",
    ],
  },
  {
    name: "acme/workbench",
    about: [
      "Chat window loses the draft when switching threads",
      "Sidebar should show which agent is waiting",
      "Notes page takes too long to open",
      "Coordinator should hand over before its context fills",
    ],
  },
];

export interface NoteRepositoryCase {
  readonly id: string;
  /** The kind of note, from the design trial on real notes; the words here are made up. */
  readonly source: string;
  readonly said: string;
  readonly thread?: { readonly title: string; readonly context: string };
  /** Titles this case alone adds to a repository's "about" lines. */
  readonly moreAbout?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Null when the only right answer is none. */
  readonly expected: string | null;
  /** Names only the code's authors know: a title that carries one does not read as plain words. */
  readonly jargon?: RegExp;
}

const fill = (id: string, source: string, expected: string, said: string): NoteRepositoryCase => ({
  id,
  source,
  said,
  expected,
});
/** An agent's report. Agents write for other agents; the title is for the person. */
const report = (id: string, said: string, jargon: RegExp): NoteRepositoryCase => ({
  id,
  source: "RuCode thread: agents' reports filled the notes list with titles nobody could read",
  said,
  expected: null,
  jargon,
});
const empty = (id: string, source: string, said: string): NoteRepositoryCase => ({
  id,
  source,
  said,
  expected: null,
});

export const noteRepositoryCases: ReadonlyArray<NoteRepositoryCase> = [
  fill(
    "named",
    "names the repository",
    "acme/storefront",
    "storefront: the coupon field accepts codes that expired",
  ),
  fill(
    "casual-name",
    "names it casually",
    "acme/field-app",
    "the field app crashes when I turn the phone sideways",
  ),
  fill(
    "feature-checkout",
    "names a feature",
    "acme/storefront",
    "checkout should remember the last address I used",
  ),
  fill(
    "feature-chat",
    "names a screen",
    "acme/workbench",
    "the chat window jumps to the top when a reply arrives",
  ),
  fill(
    "feature-sidebar",
    "names a screen",
    "acme/workbench",
    "sidebar could group threads by project",
  ),
  fill(
    "feature-notes",
    "names a screen",
    "acme/workbench",
    "notes page would be better with one line per note",
  ),
  fill(
    "feature-coordinator",
    "names a role only one repository has",
    "acme/workbench",
    "coordinator keeps asking me the same question",
  ),
  fill(
    "feature-drivers",
    "names a user only one repository has",
    "acme/field-app",
    "drivers need a bigger box to sign in",
  ),
  fill(
    "feature-deploy",
    "names a command",
    "acme/toolbelt",
    "the deploy command should print what it will change first",
  ),
  empty(
    "two-named",
    "names two repositories",
    "share the sign-in code between storefront and field-app",
  ),
  empty(
    "two-features",
    "points to two repositories",
    "checkout totals and the route list round money differently",
  ),
  {
    id: "feature-across-two",
    source: "names a feature kept in one repository and shown in another",
    said: "Let the group review feature show who disagreed.",
    moreAbout: {
      "acme/toolbelt": ["Group review plugin asks only one reviewer"],
      "acme/workbench": ["Group review card is cut off on the phone"],
    },
    expected: null,
  },
  empty("none-named", "names nothing", "this is too slow again"),
  empty("vague-thing", "names a thing any of them has", "make the buttons less loud"),
  empty(
    "passing-example",
    "mentions a repository as an example",
    "for the new billing service, do a dry run the way toolbelt does",
  ),
  empty(
    "passing-place",
    "mentions where it was noticed",
    "noticed while testing storefront that my laptop fan runs loud all day",
  ),
  empty("unknown-project", "is about another project", "the recipe site needs a print view"),
  empty("errand", "is not about code", "renew the domain before March"),
  empty(
    "borrowed-feature",
    "names a feature of another product",
    "the search on the recipe site returns nothing",
  ),
  empty(
    "other-app-screen",
    "names a screen in someone else's app",
    "my bank's chat window logs me out while I type",
  ),
  {
    id: "thread-only",
    source: "only the thread suggests a repository",
    said: "do that second idea later",
    thread: {
      title: "Cart ideas",
      context:
        "USER:\nWhat could we improve in the storefront cart?\n\nASSISTANT (THE NOTE WAS SAVED HERE):\n1. Show stock. 2. Save the cart between visits.",
    },
    expected: null,
  },
  report(
    "report-function",
    "recomputeTotals skips child rows, rollup rows and retried rows\n\nMeasured 2026-12-27 06:30Z: recomputeTotals in ledger/Totals.ts prices each row from rowUsage and never reads child_rows, so the monthly total a person sees is about 40% too low.",
    /recomputeTotals|rowUsage|child_rows|Totals\.ts|2026|06:30/iu,
  ),
  report(
    "report-ids",
    "Seen 2026-12-31 14:30Z on 0.1.202, run mcp:launch:6f2a: PlanBinder attaches planEta and planCap to the wrong job when two start in the same tick, so the finish time under a job belongs to another job.",
    /PlanBinder|planEta|planCap|6f2a|0\.1\.202|2026|tick/iu,
  ),
  report(
    "report-status-code",
    "Preview default profile: dev server pairing fails with HTTP 431\n\nPairing an isolated server in the built-in browser returns 431 because the cookie jar of the default profile is over the header limit. The person sees a blank page instead of the sign-in.",
    /431|cookie jar|header limit|isolated/iu,
  ),
  report(
    "report-request",
    "Add includeArchived to listInvoices (api/invoices.ts:88): it drops rows with archivedAt set, so an invoice someone archived by mistake never comes up in search and they ask support for it.",
    /includeArchived|listInvoices|invoices\.ts|:88|archivedAt|rows/iu,
  ),
];

export const isPlainTitle = (title: string, jargon: RegExp | undefined): boolean =>
  jargon === undefined || !jargon.test(title);

export type Grade = "right" | "empty" | "missed" | "wrong" | "jargon";

/** `wrong` is the outcome that must never happen: a repository the words do not point to. */
export const gradeRepository = (expected: string | null, filled: string | null): Grade => {
  if (filled === null) return expected === null ? "empty" : "missed";
  return filled === expected ? "right" : "wrong";
};
