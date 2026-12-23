# AI Office for Homebrew

**One control surface for your AI work.** AI Office runs Claude, ChatGPT (Codex), Gemini and Kimi sessions side by side, across several accounts, from your Mac or your phone. Projects, memory, previews and background jobs live in one place, on your own machine.

<a href="https://github.com/ozgunakin/ai-office#what-you-get"><img src="https://raw.githubusercontent.com/ozgunakin/ai-office/main/docs/images/demo.gif" alt="A short tour of AI Office" width="900"></a>

<p align="center"><a href="https://youtu.be/nakh961Ysn4"><b>▶ Watch the 45-second video</b></a></p>

More screenshots and features: [ozgunakin/ai-office](https://github.com/ozgunakin/ai-office#what-you-get).

```bash
brew install ozgunakin/ai-office/ai-office
ai-office start
```

Then open [http://localhost:4320](http://localhost:4320). On your Mac no key is needed.

This repository only holds the Homebrew formula and is updated automatically on every release. Source code, release notes, questions and bug reports: [ozgunakin/ai-office](https://github.com/ozgunakin/ai-office) (open source, Apache 2.0).

> **Setting up with an AI assistant?** Give Claude Code, Codex or a similar tool this link and say:
> *"Install AI Office on this Mac by following the setup guide in this README."*
> The [setup guide](#setup-guide-for-people-and-ai-assistants) below is written so an assistant can follow it step by step.

## What AI Office does

- **All your AI sessions in one app.** Claude (subscription through Claude Code, or an API key), ChatGPT (subscription through Codex), Gemini and Kimi. Several accounts per provider, with usage limits on one screen.
- **Home:** the sessions that need you (approve or deny right on the card), the ones running now, new replies and your projects.
- **Workspace:** your projects, every session with search and filters (what needs you on top) and the archive, with a page for each project: its sessions, plan, skills, files and artifacts.
- **From your phone:** approve Claude Code actions, read replies and start sessions from your phone over [Tailscale](https://tailscale.com). Nothing is opened to the internet.
- **Sessions from anywhere:** Claude Code and Codex sessions you started in Terminal, VS Code or the desktop apps show up too, sorted into projects. Continue any session in Terminal and back.
- **Memory:** see what your assistants keep in their own files (`CLAUDE.md`, `AGENTS.md`, Claude Code's memory) per project. *Shared memory* lets Claude Code and Codex search your earlier work from any folder. *Memory Graph* maps your work into areas, systems, decisions and open items.
- **Plan:** your to-dos, the Later list your agents keep, and scheduled sessions on a 7-day calendar.
- **Skills:** every skill you have, which tools use it, and one switch to use a skill in Claude, ChatGPT, Gemini or Kimi.
- **Previews and artifacts:** pages and mockups a session wrote open next to the chat; local dev servers open on your phone. Artifacts collects what you published from Claude.
- **Background:** see and stop what runs on your Mac (tasks Claude Code left running, other Claude Code / Codex windows, scheduled jobs).
- **Add-ons:** pages you or your team write (a dashboard, a cost report) loaded from your own git repository or folder.

Everything stays on your Mac: sessions, settings and the sign-in key in `~/.ai-office`, API keys in the macOS Keychain. Your conversations go only to the model providers you sign in to.

## Setup guide (for people and AI assistants)

Each step has a command, a check, and what to do if the check fails. Do the steps in order. Steps 4–6 are optional.

### 1. Check the Mac and Homebrew

```bash
uname          # must print: Darwin
brew --version # Homebrew is installed
```

- Not `Darwin`: AI Office runs on macOS only (Apple Silicon or Intel). Stop here. Windows support is planned.
- `brew` missing: install Homebrew from [brew.sh](https://brew.sh), then open a new terminal. Ask the user first.

### 2. Install and start

```bash
brew install ozgunakin/ai-office/ai-office
ai-office start
```

Check: the last command prints `AI Office is running at http://localhost:4320`. It installs a login service: AI Office starts with the Mac from then on and restarts itself if it stops. Homebrew also installs the Node.js it needs (`node@22`); nothing else is required.

- **Port 4320 is taken:** `PORT=4330 ai-office start`. The next port (4321, or `PORT` + 1) is used for preview pages.
- **It did not answer:** `ai-office status` shows the last lines of the log; `ai-office doctor` lists what is missing.

Open [http://localhost:4320](http://localhost:4320) (or `ai-office open`). On first open a short welcome guide walks through accounts, your home folder (where your projects live), past sessions and memory. Nothing is changed without your confirmation.

### 3. Claude (subscription or API key)

AI Office adds accounts it finds already signed in on this Mac. For a Claude subscription (Pro / Max / Team) it uses Claude Code:

```bash
claude --version     # Claude Code is installed
claude auth status   # shows "loggedIn": true
```

- Not installed: install Claude Code from [claude.com/claude-code](https://claude.com/claude-code).
- Not signed in: run `claude` once and sign in in the browser.
- Then `ai-office restart` so it picks up the account.

**API key instead:** in the app, **Settings → Accounts → Add account → Claude → API key**. The key goes to the macOS Keychain, never to a file.

### 4. ChatGPT, Gemini, Kimi (optional)

- **ChatGPT subscription:** if Codex is already signed in on this Mac (`~/.codex`), the account is added on start. Otherwise **Settings → Accounts → Add account → ChatGPT** opens the browser sign-in.
- **Gemini / Kimi:** **Settings → Accounts → Set up** next to the model shows what you need (an API key from Google AI Studio or the Kimi Platform, or a Kimi Code plan). Nothing to install.
- More accounts (a second Claude or ChatGPT subscription) can be added any time under **Add account**.

### 5. Phone, tablet or another computer (optional)

1. Install [Tailscale](https://tailscale.com/download) on the Mac and on the phone, and sign in **with the same account** on both. Turn the VPN switch on on the phone.
2. In AI Office: **Settings → Devices → Connect a device**. Scan the QR code with the phone's camera, or type the 8-character code on a tablet or computer.
3. iPhone: Share → **Add to Home Screen** to use it like an app.

AI Office listens only on `localhost` and the Mac's Tailscale address, so your phone can reach it but the internet and your Wi-Fi cannot. If Tailscale starts after AI Office, it is picked up within 30 seconds.

### 6. Done

`ai-office doctor` should end with `All good.` In the app, **Settings → Accounts** shows each account with a green status. Start a session from the box at the top of **Home**.

### For AI assistants doing this setup

- Run each check before moving on. Report what failed instead of guessing.
- Ask the user before installing software (Homebrew, Claude Code, Tailscale) and before `ai-office start`.
- Sign-ins (Claude Code, ChatGPT, Tailscale) happen in the browser; let the user do them.
- Never print the sign-in key into files, commits, issues or shared chats. If the user needs it, tell them to run `ai-office token` themselves.
- Never expose port 4320 to the internet: no Tailscale Funnel, public tunnels or port forwarding. Anyone with the sign-in key could run commands on the Mac.
- Do not edit files in `~/.ai-office` or in the Homebrew folder; use the `ai-office` commands and the app's Settings.

## Commands

```
ai-office start      install the login service and start (also after a port change)
ai-office stop       stop until the next login
ai-office restart    restart (running sessions can be continued afterwards)
ai-office status     running? if not, shows why
ai-office open       open the app in the browser
ai-office logs [N]   the last lines of the log
ai-office doctor     check what AI Office needs and what to fix
ai-office token      print the sign-in key (recovery, scripts)
ai-office update     back up the database, brew upgrade, restart
ai-office telemetry  on | off | status | show
ai-office uninstall  remove the service and shared memory (data is kept)
ai-office version
```

## Update

```bash
ai-office update
```

It backs up the database, runs `brew update` and `brew upgrade ai-office`, and restarts AI Office. Restarting ends sessions running at that moment; they can be continued afterwards.

## Uninstall

```bash
ai-office uninstall
brew uninstall ai-office
```

Run `ai-office uninstall` first: it also removes shared memory from Claude Code and Codex. Your data stays in `~/.ai-office`; delete that folder to remove it too.

## Usage statistics

AI Office can send anonymous usage counts, **off unless you turn them on** (the welcome guide asks): which pages and features are used, app and macOS version, kinds of accounts connected, model names and error codes. Messages, replies, files, folder and project names, email addresses and keys are never sent.

**Turn it on or off:** **Settings → Privacy & security → Usage statistics**, or `ai-office telemetry on` / `off`. To make sure it can never be turned on, start it with `AI_OFFICE_TELEMETRY=0 ai-office start` (or set `DO_NOT_TRACK=1`). `ai-office telemetry show` shows exactly what was sent. Why we ask and the full list: [Usage statistics](https://github.com/ozgunakin/ai-office#usage-statistics).

