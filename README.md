<h1 align="center">AI Office</h1>

<p align="center"><a href="https://github.com/ozgunakin/ai-office/releases/latest"><img src="https://img.shields.io/github/v/release/ozgunakin/ai-office?label=latest&color=1d4ed8" alt="Latest release"></a></p>

<p align="center"><b>One control surface for your AI work.</b><br>
Claude, ChatGPT (Codex), Gemini and Kimi sessions side by side, across several accounts, on your Mac and your phone.</p>

<p align="center">
  <a href="#install"><b>Install</b></a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="https://github.com/ozgunakin/ai-office/releases">Releases</a>
</p>

<p align="center"><img src="docs/images/demo.gif" alt="A short tour of AI Office: Home, projects, a project page, every session, sessions sorted by project, Memory Graph and an add-on" width="900"></p>

<p align="center"><a href="https://youtu.be/nakh961Ysn4"><b>▶ Watch the 45-second video</b></a></p>

## Why AI Office

- **Stop switching windows.** Every Claude Code, Codex, Gemini and Kimi session in one place, wherever you started it: AI Office, Terminal, VS Code or the desktop apps.
- **Never miss "waiting for you".** Sessions that need an approval come to the top. Allow or deny from the card, on your Mac or on your phone.
- **Your work, organized.** Projects, plans, memory and usage limits next to the sessions that use them. Everything stays on your computer.

## What you get

### Home: what needs you, what is running, what is new

Approve a command without opening the session, see what each agent is doing right now, and pick up new replies. Your projects show what is happening in each one.

<img src="docs/images/home.jpg" alt="Home with sessions that need you, running sessions and projects" width="900">

### Workspace: every project and session

**Projects**, **Sessions** and **Archived** in one place. What needs you sits on top with **Allow / Always / Deny** (press **N** for the next one). Below it, every session, searchable and filtered by project, status, model or where it started.

<img src="docs/images/workspace.jpg" alt="Workspace: two sessions waiting for approval on top, then every session with its project" width="900">

### From your phone

Your Mac does the work; your phone keeps up. Approve actions, read replies and start new sessions from anywhere over [Tailscale](https://tailscale.com). Nothing is opened to the internet.

<img src="docs/images/phone.jpg" alt="AI Office on a phone: Home and Workspace with sessions that need you" width="900">

### Projects

A page for each project: its sessions, its Later list and scheduled tasks, skills, files, memory and artifacts. Sessions you started in Terminal or VS Code are sorted in by the folder they ran in.

<img src="docs/images/project.jpg" alt="A project page with sessions, Later items and artifacts" width="900">

### Sessions with every model

Chat with Claude, ChatGPT, Gemini or Kimi, switch account or model, see each step the agent takes, and open the pages and files it wrote right next to the chat. Move a session's context to another model when one hits its limit.

<img src="docs/images/session.jpg" alt="A session: the request, the steps the agent took and the result" width="900">

### Plan

Your to-dos, the **Later** list your agents keep for you in each project, and scheduled sessions on a 7-day calendar ("every Monday at 08:30, prepare the sales report").

<img src="docs/images/plan.jpg" alt="Plan: scheduled tasks for the week, Later items by project and personal to-dos" width="900">

### Memory

See what your assistants keep in their own notes (`CLAUDE.md`, `AGENTS.md`, Claude Code's memory). **Shared memory** lets Claude Code and Codex search your earlier work from any folder. **Memory Graph** maps your work into areas, systems, decisions and open items, each with its source. AI Office keeps no memory of its own and adds nothing to sessions.

<img src="docs/images/memory-graph.jpg" alt="Memory Graph: work areas with their systems, decisions and open items" width="900">

### And more

- **Several accounts per provider**, with 5-hour and weekly limits on one screen.
- **Skills** in one list: use the same skill in Claude, ChatGPT, Gemini and Kimi.
- **Previews and artifacts:** pages and mockups a session wrote open next to the chat; local dev servers open on your phone. Artifacts collects what you published from Claude.
- **Grid:** watch up to four sessions side by side (the Grid button in a session).
- **Background:** see and stop what runs on your Mac (tasks agents left running, other Claude Code / Codex windows).
- **Continue anywhere:** continue any session in Terminal and come back.
- **Add-ons:** your own pages (a dashboard, a cost report) from your team's git repository. See [Add-ons](#add-ons).

## Install

**Mac** (Apple Silicon or Intel): open **Terminal**, paste this line and press Enter. No Homebrew, password or developer tools needed; it brings its own Node.js.

```bash
curl -fsSL https://github.com/ozgunakin/ai-office/releases/latest/download/install.sh | sh
```

Or with [Homebrew](https://brew.sh) (use one of the two, not both):

```bash
brew install ozgunakin/ai-office/ai-office
ai-office start
```

**Windows 10 / 11 (beta):** open **PowerShell**, paste this line and press Enter. No admin rights needed.

```powershell
irm https://github.com/ozgunakin/ai-office/releases/latest/download/install.ps1 | iex
```

Then open [http://localhost:4320](http://localhost:4320); on your own computer no key is needed. AI Office starts with your computer from then on, and a short welcome guide walks you through accounts, your home folder, past sessions and memory.

- **Accounts** AI Office finds signed in on your computer (Claude Code, Codex) are added on their own. More under **Settings → Accounts**: Claude (a subscription through Claude Code, or an Anthropic API key), ChatGPT (a subscription through Codex), Gemini and Kimi (an API key; Kimi also with a Kimi Code plan).
- **Phone, tablet or another computer:** install [Tailscale](https://tailscale.com) on both, then **Settings → Devices → Connect a device** and scan the QR code or type the short code.
- **Update** with `ai-office update`: it backs up the database, installs the new version and restarts AI Office.
- **Uninstall** with `ai-office uninstall` (with Homebrew, then `brew uninstall ai-office`). Your data stays in `~/.ai-office`; delete that folder to remove it too.
- **Windows (beta):** Claude Code also needs [Git for Windows](https://git-scm.com/download/win). Not on Windows yet: finding sessions that run in other terminals or VS Code, the list of dev servers, PDF text for models other than Claude, and the system folder window.
- **Setting up with an AI assistant?** The [step-by-step setup guide](https://github.com/ozgunakin/homebrew-ai-office#setup-guide-for-people-and-ai-assistants) has a command, a check and a fix for every step.

**Your data** stays on your computer: sessions, settings and the sign-in key in `~/.ai-office`, API keys in the macOS Keychain (on Windows encrypted for your user). Your conversations go only to the model providers you sign in to. AI Office can send anonymous usage numbers if you turn them on; they are off until you say yes (never your messages, files or names). [Usage statistics](#usage-statistics) explains what is sent and how to change it.

## Commands

```
ai-office start | stop | restart | status | open | token | logs | update | doctor | uninstall | telemetry | version
```

`ai-office status` says whether it is running and, if not, why; `ai-office doctor` checks what AI Office needs and tells you what to fix; `ai-office update` installs the latest version (the database is backed up first).

## Add-ons

Add-ons are pages you or your team write (a pipeline dashboard, a cost report, anything). Their code is not part of AI Office: it lives in a git repository or a folder, added on the **Add-ons** page (menu, under Skills) with **Add source**.

- **Source:** a git address (`ssh://`, `https://`, `git@host:path`, `codecommit::region://repo`) is cloned into `~/.ai-office/addons/` with your own git access; a folder on this Mac is read in place. Every folder in the source (or the source itself) with an `addon.json` is an add-on. Only the Mac's sign-in key can add sources or turn add-ons on (they run code on this Mac); connected devices cannot.
- **Sign-in:** AI Office runs in the background and cannot type an SSH passphrase or a password. A key with a passphrase must be in the macOS keychain (`ssh-add --apple-use-keychain ~/.ssh/<key>`); a new host must be trusted once in Terminal. When git asks for something, the Add-ons page says what to do and shows the command to copy.
- **Versions:** with tags, the newest tag is used; otherwise the default branch. **Check for updates** fetches and shows the commits and changed files; nothing is taken until you press **Update**. Server code is loaded again after a restart; the page after a reload.
- **On / off:** every add-on starts off. Turning one on loads it and runs its access check (*Turn on anyway* skips it). Pin an add-on (the pin on its card) to show it in the menu under Add-ons, on this device; unpinned ones open from their card's *Open*.

`addon.json`:

```json
{ "id": "costs", "name": "Cloud costs", "version": "1.0.0", "api": 1,
  "description": "…", "needs": "…", "icon": "<path d=\"…\"/>",
  "server": "server.js", "page": "page.js", "style": "style.css" }
```

`id` is lowercase letters, digits and dashes and must not be an AI Office page name; the page opens at `#<id>`. `icon` is the inside of a 24×24 SVG. All three files are optional.

- **`server.js`**: `export default function setup(ai)`, optionally returning `{ check, start, stop }`. `ai.router` is an Express router mounted at `/api/addon/<id>/` (only while the add-on is on). Also `ai.wrap`, `ai.fail(status, message)`, `ai.db` (the AI Office SQLite database; use your own table names), `ai.json`, `ai.settings` (`all()` / `set(key, value)`; prefix your keys), `ai.projects`, `ai.broadcast(event)` (to the page's `onEvent`), `ai.startSession({ account_id, model, permission, cwd, title, text })` (a visible agent session with a first message) and `ai.fileLink(rootFolder, file)` (a signed, expiring link). The same tools are on `globalThis.aioffice` while modules load (`broadcast(id, event)` there).
- **`page.js`**: an ES module with `export default { view, after, onEvent, badge }`: `view()` returns the page's HTML, `after()` runs after it is drawn, `onEvent(event)` gets the server's broadcasts, `badge()` returns a count for the menu. It uses `window.AIO`: `call(path, opts)` (signed-in fetch), `esc`, `icon`, `toast`, `go`, `store`, `$`, `home`, `ago`, `render`, `renderNav`, `state`, `openSheet`, `closeSheet`, `sheetHead`, `browseBtn`, `provChip`, `getModels`, `modelOptions`, `syncPills`, `CODEX_SANDBOX`, `PERM_MODES`, and `newSession({ project, cwd, title, text })` (opens the New session window filled in; the user presses Start). The API version is `AIO.api` (1).
- **`style.css`**: added to the page while the add-on is on.

Code: `server/addons.js`, the Add-ons part of `public/app.js`, `test/addons.test.mjs`.

## Security notes

**What can be reached**

- AI Office listens only on `localhost` and your Tailscale address (followed while it runs); never on your Wi-Fi or the internet. Don't expose it with Tailscale Funnel, tunnels or port forwarding: anyone signed in can run commands on the computer through the agents.
- Requests must name this computer: `localhost`, `127.0.0.1`, the Tailscale address, this computer's own names or its Tailscale (MagicDNS) names, on AI Office's port. Any other name is refused, so a web page that points its own name at your computer (DNS rebinding) cannot reach AI Office. The app's pages cannot be framed by other sites.
- Every `/api` call needs the sign-in key or a device key. The exceptions are the sign-in steps themselves (below), `/hello.json` (the computer's name only), `/mcp` (Shared memory, programs on this computer only, below), the app's own static files and signed file links.

**Sign-in key and devices**

- The sign-in key is in `~/.ai-office/token` (readable only by you). **Settings → Privacy & security** shows it to a browser that holds it (hidden until *Show*, hidden again after 30 seconds); connected devices never see it (`GET /api/token` refuses device keys). **Change sign-in key** removes every connected device and stops open file links; this browser stays signed in.
- **On this Mac** the browser gets the key by itself (`POST /api/local-key`), only when the request comes from this Mac, from AI Office's own page (`Origin`), without proxy headers (a local tunnel or Tailscale Serve is refused), and from a program owned by the macOS user running AI Office (checked with `lsof`; other users on a shared Mac get the sign-in screen). **Sign out** stops it in that tab. **On Windows** `ai-office open` signs the browser in with a one-time code that expires after 2 minutes.
- **Device codes** are 8 characters (no 0/O or 1/I), work once and expire after 2 minutes; after 20 wrong codes in a minute from one address, pairing is refused for a while. Pairing needs Tailscale.
- **A connected device can do almost everything you can on the Mac:** start and approve sessions, open Terminal or apps on the Mac, edit memory files, stop tasks, connect or remove devices. It cannot see or change the sign-in key or manage add-ons. Treat a connected phone like the Mac itself, and remove devices you no longer use (unused for 30 days, a device is signed out on its own).

**Your data**

- Conversations are stored in plain text in `~/.ai-office`. On macOS the folder is readable only by you; on Windows it relies on your user profile's permissions. It is included in Time Machine and cloud backups of your home folder.
- API keys are kept in the macOS Keychain (on Windows encrypted for your user with DPAPI) and handed to the provider's program directly, never written into the database or the sessions.

**What agents may do**

- Claude Code sessions ask before risky actions unless you pick a more permissive mode; **Always** allows that tool for the rest of the session. ChatGPT (Codex) sessions run in the sandbox you pick and show Approve / Deny cards for exceptions (extra permissions last for the current turn). Gemini and Kimi have an *allow always* choice and a mode that approves everything. Unknown request types are refused. Chat sessions are read-only, with no approvals.
- Scheduled tasks start sessions on their own, with the permission you picked for the task.

**Files AI Office writes**

AI Office reads your assistants' files and only writes them when you do something that says so:

- editing or saving a memory or instruction file in Memory or on a project page (a backup is kept; Undo restores it);
- adding or finishing Later items in a project's `CLAUDE.md` / `AGENTS.md`, and the Later list rule in your general rule files;
- **Shared memory** (when you turn it on): the tools' own MCP settings (`claude mcp add`, `codex mcp add`), and, if you tick them, a rule so Claude Code doesn't ask before searching and a short reminder in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. If the port changes, the address is updated at start. Turning it off (or `ai-office uninstall`) removes all of it;
- **Create shared rules** (into `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`) and **Merge project memory** (into the project's main folder) run in a session you watch; the sources are only read and nothing is committed.
- **New version / Copy** can add the old model's notes to the handover message; no file is changed. Moving a session to another Claude account copies its transcript into that account's folder. A new Claude account links your shared Claude settings (`settings.json`, `CLAUDE.md`, skills, agents, commands) from `~/.claude`.
- Otherwise the tools' history files are only read, including sessions you continue in Terminal, VS Code or the desktop apps.

**Shared memory and the model**

- `/mcp` needs no key but answers only your own programs on this computer: requests from `127.0.0.1` / `::1`, with Host exactly `127.0.0.1:<port>` or `localhost:<port>`, no `Origin` header (so web pages are refused), a JSON body, and on macOS a program of the user running AI Office (other accounts on the same Mac are refused). Any of your programs can search your conversation archive through it, as it could read the files directly. Secrets are masked in its answers.
- While Shared memory is on, changed transcripts are copied into the archive every hour and before each search (no model is used). Memory files are rescanned every 10 minutes and when Memory opens (no model, nothing analysed).
- **Ask** and **Memory Graph** send your notes and conversation excerpts to the model account you use, with secrets masked, only when you press the button.

**Pages, previews and links**

- **Preview panel pages** (mockups under `~/.ai-office/mockups` and pages a session wrote) open from the next port (4321) on the same addresses, so a page runs normally but cannot reach AI Office's data or sign-in key. Only those two kinds of pages are served there. A mockup link on AI Office's own port is sent there too; if that port is taken, mockups open sandboxed. Mockups open without signing in only for your own user on this computer; other devices need to be signed in.
- **Add-on icons** are drawn as images, so an icon in `addon.json` cannot run code; an add-on's page and server code run only after you turn it on.
- **Dev server previews** (Mac only) open a small proxy on your Tailscale address only, protected by a secret in the link, for 4 hours (opening it again starts a new 4 hours) or until the dev server stops. Anyone with the link can use the whole dev server meanwhile. A dev server that already listens on all addresses is linked directly (it is already reachable on its own). **Stop** on a preview stops that dev server, even one you started in Terminal.
- **Background** (Mac only) stops only tasks Claude Code started and AI Office's own `com.ocsbase.*` services; never the Claude apps or system processes.
- **Open** links for session files are signed and expire after 2 hours. They reach the session's folder, or for a file elsewhere its own folder (a file directly in your home folder opens alone), and temporary folders; never hidden files or `~/Library`. Everything except images and PDFs opens in a sandbox, so a file cannot reach the app or its sign-in key.

**Add-ons**

- Add-ons run their own code on your computer with your access, and their page runs inside AI Office's page, where it can act as you. Add only sources you trust.
- Only a browser with the sign-in key can add sources or turn add-ons on (not connected devices). A git source is updated only after you review and press **Update**; a folder source is read as it is, so its changes apply on the next load. An add-on's page and API are served only while it is on. Git addresses that run commands (`ext::`) or read local paths (`file://`) are refused.

## Usage statistics

AI Office can send anonymous usage counts. They are **off unless you turn them on**: the welcome guide on first start asks, and nothing is sent before you say yes. Below: how to change it, why we ask, and exactly what is sent.

### Turn it on or off

- **In the app:** **Settings → Privacy & security → Usage statistics**.
- **In Terminal:** `ai-office telemetry on` or `off` (also `status`, and `show` to see what was sent).
- **So it can never be turned on:** set `AI_OFFICE_TELEMETRY=0` (or `DO_NOT_TRACK=1`) when you install or start AI Office:
  ```bash
  curl -fsSL https://github.com/ozgunakin/ai-office/releases/latest/download/install.sh | AI_OFFICE_TELEMETRY=0 sh
  AI_OFFICE_TELEMETRY=0 ai-office start      # Homebrew
  ```
  While it is set, the switch in Settings stays off and cannot be turned on.

Turning it off stops sending right away and deletes counts not sent yet. Your choice stays the same after updates.

### Why we ask

AI Office is a small project. Without these numbers there is no way to know which features people use, which ones nobody finds, or which errors happen on other people's computers. If you turn them on, what is sent is kept small and anonymous, and you can see every number before and after it goes out.

### What is sent

- **Sent:** app version, operating system version and chip; that the app was used that day; which pages and features are used, how often and for how many minutes (an add-on page by its id, like `addon:costs`); which kinds of AI accounts are connected (for example a Claude subscription) and how many; provider, mode and model name of new sessions (unknown model names become `other`); error codes; whether a phone is connected.
- **Never sent:** messages and replies, file and folder paths, project and repository names, email addresses, account names, API keys, device names.
- **How:** counts are kept on your computer (`usage_counts` in the database) and sent about once an hour to PostHog (EU cloud), tied only to a random ID for this install. IP addresses are not used for location. **Show data sent** (in Settings) or `ai-office telemetry show` shows exactly what went out; **New ID** starts a new random ID.
- Off when running from a git checkout, so development is not counted (`AI_OFFICE_TELEMETRY=1` turns it on there; those events are marked `internal`).
- Code: [`server/telemetry.js`](server/telemetry.js); only names on its lists of pages, features, providers and models are counted.

## Contributing

Plain Node.js and a web app in plain HTML, CSS and JavaScript, no build step. To run it from a git checkout and work on the code, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Questions and bugs

Open an [issue](https://github.com/ozgunakin/ai-office/issues). Please don't paste sign-in keys, API keys or private conversation text.

## License

AI Office is open source under the [Apache License 2.0](LICENSE). The name "AI Office" and its logo are not covered by the license; see [NOTICE](NOTICE).

<sub>Screenshots show sample data.</sub>
