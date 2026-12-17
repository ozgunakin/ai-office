# Contributing to AI Office

Contributions come in as pull requests. AI Office is plain Node.js (22.13 or newer) with a web app in plain HTML, CSS and JavaScript: no build step. How the code is put together and the rules it keeps are in [AGENTS.md](AGENTS.md); read its **Principles** before a larger change.

## Before you start

- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Security problems go through [SECURITY.md](SECURITY.md), not public issues.
- Working with an AI assistant (Claude Code, Codex, Cursor…)? Have it read [AGENTS.md](AGENTS.md) first. Keep your own notes for it (`CLAUDE.md` and the like) out of the pull request.
- For a bug fix, open a pull request directly. For a new feature or a bigger change, open an issue first so we can agree on it before you spend time.
- Everything here is free and stays open. Some features that need a server of ours may be paid later; see [Free now, maybe paid later](#free-now-maybe-paid-later).
- AI Office is a shell around the AI tools: it keeps no memory of its own, calls no model in the background, and only reads the tools' own files. Changes that break this are not accepted.

## Run it from a checkout

```bash
git clone https://github.com/<you>/ai-office.git
cd ai-office
npm install
PORT=4541 AI_OFFICE_HOME=~/.ai-office-dev npm start
```

Open [http://localhost:4541](http://localhost:4541). The separate port and data folder keep it apart from an AI Office you may have installed (that one uses port 4320 and `~/.ai-office`). Don't run `./bin/ai-office start` from a checkout: it installs the login service and replaces an installed AI Office.

To try sessions, add an account under **Settings → Accounts** as in the app; Claude Code or Codex signed in on your computer is found on its own. From a checkout, usage statistics are off, and Shared memory and the Later list start off, so your real Claude Code / Codex setup is not changed.

After server changes restart `npm start`; browser changes only need a reload.

## Checks

```bash
node --test test/*.test.mjs          # all tests
node tools/mobile-overflow.mjs       # after UI changes: every screen at phone width (needs Google Chrome and the running server)
```

## Pull requests

- One topic per pull request; say what changes and why.
- For UI changes, add screenshots (desktop and phone width, 390px).
- The tests pass. Add a test when you fix a bug or add server logic.
- The app's text is in English. Keep form fields at 16px or larger on phones (iOS zooms otherwise).
- No keys, tokens, personal data or paths from your own computer in code, tests or screenshots.
- By opening a pull request you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), like the rest of the code. That license lets anyone use the code in other products, paid ones included, and AI Office may add paid features later (see [Free now, maybe paid later](#free-now-maybe-paid-later)). Your contribution stays open in this repository.

## Environment variables

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4320` | Port for the web app (the next port serves Preview pages; `PAGES_PORT` changes it) |
| `AI_OFFICE_HOME` | `~/.ai-office` | Database, sign-in key, logs and extra account folders |
| `TAILSCALE_IP` | detected | Set it if the Tailscale address is not found automatically |
| `AI_OFFICE_TELEMETRY` | off until the user turns it on (always off from a checkout) | `0` keeps anonymous usage statistics off for good (`DO_NOT_TRACK=1` does too); see [Usage statistics](README.md#usage-statistics) |

## Project layout

```
server/
  index.js        HTTP API, sign-in, sessions, settings
  db.js           SQLite tables (accounts, sessions, events, projects, settings) and search
  accounts.js     accounts, Keychain, sign-in flows, usage limits
  live.js         live session events (server-sent events)
  runners/        Claude (Agent SDK) and Codex (local App Server) sessions
  external.js     messages written outside the app (Terminal, VS Code, desktop) shown in place
  previews.js     dev server previews over Tailscale
  files.js        signed links to files a session wrote
  places.js       sessions found in other apps, project places, instruction files (read only)
  project-memory.js  a project's memory files per folder, merge prompt, notes carried on New version (read only)
  library.js      memory file list and search (read only, no model)
  archive.js      conversation archive and search (Shared memory)
  memory-mcp.js   the Shared memory MCP server
  memory-graph.js Memory Graph
  addons.js       add-on loader
  platform.js     macOS / Windows differences
  background.js   what runs on this computer: tasks, Claude Code / Codex, schedules, services
public/           the web app (plain HTML, CSS and JavaScript, no build step)
bin/ai-office     the `ai-office` command on macOS (launchd login service; Homebrew mode when AI_OFFICE_BREW=1)
bin/ai-office.mjs the `ai-office` command on Windows
scripts/package.sh       the release package
packaging/        Homebrew formula and its README, installers, release notes
docs/images/      README screenshots
test/             node:test tests
tools/            mobile-overflow.mjs (phone-width check) and service scripts
```

Codex sessions use the [official App Server protocol](https://learn.chatgpt.com/docs/app-server) over local stdio.

## Free now, maybe paid later

Everything AI Office does today is free and open source, and there is nothing paid. Features in this repository stay open: they will not be moved behind a payment later.

Later there may be paid features. They would be things that need a server of ours, or that companies need, for example:

- **Reach your Mac from anywhere without Tailscale:** an end-to-end encrypted relay between your phone and your Mac.
- **Push notifications** for approvals and finished sessions.
- **Always-on runs:** scheduled tasks that run while your computer is off.
- **Sync and backup:** settings, projects and history across your computers, encrypted.
- **Teams:** shared projects and add-ons, a company add-on catalog, an admin view.
- **Companies:** single sign-on (SSO), user management, audit logs, central settings and policies for every computer, support.

AI usage itself will never be paid: your sessions run on your own plans and API keys, and AI Office does not resell or meter AI.
