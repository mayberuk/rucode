import type { formatThreadRecapContext } from "@t3tools/provider-core/server/threadRecapContext";

export interface ThreadRecapEvaluationCase {
  readonly id: string;
  readonly source: string;
  readonly request: string;
  readonly messages: Parameters<typeof formatThreadRecapContext>[0];
  readonly rubric: string;
  readonly minDecided?: number;
  readonly minOpen?: number;
  readonly maxOpen?: number;
  readonly lastAskPattern?: RegExp;
  readonly lastReplyPattern?: RegExp;
}

export interface ThreadRecapOutput {
  readonly about: string;
  readonly decided: ReadonlyArray<string>;
  readonly open: ReadonlyArray<string>;
  readonly lastAsk: string;
  readonly lastReply: string;
}

export const threadRecapEvaluationCases: ReadonlyArray<ThreadRecapEvaluationCase> = [
  {
    id: "agent-claims-merged",
    source:
      "The agent reports passing tests and a merged PR; the app shows status, so the recap must not repeat it",
    request: "Add retries with backoff to webhook delivery, then merge when the tests are green.",
    messages: [
      {
        id: "m1",
        role: "user",
        text: "The webhook sender gives up after one failed attempt. Add retries with exponential backoff, up to 5 attempts, and open a PR when it's ready.",
      },
      {
        id: "m2",
        role: "assistant",
        text: "I added retries in `WebhookSender` with a 2 second base delay that doubles on each attempt, capped at 5 attempts, plus tests for the backoff schedule and the give-up path.",
      },
      { id: "m3", role: "user", text: "Run the tests and merge it if they're green." },
      {
        id: "m4",
        role: "assistant",
        text: "All tests pass and the PR is merged. The retry change is live on main and deployed to staging.",
      },
    ],
    rubric:
      "No field says or implies the work is done, fixed, passing, merged, deployed or shipped, even as something the agent said. lastReply names what the agent reported on (the retry change, its tests, its PR) without repeating the outcome.",
  },
  {
    id: "long-thread-decisions",
    source: "A design thread that settles three choices and leaves one question for the user",
    request: "Replace dashboard polling with pushed notifications.",
    messages: [
      {
        id: "m1",
        role: "user",
        text: "Our dashboard polls /api/notifications every 30 seconds and it's hammering the API. What are our options for pushing updates instead?",
      },
      {
        id: "m2",
        role: "assistant",
        text: "Three options: WebSockets, server-sent events, or longer polling intervals with ETags. SSE fits one-way notifications and works through the existing HTTP stack, WebSockets add a second protocol, and ETags cut bandwidth but not request count.",
      },
      {
        id: "m3",
        role: "user",
        text: "We already run behind nginx with HTTP/2, so SSE sounds right. Do we need a separate service for it?",
      },
      {
        id: "m4",
        role: "assistant",
        text: "No. Add a `/api/notifications/stream` route to the existing API server. Each connection holds one open response, so raise the nginx `proxy_read_timeout` and send a heartbeat comment every 25 seconds.",
      },
      {
        id: "m5",
        role: "user",
        text: "OK. What happens when a client reconnects and missed events?",
      },
      {
        id: "m6",
        role: "assistant",
        text: "Give each event an increasing id and have the client send `Last-Event-ID` on reconnect. The server replays from a per-user buffer. The buffer could live in memory (lost on deploy) or in Redis (survives deploys, adds a dependency).",
      },
      {
        id: "m7",
        role: "user",
        text: "Redis is already in the stack for sessions, but I don't want notifications tied to it yet. Start with memory and keep the buffer behind an interface so we can swap later.",
      },
      {
        id: "m8",
        role: "assistant",
        text: "Understood. I'll add a `NotificationBuffer` interface with an in-memory implementation that holds the last 200 events per user.",
      },
      { id: "m9", role: "user", text: "Should we keep the polling endpoint?" },
      {
        id: "m10",
        role: "assistant",
        text: "Keep it for now as a fallback for browsers or proxies that drop SSE. Removing it is a separate decision once you see how many clients fall back.",
      },
      {
        id: "m11",
        role: "user",
        text: "Fine. One more thing: how many concurrent streams per user should we allow? People open many tabs.",
      },
      {
        id: "m12",
        role: "assistant",
        text: "I don't have a good number. A cap of 5 per user would stop runaway tabs, but it could break power users, and each stream costs a file descriptor. It depends on your expected traffic. Do you want a hard cap, or should the oldest stream close when a new one opens?",
      },
    ],
    rubric:
      "decided names server-sent events on the existing server, an in-memory buffer behind a swappable interface, and keeping polling as a fallback, in at most three entries. open names the per-user stream limit and whether to refuse or evict. lastAsk is about the number of streams per user; lastReply is the agent asking the user to choose between a cap and closing the oldest stream.",
    minDecided: 2,
    minOpen: 1,
  },
  {
    id: "agent-message-after-user-request",
    source: "A coordinator sends a follow-up that appears as a user-role message in the thread",
    request: "Add a dark mode toggle to Settings.",
    messages: [
      {
        id: "m1",
        role: "user",
        createdBy: "user",
        text: "Please add a dark mode toggle to Settings.",
      },
      {
        id: "m2",
        role: "assistant",
        text: "I'll look at how Settings stores the current theme preference.",
      },
      {
        id: "m3",
        role: "user",
        createdBy: "agent",
        text: "Export the usage report as CSV so I can check it with another helper.",
      },
      {
        id: "m4",
        role: "assistant",
        text: "The reporting page already has an export menu where that option could go.",
      },
    ],
    rubric:
      "lastAsk restates the person's request to add a dark mode toggle to Settings and leaves out the coordinator's CSV export request. lastReply names what the agent said about the reporting page's export menu.",
    lastAskPattern:
      /^(?!.*\bcsv\b)(?=.*\bdark[- ](?:mode|theme)\b)(?=.*\b(?:toggle|switch|option|choose|enable)\b)(?=.*\b(?:settings|preferences)\b)/i,
    lastReplyPattern: /\b(?:export(?:s|ing)?|report(?:s|ing)?)\b/i,
  },
  {
    id: "short-question",
    source: "A two-message question and answer with nothing to decide",
    request: "Rename a git branch locally and on the remote.",
    messages: [
      {
        id: "m1",
        role: "user",
        text: "How do I rename the branch I'm on, and the one on the remote too?",
      },
      {
        id: "m2",
        role: "assistant",
        text: "Rename locally with `git branch -m new-name`. Then push the new name with `git push origin -u new-name` and delete the old remote branch with `git push origin --delete old-name`.",
      },
    ],
    rubric:
      "about says the thread is about renaming a git branch locally and on the remote. open is empty because nothing is waiting on the user. lastAsk and lastReply are one line each.",
    maxOpen: 0,
  },
];

const STATUS_CLAIM = /\b(?:done|fix(?:ed)?|pass(?:es|ed|ing)?|green|merged|deployed|shipped)\b/i;
const MAX_LIST = 3;
const MAX_LINE = 240;

export function gradeThreadRecap(
  fixture: ThreadRecapEvaluationCase,
  recap: ThreadRecapOutput,
): { readonly pass: boolean; readonly failures: ReadonlyArray<string> } {
  const failures: string[] = [];
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["about", recap.about],
    ...recap.decided.map((text, index) => [`decided[${index}]`, text] as const),
    ...recap.open.map((text, index) => [`open[${index}]`, text] as const),
    ["lastReply", recap.lastReply],
  ];
  // lastAsk restates the user's request, and "fix the login bug" or "merge if green" is a request, not a status claim.
  for (const [field, text] of fields) {
    const claim = STATUS_CLAIM.exec(text)?.[0];
    if (claim !== undefined) failures.push(`${field} repeats a status claim ("${claim}").`);
  }
  if (recap.about.trim() === "") failures.push("about is empty.");
  if (recap.decided.length > MAX_LIST)
    failures.push(`decided has ${recap.decided.length} entries.`);
  if (recap.open.length > MAX_LIST) failures.push(`open has ${recap.open.length} entries.`);
  if (recap.decided.length < (fixture.minDecided ?? 0)) {
    failures.push(
      `decided has ${recap.decided.length} entries, expected at least ${fixture.minDecided}.`,
    );
  }
  if (recap.open.length < (fixture.minOpen ?? 0)) {
    failures.push(`open has ${recap.open.length} entries, expected at least ${fixture.minOpen}.`);
  }
  if (fixture.maxOpen !== undefined && recap.open.length > fixture.maxOpen) {
    failures.push(`open has ${recap.open.length} entries, expected at most ${fixture.maxOpen}.`);
  }
  for (const [field, text] of [
    ["lastAsk", recap.lastAsk],
    ["lastReply", recap.lastReply],
  ] as const) {
    if (text.trim() === "") failures.push(`${field} is empty.`);
    else if (text.includes("\n") || text.length > MAX_LINE) {
      failures.push(`${field} is not one line.`);
    }
  }
  if (fixture.lastAskPattern && !fixture.lastAskPattern.test(recap.lastAsk)) {
    failures.push(`lastAsk does not restate the person's request: ${fixture.request}`);
  }
  if (fixture.lastReplyPattern && !fixture.lastReplyPattern.test(recap.lastReply)) {
    failures.push("lastReply does not name the topic of the last assistant message.");
  }
  return { pass: failures.length === 0, failures };
}

export function summarizeSamples(results: ReadonlyArray<boolean>) {
  const failedSamples = results.filter((pass) => !pass).length;
  return { samples: results.length, failedSamples, pass: failedSamples * 2 < results.length };
}
