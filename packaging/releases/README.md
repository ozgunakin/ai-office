<h1 align="center">AI Office</h1>

<p align="center"><a href="https://github.com/ozgunakin/ai-office-releases/releases/latest"><img src="https://img.shields.io/github/v/release/ozgunakin/ai-office-releases?label=latest&color=1d4ed8" alt="Latest release"></a></p>

<p align="center"><b>One control surface for your AI work.</b><br>
Claude, ChatGPT (Codex), Gemini and Kimi sessions side by side, across several accounts, on your Mac and your phone.</p>

<p align="center">
  <a href="#install-macos"><b>Install</b></a> ·
  <a href="#install-windows-beta">Windows</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="https://github.com/ozgunakin/homebrew-ai-office#setup-guide-for-people-and-ai-assistants">Setup guide for AI assistants</a> ·
  <a href="https://github.com/ozgunakin/ai-office-releases/releases">Releases</a>
</p>

<p align="center"><img src="images/hero.jpg" alt="AI Office on a Mac and a phone: sessions that need you, sessions running now and your projects" width="900"></p>

```bash
brew install ozgunakin/ai-office/ai-office
ai-office start
```

## Why AI Office

- **Stop switching windows.** Every Claude Code, Codex, Gemini and Kimi session in one place, wherever you started it: AI Office, Terminal, VS Code or the desktop apps.
- **Never miss "waiting for you".** Sessions that need an approval come to the top. Allow or deny from the card, on your Mac or on your phone.
- **Your work, organized.** Projects, plans, memory and usage limits next to the sessions that use them. Everything stays on your Mac.

## What you get

### Home: what needs you, what is running, what is new

Approve a command without opening the session, see what each agent is doing right now, and pick up new replies. Your projects show what is happening in each one.

<img src="images/home.jpg" alt="Home with sessions that need you, running sessions and projects" width="900">

### Workspace: every project and session

**Projects**, **Sessions** and **Archived** in one place. What needs you sits on top with **Allow / Always / Deny** (press **N** for the next one). Below it, every session, searchable and filtered by project, status, model or where it started.

<img src="images/workspace.jpg" alt="Workspace: two sessions waiting for approval on top, then every session with its project" width="900">

### From your phone

Your Mac does the work; your phone keeps up. Approve actions, read replies and start new sessions from anywhere over [Tailscale](https://tailscale.com). Nothing is opened to the internet.

<img src="images/phone.jpg" alt="AI Office on a phone: Home and Workspace with sessions that need you" width="900">

### Projects

A page for each project: its sessions, its Later list and scheduled tasks, skills, files, memory and artifacts. Sessions you started in Terminal or VS Code are sorted in by the folder they ran in.

<img src="images/project.jpg" alt="A project page with sessions, Later items and scheduled tasks" width="900">

### Sessions with every model

Chat with Claude, ChatGPT, Gemini or Kimi, switch account or model, see each step the agent takes, and open the pages and files it wrote right next to the chat. Move a session's context to another model when one hits its limit.

<img src="images/session.jpg" alt="A session: the request, the steps the agent took and the result" width="900">

### Plan

Your to-dos, the **Later** list your agents keep for you in each project, and scheduled sessions on a 7-day calendar ("every Monday at 08:30, prepare the sales report").

<img src="images/plan.jpg" alt="Plan: scheduled tasks for the week, Later items by project and personal to-dos" width="900">

### Memory

See what your assistants keep in their own notes (`CLAUDE.md`, `AGENTS.md`, Claude Code's memory). **Shared memory** lets Claude Code and Codex search your earlier work from any folder. **Memory Graph** maps your work into areas, systems, decisions and open items, each with its source.

<img src="images/memory-graph.jpg" alt="Memory Graph: work areas with their systems, decisions and open items" width="900">

### And more

- **Several accounts per provider**, with 5-hour and weekly limits on one screen.
- **Skills** in one list: use the same skill in Claude, ChatGPT, Gemini and Kimi.
- **Previews and artifacts:** pages and mockups a session wrote open next to the chat; local dev servers open on your phone. Artifacts collects what you published from Claude.
- **Grid:** watch up to four sessions side by side (the Grid button in a session).
- **Background:** see and stop what runs on your Mac (tasks agents left running, other Claude Code / Codex windows).
- **Add-ons:** your own pages (a dashboard, a cost report) from your team's git repository.

## Install (macOS)

Requires a Mac (Apple Silicon or Intel). Open **Terminal**, paste this line and press Enter:

```bash
curl -fsSL https://github.com/ozgunakin/ai-office-releases/releases/latest/download/install.sh | sh
```

No Homebrew, no password and no developer tools are needed. The installer brings its own Node.js (the Node.js you use yourself is not touched), checks every download, puts the `ai-office` command in `~/.local/bin` and opens AI Office in your browser.

With [Homebrew](https://brew.sh) instead (use one of the two, not both):

```bash
brew install ozgunakin/ai-office/ai-office
ai-office start
```

Open [http://localhost:4320](http://localhost:4320); on your Mac no key is needed. AI Office starts with your Mac from then on. A short welcome guide walks you through accounts, your home folder, past sessions and memory.

Accounts AI Office finds signed in on your Mac (Claude Code, Codex) are added on their own. More under **Settings → Accounts**:

- **Claude**: a Claude subscription (sign in with Claude Code) or an Anthropic API key
- **ChatGPT**: a ChatGPT subscription (Codex)
- **Gemini** and **Kimi**: an API key (Kimi also with a Kimi Code plan)

**Phone, tablet or another computer:** install [Tailscale](https://tailscale.com) on the Mac and the device, then **Settings → Devices → Connect a device**: scan the QR code, or type the short code. A connected phone can connect further devices when the Mac is not with you.

**Setting up with an AI assistant?** The [step-by-step setup guide](https://github.com/ozgunakin/homebrew-ai-office#setup-guide-for-people-and-ai-assistants) has a command, a check and a fix for every step, so Claude Code or Codex can follow it.

## Install (Windows, beta)

Requires Windows 10 or 11. Open **PowerShell** (Start → type *PowerShell*), paste this line and press Enter:

```powershell
irm https://github.com/ozgunakin/ai-office-releases/releases/latest/download/install.ps1 | iex
```

No admin rights are needed. The installer brings its own Node.js (the Node.js you use yourself is not touched), checks every download, starts AI Office when you sign in to Windows and opens it in your browser. Open it again any time with `ai-office open` in a new terminal.

- Claude Code on Windows also needs [Git for Windows](https://git-scm.com/download/win).
- For your phone, install [Tailscale](https://tailscale.com/download) on the PC and the phone.
- Not on Windows yet: finding sessions that run in other terminals or VS Code, the list of dev servers, PDF text for models other than Claude, and the system folder window (the folder list in AI Office works).

## Update

```bash
ai-office update
```

It backs up the database, installs the new version and restarts AI Office. Sessions that were running can be continued afterwards. If you installed with the one-line command (Mac or Windows), it runs the latest installer, which does the same.

## Commands

```
ai-office start | stop | restart | status | open | token | logs | update | doctor | uninstall | telemetry | version
```

`ai-office doctor` checks what AI Office needs and tells you what to fix.

## Your data

Everything stays on your computer: sessions, settings and the sign-in key in `~/.ai-office` (on Windows `%USERPROFILE%\.ai-office`), API keys in the macOS Keychain (on Windows encrypted for your Windows user). Your conversations go only to the model providers you sign in to.

**Usage statistics.** To improve AI Office, it sends simple anonymous usage numbers about once an hour: app and macOS version, which pages and features are used and how often (add-on pages by their id), which kinds of AI accounts are connected, model names of new sessions and error codes. Your messages, replies, files, folder and project names, email addresses and keys are never sent. Turn it off in **Settings → Privacy & security** or with `ai-office telemetry off` (`DO_NOT_TRACK=1` also works). `ai-office telemetry show` shows exactly what was sent.

## Uninstall

```bash
ai-office uninstall
```

It also removes shared memory from Claude Code and Codex. If you installed with the one-line command (Mac or Windows), it removes the app too. With Homebrew, run `brew uninstall ai-office` after it.

Your data stays in `~/.ai-office`; delete that folder to remove it too.

## Questions and bugs

Open an [issue](https://github.com/ozgunakin/ai-office-releases/issues). Please don't paste sign-in keys, API keys or private conversation text.

<sub>Screenshots show sample data.</sub>
