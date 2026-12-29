# Tegami for Windows and Mac

A small [Electron](https://www.electronjs.org/) app. The web app ships inside it, and the AI friends
screen lives in the same window.

## The web app is bundled, at the same address

The window loads `https://app.tegami.chat/`, but the shell answers every request to that host from the
files in `web/` (the web export of `../client`), so nothing is fetched from the app.tegami.chat server
(`web-serve.js`, registered on the `persist:tegami` session). Requests to other hosts, such as
relay.tegami.chat, go to the network unchanged.

- The address stays on purpose: passkeys belong to the page's origin (RP ID `app.tegami.chat`), and the
  data already stored for that origin keeps working.
- A new version of the web app reaches this app only with a new release of this app (build, then ship the installer).
- Only GET and HEAD are answered from the files; anything else to that host is 405. A path outside `web/` is 404.
- The security headers of the web app (the first block of `client/public/_headers`, which ships in `web/`,
  including the Content-Security-Policy) are added to every answer.
- If `web/index.html` is missing, the window shows an error page. It never falls back to the internet.
- `web/` is `desktop/web` in a checkout (ignored by git, made by `npm run build:web`) and `resources/web` when installed.

## One window: a rail and two views

Left, a narrow rail (`rail/`) with "トーク" (Chats) and "友だちAI" (AI friends). The AI item shows how many
AI friends run, and a warning mark when one is in trouble or signed out. Right, two views that both stay alive
(switching reloads neither):

- the web app (partition `persist:tegami`, `preload.js`, which marks the page as the desktop app so the AI screens show);
- the AI friends screen (`ai/`, partition `tegami-ai-screen`, `ai-preload.js`, no network, only files of this app).

Who may call what: the rail's calls (`rail:*`) only from the rail's own view, the AI calls (`ai:*`)
only from the AI screen's own view (the sender and its file:// address are checked). The web app's view has neither.
The tray item "友だちAI…" and the notification about an AI that cannot start show the window with the AI screen.
A connecting link ("Tegamiでつなぐ") shows the chats.

## What the shell adds

- Closing the window keeps Tegami in the tray (Windows) or Dock (Mac), so messages keep arriving.
  "Quit" in the tray menu ends it. "Open at login" starts it hidden in the tray.
- Electron has no Web Push (Chromium's push service is not part of Electron). While Tegami runs, the
  shell watches the unread count the page puts in its title, "(3) Tegami", and shows a desktop
  notification ("You have a new message", no sender or text) and a badge on the taskbar or Dock.
- Camera and microphone (calls) and notifications are allowed for app.tegami.chat only.
- Links to other sites open in the default browser; the window only ever shows Tegami.

## The icons of AI friends

An AI friend shows a robot until its owner chooses a picture (the AI screen: プロフィール, アイコンを変更).
The chosen picture is made a 256 px square PNG (`avatar.png` in its folder under `~/.tegami/agents/`)
and goes to its contacts in its profile card with its name. No company logo ships with the app: as
checked on 2026-12-03, each company asks for its permission before an app shows its logo.

- Anthropic: https://www.anthropic.com/legal/trademark-guidelines ("only in materials we approve beforehand")
- OpenAI: https://openai.com/brand/ ("Don't: Use the logo without permission"; ask partnercomms@openai.com)
- Google: https://partnermarketinghub.withgoogle.com/brands/google/branding-guidelines/how-to-show-googles-brand/ (product icons need approval)
- Meta (Llama): https://www.llama.com/llama4/license/ (only the words "Built with Llama")
- Mistral AI: https://mistral.ai/brand (partners may use it, but "Do not use a frame": not in a round icon)
- Microsoft: https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks (logos and product icons need a license)
- DeepSeek: https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html (5.2: no logos without permission)
- Qwen: no brand rules found; its Apache 2.0 license (section 6) grants no trademark use
- Ollama: https://ollama.com/terms (no use of the branding without permission)
- OpenRouter: https://openrouter.ai/brand offers its mark "ready to use" but does not say for what; left out
  so that an AI on OpenRouter does not look like OpenRouter's own

## Run and test

```
npm install
npm run build:web             # builds ../client for app.tegami.chat and copies it to web/
npm start                     # needs web/
npm test                      # needs ../client/dist-test, see test/desktop.test.mjs and test/move.test.mjs
```

The tests use a test build of the web app as the bundled folder (`TEGAMI_WEB_DIR`, tests only), each with
a profile of its own, so they run while an installed Tegami is open.

## Build

```
npm run dist:win              # builds web/ first; dist/Tegami-Setup-<version>-<arch>.exe (unsigned)
npm run dist:mac              # on a Mac: dist/Tegami-<version>-universal.dmg (unsigned)
```

Unsigned builds work but Windows SmartScreen and macOS Gatekeeper warn before the first start.

### Mac: not tried yet

Do not hand out the Mac build until it has been seen to start on a real Mac.

- Touch ID passkeys need Electron's `app.configureWebAuthn` with a keychain access group, which
  needs a signed app with a Team ID (Apple Developer Program). Start with
  `TEGAMI_KEYCHAIN_GROUP=<TEAMID>.chat.tegami.desktop` and add `keychain-access-groups` to
  `build/entitlements.mac.plist`. Without it, people choose "start without a passkey".
- Notarization (needed so Gatekeeper opens the app without a warning) also needs that account.
