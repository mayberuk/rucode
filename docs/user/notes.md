# Notes

Use notes to keep an idea, a to-do or something broken, and come back to it when you're ready.
On web and desktop, choose **Notes** in the sidebar footer or **Open notes** in the command
palette. Notes appear when a connected environment supports issues. They have their own page, not
a place in **Issues**.

## Save from anywhere

- **In a thread.** Send `/note` followed by your words, or `/flag` for something broken. The note
  links back to the thread, and nothing is sent to the agent. Attached images are saved with it.
- **On the Notes page.** Type in **Add a note** and press `Enter`. Paste, drop or use the paperclip
  to send files with it, with or without words.
- **From any screen.** Press `Alt+N` on Windows or Linux, or `⌥N` on macOS, or choose **New note**
  in the command palette. Type your words, add up to 20 files by pasting, dropping or choosing
  **Attach file**, and choose **Save** or press `Cmd+Enter` or `Ctrl+Enter`.
- **Through an agent.** Ask an agent to save a note.

`/note` and `/flag` take words and images. Remove any other attachment before you send. If a note
can't be saved, your words stay where you typed them.

A new note reads **Filling in** while an agent writes it up. If something is unclear, the note asks
a question under **Not sure**. Choose an answer on the note.

A note saved outside a repository gets one from the write-up when its words point to exactly one of
your projects' repositories. Otherwise it stays without one.

## Pictures and files

Open a note to paste, drop or **Attach file**. It saves at once. Choose a picture to enlarge it,
or a file to download it. Removing one deletes it for good, so RuCode asks first. Reopen a closed
note before changing its files.

In a note's issue panel beside a chat, a paste with no field focused goes to the chat's message
box. Drop the file on the panel or use **Attach file** there.

## Open, Picked up and Closed

- **Open** is waiting for someone to take it.
- **Picked up** has a thread working on it. Choose **Start it** to start one. A note that started by
  itself also offers **Stop it**, which puts it back to Open. Attaching a note to a message doesn't
  pick it up.
- **Closed** is finished. A Picked up note closes by itself when its thread's pull request merges
  and the thread has no other pull request open, or when you settle the thread. Automatic
  settlement doesn't close it. You can also choose **Close it** yourself, or **Reopen** later.

The page opens on **Yours**, the open notes you wrote, newest first. **From agents** lists the ones
agents saved, by repository. **Someday** and **Closed** hold the rest. Notes whose work is ready to
check, or is being done, come first. Choose a repository to see only its notes. The **⋯** menu can
group your own notes by repository and show **All open notes** in one list, with a robot marking an
agent's note.

Open a note and choose **Edit** to change the title or words. Choose **Save** or press `Cmd+Enter` or `Ctrl+Enter`. When you change
the words, the agent writes the rest again. Choose **Problem** or **Idea** on the note to change
its label. Reopen a closed note before editing it.

If you report a fault that was already fixed, RuCode first runs a short check. If it looks like
the same fault and the check doesn't find it gone, work starts by itself and the note says
**Started by itself**. Choose **Stop it** to stop that. A fix that fails twice doesn't start
again, and the note says so. A report also waits for you to choose **Start it** if an agent without
**Full access** made it, or fixed or closed the earlier note. Notes saved or closed with `t3 note`
or by an outside agent wait too, and a merged pull request counts by the access of the thread that
fixed it, not by who merged.

Choose **⋯** > **Review five at a time** to go through open notes one by one: **Start it**, **Later** or
**Close it**.

## Work with several notes

Choose **Select** or hold a note on a touch screen. Tap notes to select them, or Shift-click
to select a range. **Cancel** or `Esc` returns to the list and keeps your unfinished add line.

- **Copy**, or `Ctrl+C` (`⌘C` on macOS), puts a link to each selected note on the clipboard. Pasted
  into a chat, they attach the notes. Elsewhere, and on a device that can't open a note's machine,
  they read as titled links. Copying a sent message or a draft keeps its note links the same way.
- The selection stays when you switch lists.
- Close or reopen the selection, or move it between **Open** and **Someday**. **Undo** reverses
  the changes together. Notes a thread is working on stay open when you move others to Someday.
- **Start a chat** opens a draft with the notes attached. You decide what to write and when to
  send it. The draft opens in the project the notes share, or your default project. Each machine
  needs a project for its notes to be attached.

## Someday and reminders

Use **Remind me** on a note to move it to **Someday**, or to bring it back on Monday, on a date you
pick, or after another note. Choose **Back to Open** to return it from Someday.

## Find a note

Search looks through every list, closed notes too, by words and repository. You can drag a note from the list onto a message box.

## Notes on other machines

Agents and `t3 note` can find and change notes on every machine linked with **Full access**. A note
stays on the machine where it was made. A machine that is off is named as not searched.

`t3 note` works on this machine unless you name another with `--machine`:

```sh
t3 note list --since 2026-12-20 --machine Devbox
```

## Attach notes to a message

In a project whose environment supports issues, choose **Note…** from the composer paperclip
menu or press `Alt+Shift+N` on Windows or Linux or `⌥⇧N` on macOS. The shortcut works when
a terminal doesn't have focus.

The picker shows the current project's open notes and those of your other connected machines,
including **Picked up**. A note from another machine is marked with that machine's icon and name.
Machines that couldn't be searched are named below the list. Your notes appear under **Yours**
and notes that agents wrote under **Agents**, each newest first. Type in **Search notes** to find
titles containing every word you type.

- Use the arrow keys to move and `Tab` or a click to select or deselect a note.
- Press `Enter` or choose **Attach N notes** to attach your selection. If you haven't selected
  any, this attaches the highlighted note.
- Press `Esc` or click outside to close the picker. **No open notes** offers **New note**.
  **No notes match** means your search found no matching titles.

A note from another machine sends its text without its files, and RuCode names the files it left
behind. The note stays **Open** and isn't linked to the thread. The `@` menu lists only the
current project's notes.

You can also type `@` in the composer. A bare `@` offers up to five of today's open notes
under **Notes**, alongside the other `@` suggestions. Type part of a title to see up to five
matches from the current project. Every typed word must occur in the title. Open notes come first,
followed by closed notes, with the most recently edited first in each set. When you continue a
matching query across spaces, the menu shows only notes once you start a second word. It closes
when there are no matches. If you leave `@word` as typed, without a `/`, `\`, or `.`, it stays
plain text. An explicit path such as `@./path` becomes a file chip.

Hover over or focus a note chip in the composer to see the note's current state, repository,
excerpt, and images. Choose **Open note** to see it on the Notes page. Images from attached notes also appear as
thumbnails in the composer.

The message carries the note's text and files as they are when you send. You can keep editing the
note up to that point. The message includes only the beginning of a very long note, and the agent
can read the rest. The message and its notes' files count toward the same
[attachment limit](./composer.md#attach-files).

Send notes from a thread on the same machine. You can't attach notes when starting a side chat,
editing an already queued message, or sending to multiple models. A message you queue with a
note keeps it. Stashed notes can't go in an answer. Restore the stashed prompt after you answer
the agent's question.

## Find notes after sending

A note from the thread's own machine links to the thread when you send a message carrying it.
Attaching a note to a draft leaves it unlinked. If the message sends but a note fails to link,
RuCode warns you. **Open note** takes a note from another machine to that machine.

On web and desktop, hover over a note chip in a sent message to see the **As sent at {time}**
preview. Choose **Open note** to see the current note. In thread details, the **Notes** group
shows a count and lets you open each linked note, separately from **Issues**.

On your phone, you can see note chips on sent messages. The Notes page and hover previews are
available on web and desktop.

## Settling a thread closes the notes it picked up

Settling a thread marks the notes it picked up **Closed**, whether you settle from the sidebar, the
command palette, your phone, or through an agent. A note you only attached to a message there stays
open, also when a pull request of that thread merges. Automatic settlement leaves notes alone,
including settlement after the default seven days of inactivity or when a linked pull request
merges or closes. Un-settling a thread on its own leaves its notes in their current states.

On web and desktop, the sidebar footer shows a notice for about five seconds. When notes are
counted, it reads **Settled · N notes marked done** for one thread. Choose the undo action,
shown as your shortcut followed by **to undo**, or as **Undo** when no key is assigned. You can
also press `⌘Z` on macOS or `Ctrl+Z` on Windows and Linux by default. Undo un-settles the
thread first, then restores each counted note to its previous state, such as **Picked up**.
Only notes the app could read as picked up within about two seconds before settling count toward
the notice and can be restored.

Settling from your phone also shows Undo for about five seconds, but it only un-settles the
thread; the notes stay closed. Settling through an agent closes the notes and offers no Undo.

## Where the files are

Notes are Markdown files on the environment's machine, with their attachments kept alongside
them. By default, they live in the `notes` folder in the RuCode home. To change the folder for an
environment, go to **Settings → Source control & issues → Issue trackers**, enter the folder in
the **Notes** row and choose **Save**. Choose **Use default** to switch back.

Use an absolute folder path or start with `~` (for example, `~/notes`) to use the environment's
home folder. The folder can't be the root of a drive or filesystem. RuCode reads the folder
setting each time you use notes, so changes take effect without a restart. To share notes
between environments, point each environment at its own copy of a folder you sync yourself.
