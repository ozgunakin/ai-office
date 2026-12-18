# AGENTS.md

Instructions for AI coding assistants working in this repository. README.md is for users, CONTRIBUTING.md for people sending pull requests (running from a checkout, checks); this file is how the code is put together and the rules it keeps.

## Ground rules

- Run it as in **CONTRIBUTING.md → Run it from a checkout**. Ask the user before installing software, and never run `./bin/ai-office start` or install the service from a checkout unless asked: it replaces the login service an installed AI Office uses.
- Never print or store the sign-in key (`~/.ai-office/token`) anywhere others can read; tell the user to read it with `ai-office token`.
- Never expose port 4320 to the internet (Tailscale Funnel, tunnels, port forwarding) and never make the server listen on `0.0.0.0`.
- Never commit `~/.ai-office`, API keys or tokens.

## Working on the code

- Node.js 22.13+, ES modules, no build step. Server in `server/`, web app in `public/` (plain HTML, CSS, JavaScript; most of the UI is `public/app.js` and `public/style.css`).
- Tests: `node --test test/*.test.mjs`. After UI changes, check phone width: `node tools/mobile-overflow.mjs` (needs Google Chrome and a running server).
- Try changes on a separate server with its own data folder, not on the AI Office the user works in: `PORT=4541 AI_OFFICE_HOME=~/.ai-office-dev npm start`. Always set `AI_OFFICE_HOME` yourself: a session running inside AI Office inherits the real one. Never stop, restart or reinstall the real service (`com.ocsbase.ai-office`, port 4320) to test something; installer and service tests run in CI (`.github/workflows/macos.yml`, `windows.yml`).
- After server changes restart that server; browser changes only need a reload. Restarting ends the sessions running in it, including an assistant session that is itself running there.
- From a git checkout, usage statistics are off, and Shared memory / the Later list start off in the welcome guide, so a development copy does not change the real Claude Code / Codex setup.
- Code comments are in English. Some older comments are still in Turkish; when you change such a block, translate its comment.
- The app UI is in English. Keep form fields at 16px or larger on phones (iOS zooms otherwise). Icon buttons get a `title`; it shows as a styled tooltip right away (`aio-tip`, none on touch).

## Principles

- **AI Office is a shell.** It keeps no memory of its own and never adds instructions or memory to a session, so a session behaves as if started in Terminal. The one stored model result is the Memory Graph (`settings.memory_graph`), a view the user builds, refreshes or clears.
- **No model calls in the background.** A model runs only when the user starts something (a session, Ask, Build graph, With Claude in Organize). Handover notes are built from existing messages.
- **The tools' files are read, not written.** `CLAUDE.md`, `AGENTS.md` and Claude's memory are only written when the user does something that says so: editing a file in Memory or Places (backup + Undo), Later items, the Later list rule, Shared memory's options, or in a visible session the user starts (Create shared rules, Merge project memory). Other apps' history files are only read (the one exception: moving a session to another Claude account copies its transcript there). README → Security notes lists every write; keep it current when this changes.
- **Everything stays on the computer.** The server listens on `localhost` and the Tailscale address only. Every API call needs the sign-in key or a device key (see README → Security notes).
- **Nothing changes without a list first.** Organize, Skills and similar actions show what will happen and can be undone.

## The app

Menu: Home · Workspace · Session · Plan · Memory · Artifacts · Skills · Add-ons (pinned add-ons fold under it, `aio-nav-addons`) · Settings · Guide. **Session** opens the last session opened on this device (`lastSessionId`), or New session. Phone tabs: Home · Workspace · + (New session) · Plan · More. Routes are hashes (`#home`, `#plan`, `#session-<id>`, `#project-<id>`…); old ones (`#office`, `#overview`, `#todo`, `#days`, `#warroom`, `#projects`, `#war`) redirect.

### Home (`#home`)
Greeting, Shared Memory and ⌘K session search, then a task box that starts a session without the New session window (`hmComposerHTML` / `hmStart`). **Sessions** cards (`hmContinueHTML` / `hmCard`): needs you / error first (Allow · Always · Deny, Switch account on a limit), then working (Stop), new replies, then the latest; two full rows (`hmFitCards`), Show more / Show less. Then Projects (mini cards with a 14-day wave, `pjLogo`), For you (to-dos) | For agents (Later), Tidy up | Limits. With no sessions every section shows what will appear there (`hmFirstHTML`).

### Workspace (`#war-projects`, `#war-all`, `#war-archived`)
`state.war` wraps the pages in `warShell`; tabs **Projects · Sessions · Archived** (`wsBrand`, `wsTabs`; the pending count sits on Sessions and in the menu).
- **Projects:** project cards (status chip that opens the session, "N sessions this week", the latest 2 sessions, counts, `areaChart`); rename in place, archive, delete with a confirm window, drag to reorder (shared with Home).
- **Sessions:** one filter row for List and Cards (`wrList`): server full-text search (`wrSearch`), project, status, model, Started in, By project (`wrGroup`), List | Cards (`wrViewSeg`). A **Needs you** box on top (`wrNeedsBox`, inline approvals, N for the next one) and the next scheduled task (`wrNextSched`). Rows show status as a coloured dot, inline approvals and tags. A click opens the session page; the window icon opens it over the page (`data-wrpop`).
- **Project page** (`#project-<id>`, `viewProject`; `#project-__none` = sessions without a project): rename in place, colour and folder, archive, delete, Open in, Run, New session; tabs Sessions · Plan · Skills · Files & memory · Artifacts. `wrProjSide` repaints the side panel when Later, schedules, Run, memory or artifacts arrive.
- Leftover: the old Live queue code (`liveQueue`, `wrProj === 'board'`) is no longer reachable and can be removed.

### Session page (`#session-<id>`)
- Toolbar: project · Open in (VS Code / Finder / Terminal; Terminal continues the session) · Changes · Run · Preview (several become "Previews · N"), then version · New version · Compact · Archive. Model picker in the composer between account and permissions.
- **Right rail:** Recent (last 10, pinned first) | Projects (`aio-rail-tab`). Rows lead with the project's initials logo and the tool's logo in its corner (`rail-plogo`); the whole row opens the session (logo and project name only show the project; a project's sessions are in the Projects tab). Projects has + per project (`railNewBtn`); Recent has New session. Resizable from its left edge (`aio-rail-w`, desktop only).
- **Preview / Changes** panels sit on the right and resize by their left edge (`aio-side-w`). Preview follows the pages a session wrote and HTML links in its replies (`pvLinks`); an app's entry page (`isAppShell` in `server/page-versions.js`) is not treated as a page. Mockups and session pages are served from the next port (`PAGES_PORT`, PORT + 1) so they run normally but cannot reach AI Office's data. Download saves the shown version (`pvDownload`).
- Long chats render the last 300 events (Show earlier messages loads more). `.thread` uses block layout with margins, not flex, and the composer height is measured on a hidden mirror (`fit-mirror`): both keep typing fast in long chats.
- Past 400k tokens or 70% of the context window, a bar above the composer (`#heavy-bar`) offers New session, Compact or Not now (`aio-heavy`).
- **New version / Copy** (`openTransfer`, `POST /api/sessions/:id/handoff`): each version and copy is its own session in every list, linked by id, never by title: `parent_id` + `parent_kind` (`version` | `copy`), `lineage_id` (the family's first session); New version also sets `moved_to` on the old one and stops it (an old version can only be copied). `versionInfo` (`ver` on each session: number, chain head, parent, next, with today's titles) drives the badge next to the title (`verBadge`), "from …" (`verFrom`), `→ vN` on old versions, the old-version bar over the composer and the version tree (`GET /api/sessions/:id/family`, `openVerTree`). Workspace → Sessions "Latest versions only" (`aio-latest-only`) hides old versions; counts and the grid use the latest only (`isLatest`). Either can carry the old model's folder notes into the handover message (`carry`); nothing is written.
- Live updates: `sse()` reconnects after 60 s without data (the server sends a keep-alive every 20 s) and when the tab comes back; `startStream` always clears `state.stream` when it ends, so the next turn reconnects.
- A Claude sign-in error shows how to sign in again (`authHelp`). An error stops counting as "needs you" once the session was opened after it (`errSeen`).

### Plan (`#plan`)
Coming up (the next 7 days of scheduled tasks, `planUp`; one line with a Templates button when there are none), For you (the user's own to-dos; Today = starred; optional project, `todos.project_id`) and For agents (the Later list, `laterList`, items split by `laterSplit`). On wide screens For you and For agents fill the window and scroll inside. One search box; three tabs on phones, For you first.

### Memory (`#memory`)
Tabs Memory Files | Memory Graph (`state.memMode`, `aio-mem-mode`, `data-memtab`). Memory Files lists the tools' own notes per project; its sticky parts sit below the header (`--memhead-h`). **Memory Graph** (`server/memory-graph.js`) is built by one model call when the user presses Build / Refresh, over notes and, with Shared memory on, the newest conversations (secrets masked with `redact`); `cleanGraph` drops unknown sources, kinds and links; building runs as a server job. Its bar (`mmBarHTML`) stays in the sticky header; full screen is a CSS overlay (`mmFull`). **Ask** (the Shared memory button, `POST /api/memory/ask`): with Shared memory off the scope's notes go to the model; with it on, a small call picks search words, the shared memory search finds excerpts and the answer cites them.

### Other pages
- **Artifacts** (`server/artifacts.js`, no model): claude.ai artifacts from Claude Code's Artifact tool (input paired with its "Published … at https://claude.ai/artifact/…" result), artifacts from an imported claude.ai export, and pages Preview kept. Preview in a sandboxed frame, full screen (`artFull`), download.
- **Skills** (`server/skills.js`): tools come from one list (`SKILL_TOOLS`: Claude, ChatGPT, Gemini, Kimi; a new tool is one row plus its config folders). Turning a tool on links the original into that tool's folder (no copy); off removes the link or moves an own version to the Trash (Undo). If the original uses tool-only things (`toolOnly`), turning it on prepares a session that writes that tool's own version. The original is never removed.
- **Add-ons** (`server/addons.js`, README → Add-ons): pages written outside this repository, loaded from a git source or a folder. No add-on code goes into this repository. Add-ons start off; only the Mac's sign-in key manages them. Pages get `window.AIO` (`exposeAddonApi`); keep that list stable and bump `ADDON_API` / `AIO.api` on breaking changes. Pins are per device (`aio-addon-pins`).
- **Settings**: Accounts · Devices · General (home folder, theme, Memory & agents, Organize) · Privacy & security (sign-in key, usage statistics). `state.connTab`: `accounts` | `hosts` | `general` | `security`.
- **Guide**: set-up steps, screen cards (`GUIDE_SCREENS`), How do I…? (`GUIDE_HOW`), What's new (`GUIDE_NEW`, keep it current), shortcuts.
- **First start**: a five-step welcome (`sheetWelcome` / `wzNext`): Accounts · Home folder (suggested by `suggestHomeFolder`) · Past sessions (only when sessions without a project exist) · Memory (what each helper writes) · Ready (where to change each choice later). It cannot be skipped; the "don't" choices are inside the steps. Accounts signed in on this computer are added on their own (`ensureDefaults`).
- **Organize** (`openOrganize`, `server/organize.js`): By folder (no model, `folderGroups`) and With Claude (`suggestProjects`). A new project's folder comes from where its sessions ran (`guessFolder`), ticked and explained; apply has Undo.

## Sign-in and devices
- This computer needs no key: `POST /api/local-key` hands the browser the sign-in key after `localSignInGuard` + `samePeerUser` (`server/devices.js`: local address, own `Origin`, no proxy headers, peer process owned by the same macOS user via `lsof`). **Sign out** sets `aio-out` so the tab does not sign itself in again.
- Other devices pair with a one-time 8-character code (QR, link or typed); any signed-in device can make one (`devices.added_by`). `GET /api/token` refuses device keys, so removing a device is enough.
- Tailscale is watched while running (`ensureTsListen`); with Tailscale off, Connect a device says so.
- The displayed name is the Mac account's full name (`id -F`); there are no user accounts.

## Sessions started in other apps
`server/places.js` (`sessions.origin`, `sessions.app`) lists every real conversation (a user message and an answer or an edited file) wherever it started. Claude's `entrypoint`: `cli` / `claude-vscode` / `claude-desktop` → Terminal / VS Code / Desktop app; others are origin `app` (`local-agent` → Cowork, `claude-code-github-action` → GitHub Action, `sdk-cli` → claude -p). SDK sessions are named by folder (`APP_FOLDERS`, e.g. Conductor) or by another AI Office on the same computer (its database opened read-only); otherwise "Other app". Codex uses `originator`. Sessions in temporary folders and AI Office's own folders are skipped. `mergedEvents` (`server/external.js`) merges messages written outside AI Office into a session; older external messages go before messages written in AI Office after they were found.

## Project memory
AI Office only reads the tools' memory and shows it; models write it only when the user starts Merge project memory.
- **Main folder:** one per project (`projects.folder`, or home folder + project name). New sessions start there; Merge writes there. Two projects cannot share one (`folderTaken`, 409).
- **Claude's memory is per git repository** (`~/.claude/projects/<repo root>/memory/`; subfolders and worktrees share it). `memoryRoot()` finds it.
- **Folders read for a project:** main folder, places, and folders where its sessions ran.

| Folder | Merge reads | Takes | Counts as new |
|---|---|---|---|
| Main folder | yes | everything (it is also the target) | no |
| Project's own (most of its sessions are in this project) | yes | everything | yes |
| Mostly another project's | yes | only what concerns this project | no |
| Parent of other projects' folders | yes | only what concerns this project | no |
| Home folder `~` | yes | only what concerns this project | no |

- Merge writes only to the main folder: Claude → its memory there (`MEMORY.md` index, details in topic files); ChatGPT → `<main>/AGENTS.md`. Sources are never edited; nothing is committed.
- Rules for all work go to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (Memory → Create shared rules), never into a project's memory.

## Shared memory (MCP)
Claude Code and Codex search past work from any folder through an MCP server AI Office provides. The user turns it on (the welcome guide offers it); a changed port is updated at start (`staleConnection`, not from a git checkout); `ai-office uninstall` removes it.
- **Path:** HTTP `POST /mcp` on `127.0.0.1:<port>`; no process per session and no key in the tools' config. `mcpGuard` requires a request from `127.0.0.1` / `::1` (not Tailscale), Host exactly `127.0.0.1:<port>` or `localhost:<port>`, no `Origin` header and a JSON body. `GET` / `DELETE /mcp` → 405.
- **Tools** (`server/memory-mcp.js`): `search_memory`, `read_session`, `read_note` (only files the search can return), `list_projects`. Read only, no model call, secrets masked (`redact`).
- **Data:** the conversation archive (`server/archive.js`: Claude Code, Codex, Claude Desktop, AI Office sessions). While connected, `quickSync` copies changed transcripts before each search and every hour, so Claude Code's 30-day cleanup loses nothing.
- Hits from the last 3 minutes are dropped so the calling session does not find itself.
- **Connect** (`server/memory-connect.js`, only when the user presses it): each tool's own `mcp add` at user scope. Two options, changeable later: no permission prompt for `mcp__ai-office`, and a marked "Past work" block in the tools' instruction files. Disconnect removes all of it; files are backed up first.
- Every call is logged in `mcp_calls`; the window shows the last 7 days.

## Platforms and installs
- **Homebrew:** `brew install ozgunakin/ai-office/ai-office`; the formula lives in [homebrew-ai-office](https://github.com/ozgunakin/homebrew-ai-office) and downloads the package from this repository's releases. `bin/ai-office` runs in Homebrew mode (`AI_OFFICE_BREW=1`): `ai-office update` runs `brew upgrade` after a database backup. A `v*` tag runs `.github/workflows/release.yml`: the package, `SHA256SUMS` and both installers become a release here, and the formula and its README (`packaging/homebrew/`) go to the tap. Screenshots for the README are in `docs/images/`.
- **Mac without Homebrew:** `curl … install.sh | sh` (`packaging/macos/install.sh`): its own Node.js and the app under `~/.local/share/ai-office` (`app/current` symlink), a small `~/.local/bin/ai-office` that runs `bin/ai-office` with `AI_OFFICE_INSTALL=script`; the same launchd service as Homebrew. It refuses to install next to Homebrew (same service, port and data). `ai-office update` runs the latest installer again; uninstall removes the app too.
- **Windows (beta):** `irm … install.ps1 | iex` (`packaging/windows/install.ps1`): its own Node.js and the app under `%LOCALAPPDATA%\ai-office` (`app\current` junction), a hidden startup task, the `ai-office` command from `bin/ai-office.mjs`. `ai-office update` runs the latest installer again.
- **Git checkout:** run with `npm start` (CONTRIBUTING.md). `bin/ai-office start` from a checkout installs the service from that folder, and `ai-office update` then pulls from git.
- **Windows (beta):** every macOS / Windows difference is in `server/platform.js` (Run shell, process trees, Open in, Terminal resume, API keys in Keychain / DPAPI file, symlink / junction, temp folders, git paths, provider programs). Off on Windows: background and dev-server scans, the system folder window, PDF text, sign-in without a key; `ai-office open` gets a one-time code instead (`POST /api/local-key/code`, `#signin=<code>`). On a Windows host the UI says "this PC" (`hostWords`) and ⌘ becomes Ctrl+. Service: a Task Scheduler logon task running `bin/ai-office.mjs service`.
- **Mockups** (`/_mockups/…`) are served from `~/.ai-office/mockups` first, then `public/_mockups`. Write new ones to `~/.ai-office/mockups`; updates replace the install folder, not the data folder.
- Old tables from removed features stay in the database.

## Notes
- `CLAUDE.md` is git-ignored and holds per-task notes. It is not pushed.
