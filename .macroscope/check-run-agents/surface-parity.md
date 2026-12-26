---
title: Surface Parity
model: gpt-6-1-sol
reasoning: medium
input: full_diff
tools:
  - browse_code
  - modify_pr
include:
  - "apps/web/src/**"
  - "apps/mobile/src/**"
  - "apps/mobile-nitro/src/**"
  - "packages/client-runtime/src/**"
  - "packages/contracts/src/**"
exclude:
  - "**/*.test.*"
  - "**/i18n/**"
  - "**/*.css"
requires:
  - Check
maxBudgetPerRun: 2
maxBudgetPerPR: 6
conclusion: neutral
---

# Surface parity review

Read `docs/internals/18_client-parity.md` first and hold the PR to it: which clients exist, what a phone needs, what may stay on one client, where shared logic lives, and when a capability needs an MCP tool. This check catches a change that works on a desktop screen and not on a phone. Unlike the other checks, it reviews the whole PR.

Read the PR description next. Its **Surfaces** section may give a reason a client is left out. Accept only the reasons the page lists, and only for the omission it names: platform-bound work, which you verify with `browse_code`. A missing **Surfaces** section, a blank, "N/A", a follow-up or stacked-PR link, "deferred", "later", "separate PR", "out of scope", or a reason that names no client and feature is not a reason: flag the omission as if nothing were said.

Answer four questions. Verify every finding with `browse_code` on the PR head before you post it:

1. **The phone left out.** The PR adds or changes something a user does or sees in `apps/web/src`, and it can't be used in the web app on a phone. Hold it to the page's phone list and flag only what the code shows: content or an action that exists only on hover, a fixed width wider than 390 px, a view with no way back, or a feature hidden at narrow widths with no other way in. Name the element and the missing way in. Also flag an Electron-only path whose feature the web app could have. Do not flag a missing counterpart in `apps/mobile` or `apps/mobile-nitro`: those apps get no new features. Do flag a contract change that an app which doesn't know the new field can't read.
2. **A fix in one copy of duplicated logic.** The PR fixes non-rendering logic inside `apps/web/src`, `apps/mobile/src` or `apps/mobile-nitro/src`. Search the other apps and `packages/client-runtime` for the same function or rule. Flag the fix when another copy still has the bug (name it), or when client-runtime already holds a shared version this app re-implements (name it). If neither exists, there is no finding.
3. **New shared logic placed in an app.** The PR adds pure non-rendering logic (no React, JSX, DOM, React Native or native-module API) to an app instead of `packages/client-runtime`, including derivation written inline in a hook or component. Do not flag the React hook or component itself, rendering, layout or platform adapters: `client-runtime` has no React.
4. **Agent reach.** The PR adds a user-triggered capability (a new RPC in `packages/contracts`, or a new field on an existing command) and no MCP tool under `apps/server/src/mcp/toolkits` exposes it, or the new field does not reach that tool's input schema. Name the toolkit file, or confirm none exists. Skip client-only preferences and playback unless they trigger a command or change shared state.

## Reporting

Post one brief inline comment per finding, on the line that introduces the one-sided change. Cite what you verified (the element and width, the unpatched copy, or the MCP toolkit) and the smallest fix: add a tap or a narrow layout, move it to client-runtime, or add or extend the MCP tool. Surfaces text settles a finding only when it names a reason the page lists for that omission. Do not comment on styling, copy, tests, or legacy gaps the PR does not touch.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
