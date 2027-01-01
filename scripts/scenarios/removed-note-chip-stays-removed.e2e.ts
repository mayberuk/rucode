/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const NOTE = "Invoices round the wrong way";

test(
  "A note removed from the composer stays removed after a reload",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Note draft", messages: ["first"] });

    await t3.open("/notes");
    await screen.getByRole("textbox", { name: "Add a note" }).tap();
    await browser.keyboard.type(NOTE);
    await browser.keyboard.press("Enter");
    await screen.getByText(NOTE).waitFor();

    await t3.open(thread);
    const composer = screen.getByRole("textbox");
    await composer.tap();
    await browser.keyboard.press("Alt+Shift+N");
    await screen.getByRole("option").waitFor();
    await browser.keyboard.press("Enter");
    await expect(composer).toContainText(NOTE);

    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.press("Backspace");
    await expect(composer).not.toContainText(NOTE);
    // The draft is saved on a short delay.
    await expect
      .poll(() =>
        browser.evaluate(
          () =>
            localStorage.getItem("t3code:composer-drafts:v1")?.includes("t3-context://v1/note/") ===
            true,
        ),
      )
      .toBe(false);
    await browser.reload();
    await screen.getByText("first fixture turn complete").waitFor();
    await app.screenshot("after-reload");

    await expect(composer).not.toContainText(NOTE);

    await composer.tap();
    await browser.keyboard.press("Alt+Shift+N");
    await screen.getByRole("option").waitFor();
    await browser.keyboard.press("Enter");
    await expect(composer).toContainText(NOTE);
    await screen.getByRole("button", "Submit message").tap();
    await expect
      .poll(() =>
        browser.evaluate(
          (note) =>
            [...document.querySelectorAll('[data-message-role="user"]')].some((message) =>
              message.textContent?.includes(note),
            ) === true,
          NOTE,
        ),
      )
      .toBe(true);
    await app.screenshot("note-only-sent");
  },
);

const FIRST = "Refunds miss the ledger";
const SECOND = "Export drops the last column";

test(
  "Notes pasted where a note chip was just removed stay in the composer",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Note paste", messages: ["first"] });

    await t3.open("/notes");
    for (const title of [FIRST, SECOND]) {
      await screen.getByRole("textbox", { name: "Add a note" }).tap();
      await browser.keyboard.type(title);
      await browser.keyboard.press("Enter");
      await screen.getByText(title).waitFor();
    }
    const copyNotes = async (titles: string[]) => {
      await t3.open("/notes");
      await screen.getByText(FIRST).waitFor();
      for (const title of titles) {
        await expect
          .poll(() =>
            browser.evaluate((wanted) => {
              const buttons = [...document.querySelectorAll<HTMLElement>("main button")];
              const row = buttons.find(
                (button) =>
                  button.hasAttribute("aria-pressed") && button.textContent?.includes(wanted),
              );
              if (row?.getAttribute("aria-pressed") === "true") return true;
              (row ?? buttons.find((button) => button.textContent?.trim() === "Select"))?.click();
              return false;
            }, title),
          )
          .toBe(true);
      }
      await browser.keyboard.press("ControlOrMeta+c");
    };
    const composer = screen.getByRole("textbox");
    const attachNewestAndSelectAll = async () => {
      await composer.tap();
      await browser.keyboard.press("Alt+Shift+N");
      await screen.getByRole("option").first().waitFor();
      await browser.keyboard.press("Enter");
      await expect(composer).toContainText(SECOND);
      await browser.keyboard.press("ControlOrMeta+a");
    };

    await copyNotes([FIRST]);
    await t3.open(thread);
    await attachNewestAndSelectAll();
    await browser.keyboard.press("ControlOrMeta+v");
    await app.screenshot("pasted-over-chip");
    await expect(composer).toContainText(FIRST);

    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.press("Backspace");
    await copyNotes([FIRST, SECOND]);
    await t3.open(thread);
    await attachNewestAndSelectAll();
    await browser.keyboard.press("Backspace");
    await browser.keyboard.press("ControlOrMeta+v");
    await app.screenshot("pasted-after-removal");
    await expect(composer).toContainText(FIRST);
    await expect(composer).toContainText(SECOND);
  },
);
