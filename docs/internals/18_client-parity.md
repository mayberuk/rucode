# Client parity

RuCode is one product on every client. The most common defect in this repo is a change that reaches one client and leaves the others behind: a feature that works on a desktop screen and falls apart on a phone, or a bug fixed in one client's copy of some logic while the other copies keep it. This page is what authors and reviewers (AGENTS.md, the `Surface Parity` check, CodeRabbit) hold changes to.

## Clients

- **Web** (`apps/web`), which **desktop** (`apps/desktop`) wraps and extends through Electron IPC.
- **The web app on a phone**, opened from the Home Screen. It is the same code as web, so it is a layout and touch requirement, not a second build.

A new feature, or a change to something a user does or sees, ships on all of these in the same PR. A follow-up, "deferred", "later", "separate PR", "next PR in the stack" or "out of scope" is not a way to leave the phone out: if the work is too large for one PR, the PR is too large, not the phone optional.

## On a phone

A feature works well on a phone when someone can finish the same task there with a thumb:

- At 390 px wide nothing scrolls sideways, is cut off, or hides behind the notch or the home indicator.
- Everything that shows on hover also opens with a tap or a long press.
- Controls are large enough to tap, and the on-screen keyboard doesn't cover the field or the button that goes with it.
- There is a way back inside the app, because a Home Screen app has no browser buttons.
- Coming back after the phone was locked shows current state, not a stale screen.

## The native apps

`apps/mobile` (React Native) and `apps/mobile-nitro` (Nitro UI) are upstream T3 Code's. RuCode adds no new features to them, because each one would be built twice more for apps we don't ship. They keep what they have:

| Client                                   | Where Chief and coordinator changes go                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Web, desktop and the Home Screen web app | Chief's conversation and desk, workspace drivers, and plan estimates share the web client.        |
| `apps/mobile` (React Native)             | Keep the existing thread list, Needs you and Ready to try views, and native thread notifications. |
| `apps/mobile-nitro` (Nitro UI)           | Keep the existing thread list, Needs you and Ready to try views, and native thread notifications. |

Keep both native apps building and able to read shared contracts. Optional fields let an older client
keep the values it already understands. Shared logic fixes reach both apps through
`packages/client-runtime`.

## What may stay on one client

Leaving web, desktop or the phone out needs a reason in the PR's **Surfaces** section, and only these count:

- Desktop only: Electron windows and pop-outs, install and update flows, multi-window drag and drop. On
  macOS, closing the main window while Chief notifications are active hides it so the renderer can
  keep delivering notices. Quitting still exits the app.
- Not on a phone: keyboard shortcuts, and panels that need a wide screen, when the same task has another way in on the phone. Name that way.
- Phone only: install and Home Screen behaviour, phone alerts, swipe gestures.

A reason excuses only the omission it explains, and only the platform-bound piece: the rest of the feature still ships everywhere it works without that piece.

## Shared logic

Non-rendering logic (derivation, sorting, filtering, parsing, formatting, gating, drafts, model selection, PR and git status) lives in `packages/client-runtime`, so a fix there reaches every client. `client-runtime` has no React: apps keep rendering, layout, React hooks and platform adapters, and their hooks call the shared logic.

- Do not add a new copy of such logic in an app. Put it in `client-runtime`, even when only one client uses it today.
- Before fixing such logic in one app, search the other apps and `client-runtime` for the same rule. Fix every copy, or replace them with the shared version. A copy left with the same bug means the bug is not fixed.
- When an app re-implements something `client-runtime` already has, use the shared version instead of patching the copy.

## Agent reach

A capability a user triggers is a service method that an MCP tool (`apps/server/src/mcp/toolkits`) and scheduled tasks can reach, not logic only the WebSocket handler calls. A new field on a user command also reaches the matching MCP tool's input. Client-only preferences and playback need no tool; anything that triggers a command or changes shared state does.

## The Surfaces section

Every PR that touches a client, a contract or a user-triggered capability fills in the template's **Surfaces** section: one line each for web/desktop, the web app on a phone, `client-runtime` and agents. A client line says "done", or names the feature left out and which reason above applies. The phone line says how it was checked. The `client-runtime` and agents lines may instead say why none was needed ("rendering only", "no new capability"). "N/A", a follow-up link, "deferred" or a deleted section is not a reason. A PR that touches `apps/mobile` or `apps/mobile-nitro` adds a line for it.
