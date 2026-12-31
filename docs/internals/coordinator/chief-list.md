# The list of promises

Where all work stands now, what the person asked for, and warnings when agreed work goes quiet. The code is in `apps/server/src/promises/` and `packages/contracts/src/promises/`. This page is
for whoever adds to it.

## What decides a line

What is true now outranks what was written down earlier. `now` speaks from chats, their merge
requests and open questions, and plan files only add a count of the parts nothing has touched. Plan
files used to lead, and the list then opened with parts agreed months before.
[`nowList.ts`](../../../apps/server/src/promises/nowList.ts) makes the lines.

- **Overseen chats** come from each login's coordinator: Chief's own over `CoordinatorService`, a
  linked one from the snapshot in its `coordinator_directory` answer, which only a full-access call
  gets. `idleSince` in it says whether a chat runs. Without an answer the last one stays, with
  "can't tell since".
- **A merge does not end a promise** while another chat linked to it goes on or a linked plan has
  open parts. The merge then shows under the chat's own name.
- **Who has to act** is only named where a field says so (`waitingOn.kind`, a hold's `waitsFor`).
  A reason or step is free text and is never searched for a name.
- **The line limit** cuts finished work first, then running work. What waits for someone is cut only
  by the byte limit of Chief's turn, once nothing else is left.

## Records

All live in the coordinator store (`CoordinatorStore`) of the server that keeps them.

| Record or setting                             | Holds                                                             | Lives on           |
| --------------------------------------------- | ----------------------------------------------------------------- | ------------------ |
| `promise` (`PromiseEntry`)                    | name, the person's messages, asks, links, decisions               | Chief's server     |
| `work-reading` (`KeptReading`)                | the last reading of each login, failures and pull request changes | Chief's server     |
| `list-event` (`ListEvent`)                    | `warning`, `recorded`, `outage`, `cut`; removed after 60 days     | Chief's server     |
| `piece-wait` (`PieceWaits`)                   | why a piece waits                                                 | the piece's server |
| `promiseList`, `promiseView`, `promiseChiefs` | mode and start times, the live view chat, linked Chiefs           | Chief's server     |

## A piece's facts

`pieceFacts` joins sources and judges nothing. `recorded` is the latest of the ledger's rows and
approvals, the run feed, the pull request and the branch.

- **Branch:** the branch named exactly after the piece. It counts only for commits after the
  initiative began that are not on the default branch's own line.
- **Pull request:** the one the ledger names, else a synced one in the piece's repository whose head
  branch is the piece's name and that was linked after the initiative began. So work on a
  differently named branch is seen only if the ledger names its request.
- **Finished:** merged (ledger, pull request, final gate or branch), dropped, or closed with the
  initiative. A run or gate after a merge opens the piece again.
- A release is tracked only for the `rucode` repository, from local release tags.

| Fact                          | Source                                       | Age                                                |
| ----------------------------- | -------------------------------------------- | -------------------------------------------------- |
| Pieces, approvals, gates      | dispatch ledger and run feed                 | read per reading; a reading is reused for a minute |
| Branch commits                | local git                                    | as last fetched                                    |
| Pull request state and checks | synced pull requests                         | `syncedAt`; the line says "as of" after 30 minutes |
| Chats nobody oversees         | RuCode's thread list                         | not settled and active in the last 7 days          |
| Overseen chats                | the login's coordinator                      | asked with each round of readings                  |
| Questions, ready work, waits  | the coordinator store                        | per reading                                        |
| Another login                 | `chief_work_reading` over a full-access link | asked about once a minute, 10 second limit         |

A reading counts as fresh for three minutes (`READING_COUNTS_MS`).

## Order of states

`judge.ts` takes the first that applies: finished; a standing decision (dropped, parked, until a
date); needs a yes again; no yes recorded; held by a wait; after another piece; quiet; moving.
`cant-tell` replaces the state when a source covering the piece failed, and the line keeps what was
last known. A decision on the piece beats one on a link; otherwise a decision holds a piece only when
no other open ask still wants it.

## Waits

`coordinator_piece_wait` records them; `waitRefusal` sets the limits, counted from the first wait
since something was recorded. A wait ends at the earliest of `until`, `nextCheckAt`, being ended, or
being replaced.

| Reason                                       | Longest  | Also needs                                              |
| -------------------------------------------- | -------- | ------------------------------------------------------- |
| `our-piece`                                  | 8 hours  | `need` naming the missing thing (12 characters or more) |
| `your-answer`, `usage-limit`, `machine-slot` | 24 hours |                                                         |
| `other-person`                               | 14 days  | `person` and `nextCheckAt` within 24 hours              |

## Warnings

A warning is due when a piece that is moving or quiet has had nothing recorded for two hours
(`QUIET_MS`), or two hours after what it was quiet from, or when a hold ended, whichever is later.
It gets at most one more ("still") two hours after the first. Due items are collected into one
message of up to 2000 characters, and messages are at least two hours apart (`MESSAGE_GAP_MS`).
Old initiatives (14 days without an event and no open link) get none.

## When a source fails

| Source                                                   | Lines that say "can't tell since" |
| -------------------------------------------------------- | --------------------------------- |
| `login`, `initiatives`, `feed`, `pull-requests`, `waits` | every piece of that login         |
| `initiative:<slug>`                                      | that initiative's pieces          |
| `branches:<repository>`                                  | that repository's pieces          |
| `chats`, `calls`, `ready`                                | lines about those chats or items  |

A covered piece gets no quiet warning, since silence proves nothing. A source failing for two hours
gets its own warning. Other lines keep their state and warnings. An initiative, or a piece of an
open one, that disappears counts as a failed source, and the old copy stays. So a renamed or split
piece stays until the old one is marked dropped.

## Which server judges

With Chiefs on linked servers, only Chief's server judges, and among them the one whose Chief was
made first (`listRunsOn`; ties go to the lower environment id). Promises, decisions and warning
history are in that server's store. The others say where the list runs.

## The person's own act

`isPersonsAct` accepts a message typed on web or mobile and an answer the person gave to a card. It
rejects scheduled, agent, linked, guest and delegated messages, and answers Chief or a timeout gave.
Entries and decisions keep the messages of the turn that made them.

## What is not covered

The recorded facts of a plan name no worker, so a part has "no recent record", never nobody on it.
Unlinked chats that neither run nor ask are not listed, nor are chats a coordinator only follows on
another server. Nothing here starts work: the list's only action on work is telling Chief, who asks a coordinator.

## The Bird's-eye view

A separate list from the one above: the browser draws it from Chief's snapshot and each login's coordinator feed (`apps/web/src/components/chief/birdsEye/`). It has no server store of its own, which would be a second copy that can go stale.

- **A question needs a linked chat** while the view is on, so each line can be opened and the server can check it.
- **Only an end removes a question:** the chat ended or was dropped, the pull request merged or closed, or the recorded decision was made. Progress, such as a new run or commit, does not. This also holds with the view off.
- **A request of the chat never removes a question.** The chat shows only its newest one, and one can leave because it was answered, expired, was cancelled or has a newer one before it. So any change marks the question and Chief decides. Working out the reason was tried and kept going wrong. A question written in a reply doesn't count as a request here: Chief takes those over, and later replies drop them.
- **Unclear stays, marked as being checked:** the person wrote in the linked chat after the question, or its request changed (wakes Chief once), or the linked login did not reply (wakes nobody).
- **Nothing shows from a login that cannot be reached**, Chief's own included. Its last snapshot is kept but not drawn. A login never reached since the app opened has no known time, so its line says only that it is offline.

## Trial, live view and Off

`chief_list` with `view: "trial"` returns the trial page: messages per day, unreadable time, each
warning with what was recorded next, and a "Wrong lines" section to fill in.

`replay.ts` replays past records through the judge and prints the messages of each day:

```sh
node apps/server/src/promises/replay.ts --initiatives <folder> --feed <file> \
  --repo <name>=<checkout> --from 2026-12-01 --to 2026-12-07
```

The live view (`ListView.ts`) needs no turn. A server task creates a chat and appends each post as
external history (`thread.external-history.append`), at most every 30 minutes, then snoozes the chat
again five minutes after a post that changed something. Archiving the chat stops it.

**Off:** nothing is read or judged, nothing goes into Chief's turns, no warning is sent (one still
due is written down) and the live view gets no posts. Stored records stay.
