# Demo video: two-minute script and shot list

The site has a slot for it under the download button (`#demo` in `public/index.html`). Recording
needs a person with a real computer: a Mac is best (the virtual phone looks the same everywhere).

## Goal

A first-time visitor sees, in two minutes, that they can go from download to reading an app's API
calls without setting anything up. It is the same path as the docs page "Install and first capture".

## Recording setup

- 1920×1080 (or 2560×1440 scaled), 30 fps, Sideglass window maximised, dark mode, a clean desktop.
- macOS: QuickTime → New Screen Recording, or OBS. Record the voice separately if you can.
- Fresh install: delete `~/Library/Application Support/sideglass` first so the first-run screens show.
  Keep a second machine/profile where setup has already finished, to cut the long download (step 3).
- Pick a demo app you are allowed to show: F-Droid's **Wikipedia** app (or your own app). Avoid
  apps with personal data on screen. Sign out of any personal accounts shown in Chrome.
- No real email addresses, tokens or IPs on screen (Network exit badge included).

## Shot list

| # | Time | On screen | Voice-over |
|---|---|---|---|
| 1 | 0:00–0:08 | The website hero, cursor clicks **Download for Mac** | "Sideglass shows you every API call an Android app makes, right next to the phone. Let's go from download to the first request." |
| 2 | 0:08–0:20 | Finder: drag to Applications. Terminal: `xattr -cr /Applications/Sideglass.app`. Open the app | "Drag it to Applications. While builds are unsigned, one Terminal command lets macOS open it." |
| 3 | 0:20–0:38 | **Choose your phone** → Virtual phone → Continue. Setup screen ticks through SDK, certificate, proxy, phone, boot, root, trust (speed this up 8×, show a small "first run only, ~10 min" caption) | "Pick the virtual phone. Sideglass downloads Android, boots a private Play Store phone, roots it and makes it trust its certificate. You don't touch any of it. It's a one-time wait." |
| 4 | 0:38–0:52 | Main window. Click Chrome on the phone, type `wikipedia.org`, Enter. Requests fill the left side; click one, show the JSON body | "That's it. Open Chrome, load a page, and every request shows up on the left: headers, body, timing." |
| 5 | 0:52–1:08 | **+ Add app** → App store → search "Wikipedia" → Install. Launch from the list. Scroll in the app. App menu filters to it | "Install an app from F-Droid, the Play Store or an APK, launch it, and filter to just its traffic." |
| 6 | 1:08–1:22 | **Timeline** tab: tap a search result in the app, open the newest timeline entry, it lists the requests that followed | "The Timeline ties every tap to the requests it caused, so you know exactly which call a button makes." |
| 7 | 1:22–1:36 | **Refused TLS** tab with a pinned host (prepare one beforehand), click **Retry with unpinning**, the calls appear under Requests | "If an app pins its certificate, it shows up here. One click relaunches it with unpinning, and you can read those calls too." |
| 8 | 1:36–1:50 | Request → **Find in code**: Code tab opens on the matching Retrofit interface | "Find in code decompiles the app and jumps to the code that makes the request." |
| 9 | 1:50–2:00 | Back to the website: Docs and the Cloud waitlist | "Sideglass is free and open source. The docs cover every tab, agents over MCP and the network exit. And if you want phones in the cloud for your team, join the Sideglass Cloud waitlist." |

Caption at the end: "Use it on apps you build, or apps you are allowed to test."

## Publishing

1. Export H.264 MP4, under ~40 MB (two-pass, ~2.5 Mbit/s), and a poster frame JPG from shot 4.
2. Put them at `website/public/media/demo.mp4` and `website/public/media/demo.jpg`
   (Cloudflare Pages serves files up to 25 MiB each; above that, use R2 on our own domain).
3. Replace the placeholder in `public/index.html` with
   `<video controls preload="metadata" poster="/media/demo.jpg" src="/media/demo.mp4"></video>`.
4. Add captions (`<track kind="captions" src="/media/demo.vtt" srclang="en">`).

Self-hosted on purpose: a YouTube or Vimeo embed would set cookies and break the no-trackers rule
(and the `_headers` CSP, which only allows media from this site).
