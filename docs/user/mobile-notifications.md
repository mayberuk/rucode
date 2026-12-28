# Mobile notifications

## Chief on iPhone

Set up [Chief](./chief.md), then choose **Settings → Notifications → Chief on iPhone → Set up**. If you don't see **Chief on iPhone**, set **Chief notifications** to **For questions** or **For questions and ready work**.

1. Open RuCode in Safari over HTTPS.
2. Tap **Share**, then **Add to Home Screen**.
3. Open RuCode from the Home Screen. Go back to **Chief on iPhone** in RuCode's notification settings and tap **Allow notifications**.

No paid Apple account is needed. **Test this device** asks the phone to show a local notification. End-to-end delivery from Chief needs a separate check on the phone. Use **Turn off** in the same settings to unsubscribe this device.

## Chief on desktop

Choose what Chief can alert you about in **Settings → Notifications → Chief notifications**. On macOS, the desktop app is designed to hide its window on close while Chief notifications are active. Quit RuCode to exit the app. Notification delivery and window behavior still need a check in the desktop app.

## Native iOS and Android apps

The native apps have their own alerts, Live Activities and Home Screen widgets for thread activity.

### Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

### Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

### Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping RuCode in Android system Settings pauses push delivery until you reopen the app.
- **Quiet hours**: Alerts are held overnight. See [Needs you](./needs-you.md#quiet-hours).
