# Desk panel

Answer the questions and approvals your agents are waiting on from a wall tablet or a Home Assistant dashboard, with large tap targets. The panel lists every waiting request on one RuCode server, oldest first, and can do nothing else: it cannot start an agent, send a message or read a file.

## What the panel shows

- One card per waiting request, with the project name and thread title.
- A question with fixed options: tap an option to answer. A multi-select question, or a request with several questions, takes taps and then **Send**.
- An approval shows its prompt and reason with **Allow** and **Deny**.
- A question with no fixed options, and anything RuCode cannot resume, shows **Answer in RuCode**. Other questions also carry a quiet "Other answer? Use RuCode" line, because the panel never takes typed text.
- If you or the agent answers first, the card clears and says it was answered in RuCode.

## Set it up

1. **Issue a credential** on the machine that runs RuCode, as the account that owns the server:

   ```sh
   t3 auth session issue --scope requests:answer --label "Desk panel" --ttl 365d --token-only
   ```

   The token prints once. It can list and answer pending requests and nothing more, and each RuCode server only accepts tokens it issued.

2. **Turn on the panel listener** by adding these to `service.env` ([Configure the service environment](./background-service.md#configure-the-service-environment)), then run `t3 service restart`:

   ```dotenv
   T3CODE_PANEL_HOST=192.168.8.10
   T3CODE_PANEL_PORT=3780
   T3CODE_PANEL_FRAME_ANCESTORS=http://192.168.8.8:8123
   ```

   | Setting                        | Meaning                                                                                                                                    |
   | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
   | `T3CODE_PANEL_PORT`            | The panel's own port. Unset means no panel listener, which is the default. It must differ from RuCode's port.                              |
   | `T3CODE_PANEL_HOST`            | The address it listens on. Defaults to `127.0.0.1`; set it to this machine's home-network address to reach it from other devices.          |
   | `T3CODE_PANEL_FRAME_ANCESTORS` | Comma-separated `http` or `https` origins allowed to embed the page. Without one, the page refuses to be framed and an iframe stays blank. |

   The same settings exist as `t3 serve --panel-port`, `--panel-host` and `--panel-frame-ancestors`.

   The panel port serves only the panel page, its files and the two endpoints it needs; everything else answers `404`. RuCode itself stays on its own port and is not exposed. The panel port refuses connections from outside your private network, and if it cannot bind yet (for example before the network is up at boot) it retries every 30 seconds while RuCode keeps running.

3. **Open it** at `http://192.168.8.10:3780/panel?look=morning&scale=1.5#token=<token>`. The token goes after the `#`, so it is never sent in a request line or logged by a proxy.

Run each RuCode server on its own panel port (for example `3780` and `3781`) and issue each its own token.

## Embed it in Home Assistant

Add an iframe card whose URL is the full panel URL, token included. Keep it in `secrets.yaml`, never in a repository:

```yaml
type: iframe
url: !secret rucode_panel_url_personal_morning
hide_background: true
```

Leave Home Assistant's default iframe sandbox as it is; the panel needs no extra permissions.

| Parameter | Values                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `look`    | `morning` (light) or `dusk` (dark). Left out, it follows the browser's light or dark setting. Anything else is `morning`. |
| `scale`   | A number from 1 to 2 that enlarges everything. Defaults to `1.5`, which makes option buttons about 66 px tall.            |

To switch looks on a schedule, change the iframe URL between a `look=morning` and a `look=dusk` secret that share one token. The frame reloads for about a second. The page needs roughly 900 px of width at the default scale and scrolls when cards overflow.

If the panel listener is off or the server is restarting when the frame first loads, the browser shows its own error page and does not retry. Reload the frame once the server is back.

## What each state means

| You see                    | What it means                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| Nothing waiting            | No agent is waiting on a question or approval.                                               |
| Panel not set up           | The URL has no `#token=` part.                                                               |
| Panel access revoked       | The token was revoked or has expired. Issue a new one and update the URL.                    |
| Can't reach RuCode         | The server did not answer. The panel retries every 5 seconds and recovers on its own.        |
| Answer in RuCode           | This request needs typed text or cannot be resumed from the panel. Open RuCode to answer it. |
| Answered in RuCode         | Someone else, or the agent, answered first. Nothing was changed by your tap.                 |
| Not sent. Tap to try again | The answer did not reach the server. Tap again.                                              |

The panel refreshes every 5 seconds while it is visible, and right after each answer.

## Revoke the credential

Run `t3 auth session list` to find the session labeled "Desk panel", then `t3 auth session revoke <session-id>`. You can also revoke it in **Settings → Sharing & access**. The next refresh shows "Panel access revoked". After the 365-day lifetime ends, issue a new token the same way.
