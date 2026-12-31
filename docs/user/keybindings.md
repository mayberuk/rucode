# Keybindings

Customize keyboard shortcuts in **Settings → Keybindings** on web and desktop. That page lists every available command ID and default binding.

To free a default shortcut, choose **Unassign** from its row menu (**Reset to default** restores it).

> Note: `mod` means `Cmd` on macOS and `Ctrl` on Windows and Linux.

## Keyboard focus

<<<<<<< ours
| Action                      | Default         | Notes                                                                                                                                    |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Start / finish dictation    | `mod+shift+d`   | `Esc` discards. See [Voice input](./voice-input.md).                                                                                     |
| Opposite queue/steer action | `mod+Enter`     | Uses the non-default follow-up behavior while a turn runs.                                                                               |
| Start thread in background  | `mod+Alt+Enter` | Also `mod+Enter` in a new thread; opens a fresh draft immediately.                                                                       |
| Send and go to next thread  | `mod+Enter`     | In an idle thread. Add `Shift` if sending needs `mod+Enter`.                                                                             |
| Send first queued message   | `Ctrl+Enter`    | Empty or unfocused composer on Windows/Linux; `mod+Shift+Enter` also works while typing. Steers if running, or starts a turn if stopped. |
| Pick model                  | `mod+shift+m`   | `mod+shift+up/down` switches providers inside the picker.                                                                                |
| Pick host / environment     | `mod+shift+h`   | Bind **Composer: Cycle Host** to step without a menu.                                                                                    |
| Pick effort                 | `mod+shift+e`   | Use `ctrl+shift+,` to decrease effort or `ctrl+shift+.` to increase it without opening the picker. Use Control on Mac too.               |
| Pick permissions            | `mod+shift+a`   |                                                                                                                                          |
| Pick workspace mode         | `mod+shift+x`   | `mod+shift+l` reuses the previous worktree directly.                                                                                     |
| Pick Git branch             | `mod+shift+g`   |                                                                                                                                          |
| **Composer: Attach note**   | `alt+shift+n`   | Opens the note picker when a terminal doesn't have focus.                                                                                |

The `composer.attachNote` shortcut is offered in threads with a project on an environment that supports issues. Otherwise, the keypress passes through. See [Attach notes to a message](./notes.md#attach-notes-to-a-message).
||||||| base
| Action                      | Default         | Notes                                                                                                                                    |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Start / finish dictation    | `mod+shift+d`   | `Esc` discards. See [Voice input](./voice-input.md).                                                                                     |
| Opposite queue/steer action | `mod+Enter`     | Uses the non-default follow-up behavior while a turn runs.                                                                               |
| Start thread in background  | `mod+Alt+Enter` | Also `mod+Enter` in a new thread; opens a fresh draft immediately.                                                                       |
| Send and go to next thread  | `mod+Enter`     | In an idle thread. Add `Shift` if sending needs `mod+Enter`.                                                                             |
| Send first queued message   | `Ctrl+Enter`    | Empty or unfocused composer on Windows/Linux; `mod+Shift+Enter` also works while typing. Steers if running, or starts a turn if stopped. |
| Pick model                  | `mod+shift+m`   | `mod+shift+up/down` switches providers inside the picker.                                                                                |
| Pick host / environment     | `mod+shift+h`   | Bind **Composer: Cycle Host** to step without a menu.                                                                                    |
| Pick effort                 | `mod+shift+e`   | Use `ctrl+shift+,` to decrease effort or `ctrl+shift+.` to increase it without opening the picker. Use Control on Mac too.               |
| Pick permissions            | `mod+shift+a`   |                                                                                                                                          |
| Pick workspace mode         | `mod+shift+x`   | `mod+shift+l` reuses the previous worktree directly.                                                                                     |
| Pick Git branch             | `mod+shift+g`   |                                                                                                                                          |
=======
On web and desktop, `F6` and `Shift+F6` cycle workspace or Settings areas. Add `mod` if your browser takes F6. Use arrows to browse, `Enter` to open, `Tab` for actions, `F2` to rename and `Shift+F10` for the menu.
>>>>>>> theirs

`mod+f` searches the focused thread, diff, PDF or desktop browser page. Only loaded diff files are searched. `mod+shift+c` copies the open PR URL or thread link. `mod+shift+k` copies the PR number.

In the command palette on web and desktop, `mod+c` copies the highlighted thread link and closes the palette. If you select any search text, `mod+c` copies just that text and leaves the palette open.

Set **Settings → Chat → Send shortcut** for Enter. Shift+Enter inserts a newline. See [queueing and steering](./composer.md#send-while-the-agent-is-working).

## Hardware keyboards on iPad and Android

Mobile lets you change Return behavior. The web and desktop shortcut editor and F6 navigation are unavailable here.

- **iPad**: `Cmd+1`–`Cmd+9` open the first nine visible threads. Hold `Cmd` to see each thread's number; the numbers stay put until you let go, even if new activity reorders the list. `Cmd+K` opens the command palette (prefix with `>` for actions only); `Cmd+Shift+H` cycles host on a new thread. `Cmd+Option+O` opens **Arrange threads**. `Return` sends (`Shift+Return` for newline; `Cmd+Return` for opposite follow-up). Change Return behavior in **Settings → Keyboard**.
- **Android**: `Ctrl+1`–`Ctrl+9` open threads the same way, and holding `Ctrl` shows their numbers. `Ctrl+Alt+O` opens **Arrange threads**. Same composer Return behavior using `Ctrl` instead of `Cmd`. The on-screen keyboard's Return always inserts a newline.

## Edit the configuration file

Keybindings are stored on the environment's machine at `~/.t3/userdata/keybindings.json` as a JSON array:

```json
[
  { "key": "mod+g", "command": "terminal.toggle" },
  { "key": "mod+shift+g", "command": "terminal.new", "when": "terminalFocus" }
]
```

New default bindings are added on startup without overwriting customized commands. Invalid rules are ignored and listed at the top of **Settings → Keybindings**, where you can see what is wrong and remove them. An unparseable file falls back to defaults.

### Rule shape and key syntax

Each rule requires `key` and `command`, plus an optional `when` condition. Project scripts use `script.{id}.run` (e.g. `script.test.run`).

Join modifiers and keys with `+` (`mod`, `cmd`/`meta`, `ctrl`/`control`, `alt`/`option`, `shift`).

### When conditions

Available context keys: `terminalFocus`, `terminalOpen`, `previewFocus`, `previewOpen`, `rightPanelOpen`, `modelPickerOpen`, `usagePageOpen`, `composerFocus`, `draftThreadRoute`, `turnRunning`, `composerEmpty`, `editableFocus`, `isMac`, `isWeb`, `isDesktop`. Unknown keys evaluate to `false`.

Combine with `!`, `&&`, `||`, and parentheses:

```json
{ "key": "mod+j", "command": "terminal.toggle", "when": "terminalOpen && !terminalFocus" }
```

> Tip: `mod+1`–`mod+9` default to `isDesktop` so they don't hijack browser tabs. Remove that condition in Settings if you want thread jumps on web.

## Precedence

The last matching rule in `keybindings.json` wins, even across different commands. Place more specific rules after general ones.

<<<<<<< ours
## Commands with special behavior

- **Notes: Capture** (`notes.capture`, default `alt+n`) opens a [quick note](./notes.md#capture-a-note), including from the composer, when a terminal doesn't have focus. Existing installs with the older default keep `mod+alt+k` alongside it, so an older configuration may still show `Cmd/Ctrl+Alt+K`.
- `thread.stop` (`Escape`): Interrupts the running turn when no dialog, menu, Find bar, or text input (except an empty composer) has focus.
- `thread.popout` (desktop only) opens the thread in its own window or returns it to the main window. Enable **Settings → Labs → Thread pop-out windows** and assign a shortcut to use it.
- `thread.regenerateTitle`: Regenerates the focused thread's title (unbound by default).
- `thread.previousTurn` / `thread.nextTurn` (unbound by default): Jumps to the previous or next prompt in the open thread, like the minimap arrows.
- `thread.toggleRead` (unbound by default): Marks the focused thread's latest result read or unread.
- `chat.citeSelection`: Cites the text selected in an assistant message, like clicking **Cite** (unbound by default).
- `thread.undo` (`mod+z`): Undoes recent sidebar actions (unpin, settle, snooze, archive, discard draft) within 5 seconds, including consecutive actions of the same kind.
- `navigation.back` (`mod+[`) / `navigation.forward` (`mod+]`): Moves through visited pages.
- On desktop, `Ctrl+Tab` (`thread.next`) and `Ctrl+Shift+Tab` (`thread.previous`) cycle through the sidebar in the same order as `mod+1` through `mod+9`. Browsers reserve these shortcuts for tabs.
- To switch by visit history, assign shortcuts to `thread.recent.next` and `thread.recent.previous` in **Settings → Keybindings**. With a Ctrl shortcut, hold Ctrl to see the list, press Tab to move, then release Ctrl to open the selected thread. Press Escape to cancel.
- `chat.new` / `chat.newLocal` / `chat.newWithoutProject` (`mod+alt+n`): Start new threads using your [new-thread defaults](./thread-sidebar.md#start-a-thread) or [without a project](./thread-sidebar.md#start-without-a-project).

## One key for dictation

Start / finish dictation can use one key that doesn’t type text. In **Settings → Keybindings**, edit **Composer: Start or Finish Dictation**, press and release the key, then save.

| Key alone                                     | Mac | Windows and Linux                | In `keybindings.json`                |
| --------------------------------------------- | --- | -------------------------------- | ------------------------------------ |
| F1 to F24                                     | Yes | Yes                              | `f1` to `f24`                        |
| Left or right Ctrl, Shift                     | Yes | Yes                              | `left-ctrl`, `right-shift`           |
| Left or right Option (Alt), Cmd (Windows key) | Yes | No, they open the system’s menus | `left-alt`, `right-alt`, `right-cmd` |

- Letters, numbers, symbols, Space, Enter, Tab, Backspace, Delete, and arrow keys need a modifier. Settings says so when you press one alone.
- On a Mac, F1 to F12 may need Fn, unless **Use F1, F2, etc. keys as standard function keys** is on in the system’s keyboard settings. Fn and Caps Lock can’t be used alone.
- Your browser may keep some function keys for itself. The desktop app receives more of them.

Tap to start and tap again to finish, or hold to talk, as set in **Settings → Voice → Advanced → Dictation shortcut**. RuCode must be the active window.

A modifier waits until it can’t be part of a combination:

- It starts recording when you release it, or once you hold it for 0.3 seconds (one second in comment editors). Wait a moment before you speak.
- Quick combinations such as right Option+E, Cmd+Tab, and Cmd+click work as usual. If you hold the modifier past 0.3 seconds first, recording starts, and another key or a click within the first second discards it.
- After a failed transcription, RuCode keeps the recording. Press and release the modifier to send it again; holding it doesn’t record.
- A right-side modifier or a function key is easier to press by itself than left Cmd or Shift.

||||||| base
## Commands with special behavior

- `thread.stop` (`Escape`): Interrupts the running turn when no dialog, menu, Find bar, or text input (except an empty composer) has focus.
- `thread.popout` (desktop only) opens the thread in its own window or returns it to the main window. Enable **Settings → Labs → Thread pop-out windows** and assign a shortcut to use it.
- `thread.regenerateTitle`: Regenerates the focused thread's title (unbound by default).
- `thread.previousTurn` / `thread.nextTurn` (unbound by default): Jumps to the previous or next prompt in the open thread, like the minimap arrows.
- `thread.toggleRead` (unbound by default): Marks the focused thread's latest result read or unread.
- `chat.citeSelection`: Cites the text selected in an assistant message, like clicking **Cite** (unbound by default).
- `thread.undo` (`mod+z`): Undoes recent sidebar actions (unpin, settle, snooze, archive, discard draft) within 5 seconds, including consecutive actions of the same kind.
- `navigation.back` (`mod+[`) / `navigation.forward` (`mod+]`): Moves through visited pages.
- On desktop, `Ctrl+Tab` (`thread.next`) and `Ctrl+Shift+Tab` (`thread.previous`) cycle through the sidebar in the same order as `mod+1` through `mod+9`. Browsers reserve these shortcuts for tabs.
- To switch by visit history, assign shortcuts to `thread.recent.next` and `thread.recent.previous` in **Settings → Keybindings**. With a Ctrl shortcut, hold Ctrl to see the list, press Tab to move, then release Ctrl to open the selected thread. Press Escape to cancel.
- `chat.new` / `chat.newLocal` / `chat.newWithoutProject` (`mod+alt+n`): Start new threads using your [new-thread defaults](./thread-sidebar.md#start-a-thread) or [without a project](./thread-sidebar.md#start-without-a-project).

=======
>>>>>>> theirs
## Reserved and platform shortcuts

- On macOS, `⌥N` (Option+N) uses the same keys as the dead key for typing ñ and ˜ on US layouts. To free it for typing, find **Notes: Capture** in **Settings → Keybindings** and choose **Unassign** for that shortcut.
- `mod+w` (desktop) closes the focused terminal, the selected range of right-panel tabs, or the active tab if there is no range. On web, browsers intercept `mod+w`. Rebind `rightPanel.close` and `terminal.close` to a shortcut such as `alt+w`.
- `mod+shift+t`: Reopens the last closed panel tab (files, diffs, PRs, browsers, devices) in order. Browser tabs reopen as fresh sessions. Rebind on web if your browser intercepts it.
- Keep `!terminalFocus` when remapping shortcuts that shouldn't intercept terminal input. `sidebar.toggle` ignores `Ctrl+B` inside terminals so `tmux` keeps its prefix (`Cmd+B` still works on macOS).

## Desktop quit shortcut

`Cmd+Q` (macOS) or `Ctrl+Q` (Windows/Linux) defaults to **Hold** mode: hold for 1.2 seconds or press twice within 500 ms. Change this in **Settings → General → Confirmations → Quit shortcut** to **Direct** or **Double press**. Quitting from the application menu always exits immediately.
