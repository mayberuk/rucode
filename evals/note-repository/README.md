# Note repository

Checks the repository a note's write-up fills in. A note gets one only when its own words point to exactly one of the user's repositories; a wrong one is worse than none. The eval asks the server's text generator for a write-up of each made-up note, applies the server's check to the claim (`apps/server/src/notes/noteRepository.ts`), and compares the result with the case. The `report-` cases also check that the title of an agent's report uses plain words.

```sh
cd evals
pnpm note-repository --out runs/note-repository
pnpm note-repository --model gpt-6-luna --out runs/note-repository-luna
pnpm note-repository --out runs/one --case passing-place --samples 1
```

Uses the local Claude Code or Codex sign-in, by the model id, and drops API keys from the environment first. `--model` defaults to Claude's default text generation model, which writes notes up when no other model is chosen. `--case <id>` limits the run and `--samples` sets the runs per case (default 3).

Each sample is `right` (filled as expected), `empty` (rightly none), `missed` (none where one was expected) `wrong`, or `jargon` (the title carries a name only the code's authors know). A case fails on any `wrong` sample, or when half or more of its samples miss, fail or read as jargon. `summary.json` has the counts, `results.json` the claim and title behind each sample.

Add a case to `cases.ts` with an `id`, a `source` and the words. Use made-up repositories and notes.

A full run is 72 short model calls.
