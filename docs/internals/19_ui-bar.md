---
paths:
  - "apps/**/*.{tsx,css,astro,html}"
  - "packages/**/*.{tsx,css}"
  - "apps/*/src/i18n/translations/en.json"
  - "apps/marketing/src/i18n/en.ts"
  - "packages/shared/src/themePalettes.ts"
  - "**/sketches/**"
  - "**/mocks/**"
  - "DESIGN.md"
  - "PRODUCT.md"
---

# UI bar

This decides whether a screen, a change to one, a mock or a sketch is good enough to show. Below it, nothing reaches Biruk at any stage: not as a mock "to react to", not as "ready to try". Fix it first, or say in words that it isn't ready and why. Passing tests, a clean detector and "looked at in light and dark" don't answer any question below.

## The questions

Someone who didn't build it answers these from pictures of the running app. A fault is **serious** if someone is misled or can't act, or text is clipped or broken. With one open it isn't ready. The count of "no" decides nothing: four shipped screens got seven to nine.

1. **Does everything belong?** Each item is something the person can act on, or needs to know, now. Work for a later step, an agent's own business and anything already shown elsewhere is left out and not counted.
2. **Is it clear in five seconds?** Someone who has been away for two days can say what the screen is for and what each item asks of them, without opening anything.
3. **Is the next step obvious?** One action leads. A button says what pressing it does. A state such as "Pending" comes with what to do about it, or who acts.
4. **Would a person say these words?** Read every visible sentence aloud, including text written by an agent, the server or another program. No internal terms, field labels, codenames or raw Markdown. Layout can't rescue a bad sentence: fix the source, or leave the item out.
5. **Is it calm without being bare?** Few words, nothing said twice, no identical row of buttons repeated down the page; detail opens on demand. But no holes or loose text, and what can be clicked looks like it.
6. **Does the eye land on the right thing?** The most important fact is seen first. Weight and colour go to it and little else.
7. **Was it made by the same hand?** Beside a picture of the nearest existing screen at the same size, spacing, type, density and icons match. It sits where a person would look for it, next to what it's about.
8. **Does it hold with real data?** Take the longest and worst records the program really writes, not tidy samples. Include the first state, before anything is set up, plus none, one, many, loading and failed.
9. **Is it finished everywhere?** Look at T3 Chat dark and light and one other theme, at desktop width and at 390 px; colours come out right in every built-in theme. Keyboard, focus and contrast meet the accessibility section of PRODUCT.md.
10. **Is it worth showing?** The idea was thought about, and nothing looks generic or AI-made (see the anti-references in [PRODUCT.md](../../PRODUCT.md)).

```text
❌ DON'T  Person-only step: approve the result (waits: merge; done when: a yes is recorded). Can this be done?
          [It is done]  [I will do it when the run gets there]  [It will not be done]
✅ DO     Merge the new accounts page?   Checks passed · 3 screens changed
          [Merge]  Look first
```

## How to get there

1. Capture the nearest existing screens and the real records before drawing. An open layout gets two or three directions that differ in idea, not in colour. Show only what passes, usually the best one.
2. Build mocks from the app's compiled styles and components, inside the whole app window. Never hand-write an imitation.
3. Render it, look at the pictures at full size, fix, repeat.
4. Give the pictures and this page, not your reasons, to one fresh agent that didn't build it. It first writes what the screen asks of it, then each fault, serious or small, and where. A first answer you didn't mean is a serious fault.
5. Fix every serious fault; someone who didn't build it checks only those against new pictures. Ask a new full reader only if the layout changed. List the small faults that stay for Biruk, in plain words.
6. Handing on is vouching. Before you tell Biruk something is ready, open the pictures yourself, even when another agent already passed them.

## What a pull request shows

When a pull request changes a UI file, the required `Check` reads the **UI review** section of its text. It needs before, after and phone images, the data they show, the reader and the commit they saw, their five-second answer, and each serious fault with the commit of its fix, who checked it and against which picture.

- **Nothing to see?** Write `No visible change: <why>` instead. Text added to a translation file always needs the review.
- **UI files changed after the reader looked?** A fix listed with its check, for a small fault too, covers changes up to its commit. If none of the rest can be seen, add `Since then: <full id of the latest commit>, <why nothing visible changed>`.
- **Upstream sync?** Commits already on upstream's main are exempt. RuCode's own commits in the sync are not.
- **Scenario result?** Paste the table that `vp run scenarios:prove` writes to `scripts/.e2e/prove/proof.md` for the current commit, or write `Scenario: none: <why>`. Android, the desktop shell and provider protocols are good reasons, because [scenarios](15_testing.md#scenarios) run only on web and pooled iOS. A missing result is a warning and does not block.

Editing the text makes `Check` read it again.

The images are public. Keep the shape and length of the real records, and replace every name, prompt, path, address, credential and other private value.

`Check` proves that something was said, not that it's true or that the screen is good. It never sees a mock, a screen drawn from a plain `.ts` file, how a merge conflict was resolved, or words that come from the server or another program. Those rest on the steps above. The scenario result is pasted text too: the check trusts it, and nobody reruns it.

## Who wins

- This page decides whether it's good enough. [DESIGN.md](../../DESIGN.md) decides how it looks, [PRODUCT.md](../../PRODUCT.md) who it's for, and [10_web-ui.md](10_web-ui.md) how it's coded. To change the look, change DESIGN.md first.
- When requests pull apart: the app's look beats a unique one, though the idea can be new. Compact with a way to open beats both showing everything and showing too little. Delight is one small thing on a real event.
- General advice helps within those limits and never overrides them: personal design rules, the `impeccable` skill (use `critique`, `audit` and `polish`; `shape` when the layout is open), and dispatch's sketch and design-judge agents. None of them replaces the fresh reader.
- Don't use the `frontend-design` skill for RuCode screens. It exists to invent a new look, and RuCode has one.
