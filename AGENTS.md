# AGENTS.md

Instructions for AI coding assistants working in this repository.

## Setting up AI Office

Follow **README.md → Setup guide** step by step. Run each check before moving on and report failures instead of guessing.

- Ask the user before installing software (Node.js, Tailscale, Claude Code) and before running `./tools/install-service.sh`.
- Never print or store the sign-in key (`~/.ai-office/token`) anywhere others can read; tell the user to read it with `cat ~/.ai-office/token`.
- Never expose port 4320 to the internet (Tailscale Funnel, tunnels, port forwarding) and never make the server listen on `0.0.0.0`.
- Never commit `~/.ai-office`, API keys or tokens.

## Working on the code

- Node.js 22.13+, ES modules, no build step. Server in `server/`, web app in `public/` (plain HTML, CSS, JavaScript).
- After server changes restart the service: `launchctl kickstart -k gui/$(id -u)/com.ocsbase.ai-office`. Browser changes only need a reload.
- After UI changes, check phone width: `node tools/mobile-overflow.mjs` (needs Google Chrome and a running server).
- The app UI is in English. Keep form fields at 16px or larger on phones (iOS zooms otherwise).
- Restarting the service ends sessions running inside AI Office, including an assistant session that is itself running there.
- Releases: see **README.md → Releasing a version**. Everything under `packaging/` and the release notes is published in public repositories; never put internal names, paths or keys there.

## Decisions
- The Office page is removed. Its former Overview page is now called Home (`#home`), the start page; `#office` and `#overview` redirect to it.
- All sessions (`wrProj === 'list'`) in the War Room menu is the full, searchable session list. ⌘K, Search and the old `#sessions` link open it via `openAllSessions`.
- In the War Room menu, status badges (running, waiting, new reply) appear only next to projects. Latest, All sessions and All projects show just a count.
- The app has no user accounts. The displayed name is the Mac account's full name, read with `id -F` in `server/index.js`, and everyone signs in with the same key.
- Past 400k tokens or 70% of the context window (whichever comes first; 400k on 1M-token windows, 140k on 200k ones), a bar above the composer (`#heavy-bar`) offers New session (handover note), Compact, or Not now. Not now silences it until context grows 150k more (`aio-heavy` in localStorage).
- Long chats render only the last 300 events. A 'Show earlier messages' button (`thread-earlier`) loads 300 more at a time.
- `.thread` uses block layout with `margin-top` between children, not flex. In a flex column every keystroke in the composer re-laid-out the whole long chat.
- Composer textarea height is measured on a hidden mirror (`fit-mirror`), not on the textarea itself, to avoid layout thrash. Max height is 30% of the screen.
- The model is never called automatically in the background. The handover note is built from existing messages.
- AI Office is a shell: it keeps no memory of its own and never adds instructions or memory to a session, so a session behaves as if started in Terminal. It does not write the tools' files (CLAUDE.md, AGENTS.md, Claude's memory). Main memory notes, summaries, briefs, the AGENTS.md bridge, decision extraction and Organize with Claude were removed; their old tables stay in the database.
- Claude keeps a memory per folder (`~/.claude/projects/<folder>/memory/`). Sync project memory (`POST /api/projects/:id/sync`) opens a visible session in the project's main folder whose first message asks the model to merge the other folders' notes; sources are read only. `projects.memory_synced_at` marks the last sync; `new_since` counts changed notes in the project's own folders (not home, not folders that mostly belong to another project).
- New version / Copy (one window, `openTransfer`; `POST /api/sessions/:id/handoff`, `copy: true` for a copy). New version links the old session to the new one (`moved_to`), so lists show only the latest version, and stops the old one if it is working. Copy writes no `moved_to`, does not stop the old session, titles the new one "<title> (copy)", and its handover note tells the model to wait instead of finishing the old request. Switching account within the same provider (no new session) exists only under New version.
- New version / Copy can carry the old model's folder notes into the handover message (`carry`): Claude's memory when leaving Claude, an `AGENTS.md` not imported by a `CLAUDE.md` when moving to Claude. Nothing is written.
- New session warns (does not block) when the folder is not the project's main folder. Assigning a session to a project by hand adds its folder to the project only when `canAutoPlace` says it is safe; otherwise the user is asked.


## Project memory
AI Office only reads the tools' memory and shows it; models write it, only when the user starts a sync.
- **Main folder:** one per project (`projects.folder`, or Projects folder + project name). New sessions start there; sync writes there. Two projects cannot share one (`folderTaken`, 409).
- **Claude's memory is per git repository** (`~/.claude/projects/<repo root>/memory/`; subfolders and worktrees share it; outside a repo, the folder itself). `memoryRoot()` finds it; each repo's memory is listed once.
- **Folders read for a project:** main folder, places, and folders where its sessions ran.

| Folder | Sync reads | Takes | Counts for "Needs sync" |
|---|---|---|---|
| Main folder | yes | everything (it is also the target) | no |
| Project's own (most of its sessions are in this project) | yes | everything | yes |
| Mostly another project's | yes | only what concerns this project | no |
| Parent of other projects' folders (e.g. `claudeworks`) | yes | only what concerns this project | no |
| Home folder `~` | yes | only what concerns this project | no |

- **Sync writes only to the main folder:** Claude → its own memory there (`MEMORY.md` index under 200 lines, details in topic files); ChatGPT → `<main>/AGENTS.md`. Sources are never edited; nothing is committed; default model is the light one (Sonnet).
- **Rules for all work** go to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (Memory → General → Collect general rules), never into a project's memory.

## Memory search (MCP)
Claude Code and Codex sessions search past work from any folder through an MCP server AI Office provides (Memory → Session search).
- **Path:** Claude Code and Codex connect over HTTP to `POST /mcp` (`http://127.0.0.1:<port>/mcp`); no process per session, no key in their config files. `/mcp` has no token; instead `mcpGuard` requires a request from `127.0.0.1` / `::1` (not Tailscale), Host exactly `127.0.0.1:<port>` or `localhost:<port>`, no `Origin` header (browsers add one) and a JSON body. Programs on this Mac can already read the archive and `~/.ai-office/token`, so a token protected nothing here. `GET`/`DELETE /mcp` → 405 (no stream).
- **Tools** (`server/memory-mcp.js`): `search_memory` (notes + conversation archive, FTS5, a few excerpts, about 7,000 characters at most), `read_session` (messages around a hit), `read_note` (only files the search can return), `list_projects`. Read only; no model call in AI Office. Secrets are masked in every answer (`redact`).
- **Data:** the conversation archive (`archive.js`: Claude Code, Codex, Claude Desktop, AI Office sessions). While connected, `quickSync` copies changed transcripts before each search (at most 1 s wait; the copy goes on in the background) and every hour, so Claude Code's 30-day cleanup loses nothing. Unchanged files and sessions are skipped (~0.1 s).
- **The caller is left out** only by time: hits from the last 3 minutes are dropped. HTTP carries no session id (`${CLAUDE_CODE_SESSION_ID}` in a header expands to the parent process's id or to nothing), so older messages of the calling session can show up.
- **Connect** (`server/memory-connect.js`, only when the user presses it): each tool's own `mcp add` at user scope (`claude mcp add --transport http --scope user`, `codex mcp add --url`; plus account config dirs). Two options, off by default and changeable while connected (`POST /api/memory/search-options`): `mcp__ai-office` in Claude's `permissions.allow` (no prompt), and a marked "Past work" block in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. Disconnect removes all of it; files are backed up first. If the port changes, the window shows Update.
- **Usage:** every call is logged in `mcp_calls` (tool, client, query, characters); the window shows the last 7 days.

## Systems & names
- Phone tabs are War Room · Home · + · Models · More. Project cards (`officeByProject`) are on Home, and the session list (`officeBySession`) is in War Room → All sessions.
- `mergedEvents` in `server/external.js` merges events written outside AI Office (e.g. Claude desktop app) into a session. Old external conversations must sit before messages written in AI Office after they were found, not at the end of the list.

## How we work
- `CLAUDE.md` is git-ignored and holds per-task notes and decisions. It is not pushed.
