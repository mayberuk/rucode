# Prompt links

A prompt link opens RuCode with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** in a project with a recognized source control host).
- **From a sent message**: Click **Copy prompt link**.
- **By hand**, use the address where you opened RuCode and URL-encode the prompt with `encodeURIComponent`.

```text
https://devbox.example.ts.net/new?prompt=Rate%20my%20swearing
https://devbox.example.ts.net/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
https://devbox.example.ts.net/new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | Repository: `owner/name` on GitHub, or a repository URL.          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | Pull request: `owner/name/123` on GitHub, or a pull request URL.  |

## How links open

<<<<<<< ours
From the web app, **Copy thread** and **Copy prompt link** use the address you opened RuCode at. The desktop and mobile apps copy `https://app.t3.codes/...` links.

To copy links that open on your own address instead, set **Settings → Sharing & access → Link address**, for example to your machine's Tailscale address. It belongs to the machine, so set it once and the web app, on a computer or a phone, and the desktop app all use it for that machine's threads. The address must be one your other devices can open. The iOS and Android apps keep copying `app.t3.codes` links.

`app.t3.codes` links keep working and offer to open the desktop or mobile app, the current browser, or the download page (**Remember my choice** skips this next time). If links always open the app, clear **Remember my choice** on that page to be asked again.
||||||| base
Opening a link on `app.t3.codes` asks whether to use the desktop/mobile app, the current browser, or the download page (**Remember my choice** skips this next time). If links always open the app, clear **Remember my choice** on that page to be asked again.
=======
Opening a link on `app.t3.codes` asks whether to use the desktop/mobile app, the current browser, or the download page (**Remember my choice** skips this next time). If links always open the app, clear **Remember my choice** on that page to be asked again. Reloading the page or going back to it doesn't open the app a second time; use the button on the page.
>>>>>>> theirs

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

`repo` and `pr` URLs work on any source control host RuCode supports, such as GitLab or Bitbucket Cloud. Links to other hosts are refused, and a repository off GitHub is always shown with its host.

RuCode strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

**Copy thread** copies a link with the path `/threads/<environment>/<thread>`. Paste it into a composer in the app you copied it from, or in a web or desktop app connected to a machine whose **Link address** it uses, to see it as a thread chip. Only someone connected to the machine running that thread can view it.
