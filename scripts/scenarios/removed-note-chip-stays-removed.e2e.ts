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
  },
);
