# Sauron

A desktop app that watches the part of your screen you choose, and lets any
model answer questions about what is on it. Ask in the app, or open a link and
ask from another device.

Windows first. The code is Electron, so Mac and Linux builds are a matter of
packaging, not rewriting.

## How it works

1. **Choose an area.** Press `Ctrl+Alt+S` (or the button). The screen dims;
   drag across what Sauron may watch, pull the handles to resize, press Enter.
   "Whole screen" is one click. An orange outline stays around the watched area
   for as long as it is watched.
2. **Pick a model** under Settings. Anthropic uses the official SDK. Everything
   else goes through the OpenAI-compatible door: OpenAI, Gemini, DeepSeek,
   OpenRouter, Ollama, LM Studio, or any address you type. "Find models" asks
   the service what it offers. The model has to accept pictures: on DeepSeek
   that is `deepseek-flash`, not `deepseek-v4-pro`. With a ChatGPT plan there
   is no key at all: see "Sign in with ChatGPT" below.
3. **Ask.** Every question is sent with a fresh picture of the area, taken at
   that moment. Click "Sauron looked at 1280 × 720" on any question to see the
   exact picture the model was given.
4. **Remote** (optional). "Same network" gives a direct link for devices on
   your Wi-Fi or VPN. "Anywhere" opens a Cloudflare quick tunnel and gives an
   https link. Either comes with a QR code. People with a link see the live
   area and the conversation and can ask; they cannot change the area, the
   model or the settings. Turning a link off kills it.

`Ctrl+Alt+Space` brings Sauron forward with the cursor in the question box.

## What it does with what it sees

- Nothing is watched until you choose an area. Pause and Stop are always one
  click away, in the window and in the tray menu.
- Pictures go to the model you picked, and to people holding a Remote link
  while one is on. Nowhere else. There is no telemetry.
- Pictures and conversations live in memory and are gone when Sauron closes.
  Nothing is recorded to disk.
- When nobody is looking at the live view, nothing is captured; a picture is
  taken only when a question is asked.
- API keys are stored in `settings.json` under the app's data folder, encrypted
  with the operating system's keychain (DPAPI on Windows).
- If the watched screen is unplugged, watching stops instead of moving to
  another screen.

## Run from source

    npm install
    npm start

## Tests

    npm test        # the hub over real HTTP, with a pretend screen and model
    npm run e2e     # the real app on a virtual display (Linux, needs xvfb)

`SAURON_E2E_TUNNEL=1 npm run e2e` also opens a real Cloudflare tunnel for a few
seconds and loads the guest page through it.

On any machine, `Sauron --selftest=report.json` checks that the screen can be
read, that the outline appears without covering the area, and that the picker
is see-through. It writes numbers, not pictures. The screen dims for a second.
`Sauron --smoke=report.json` starts everything a normal launch starts, out of
sight and with throwaway settings, and reports whether the interface came up;
run it against a packaged build to prove the package is whole.

## Build the Windows installer

On Windows, with Node installed:

    npm ci
    npm run dist

The installer lands in `dist/Sauron-Setup-<version>.exe`. It is not code-signed,
so Windows SmartScreen will ask before running it ("More info", "Run anyway").

## Sign in with ChatGPT

Under Settings, the service "ChatGPT plan" has a **Continue with ChatGPT**
button instead of a key field. It opens your browser on OpenAI's sign-in page;
once you approve, Sauron lists the models your plan offers and questions are
answered with the usage included in that plan. "Using ChatGPT plan" under the
question box links to ChatGPT's usage settings, where you can cap what Sauron
may use or disconnect it.

This is OpenAI's flow for open-source, locally hosted apps
([docs](https://developers.openai.com/siwc/token-sharing-open-source)):

- The first sign-in registers this installation with your account. There is no
  client secret and no key from Sauron's author in the middle: your PC talks
  to OpenAI directly.
- The browser returns to a listener on `127.0.0.1` that exists only while a
  sign-in is under way. PKCE, a one-time state and a nonce guard the exchange,
  and the proof of who signed in is checked against OpenAI's published keys
  before anything is kept.
- Tokens are stored sealed by Windows for your user account, renewed when they
  are about to lapse, and revoked at OpenAI when you sign out.
- People watching through a Remote link who ask a question spend your plan,
  like any other model you set up. They cannot see or change the sign-in.

It needs a ChatGPT plan that OpenAI lets other apps use (Go, Plus, Pro or
Business at the time of writing). Claude subscriptions cannot be used this way:
Anthropic does not allow other apps to offer a claude.ai login, so Claude needs
an API key or a Console sign-in.

## Starting over

"Start a new conversation" above the thread clears it at any time. The box
"Start with a new conversation" on the shut Eye does it each time watching
begins, so a new session does not carry the last one's questions to the model.
Sauron opens no session on the model's side: every request carries the
conversation so far, so after clearing it here the next question starts from
nothing, whichever service answers. (What a service logs of past requests is
up to that service.)

For scripts, the owner's `POST /api/region/pick` and `/api/region/whole` take
`{"fresh": true}` or `{"fresh": false}` to decide it for that one start.

## Layout

    src/core/hub.js        frames, conversation, settings, the two HTTP doors
    src/core/providers.js  Anthropic SDK, the OpenAI-compatible adapter, the ChatGPT plan
    src/core/chatgpt.js    Sign in with ChatGPT: the sign-in, the tokens, signing out
    src/core/tunnel.js     the "anywhere" link
    src/core/store.js      settings on disk
    src/main/main.js       window, tray, shortcuts, screen capture, area picker
    src/main/overlay.*     the snipping-style picker
    src/ui/                the interface, served to the window and to links
    build/make-eye.py      every picture of the Eye, from build/eye/source.*

The owner's window and a remote link load the same interface from two separate
local servers. Which server a request arrived at decides what it may do, so a
guest link cannot reach an owner action.

## The Eye

The Eye is one still and one five-second looping clip of fire on black, made
with an image model and kept in `build/eye/`. `npm run icons` (Pillow and
ffmpeg) cuts everything else from those two files: the clip the interface
plays, the app icon, and the tray icons.

In the interface the clip is laid over the page with a screen blend, so the
black falls away. It plays only while Sauron is watching: shut or paused, the
lids close and the clip stops; while an answer is coming, it burns faster. In
the tray the Eye burns while Sauron watches and shows a shut lid otherwise (on
Linux the tray picture holds still).

## Not there yet

- Saving a video recording of the area.
- Having the model speak up on its own when the screen changes.
- Mac and Linux installers.
