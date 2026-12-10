# AI Office

**One control surface for your AI work.** Run Claude, Claude Code, ChatGPT (Codex), Gemini and Kimi sessions side by side, across several accounts, from your Mac or your phone. Projects, memory, previews and background jobs live in one place, on your own machine.

Requirements: a Mac (Apple Silicon or Intel) with Node.js 22.13 or newer. Tailscale is optional (phone access).

- Claude with a **subscription** (chat and Claude Code) or with an **API key**
- ChatGPT with a **subscription** (Codex, chat and agent)
- Gemini and Kimi with an API key (Kimi also with a Kimi Code plan)
- Several accounts per provider, with usage limits on one screen
- Projects, pins, archive and full-text search across every session
- Move a session's context to another model or account
- Approve Claude Code actions from your phone; continue any session in Terminal and back
- **Memory:** shows what the assistants keep in their own files (Claude Code's per-folder memory, `CLAUDE.md`, `AGENTS.md`), per project and searchable. AI Office keeps no memory of its own and adds nothing to sessions. Memory's *What memory does* button (next to Shared memory) explains its three tools: *Shared memory* (one memory for all your AI tools: Claude Code and Codex search your earlier work from any folder; the welcome window turns it on unless you untick it, and `ai-office uninstall` removes it), *Merge project memory* (a project's folders' notes come together in its main folder, in a session you watch) and *Create shared rules* (rules for all your work in one file every session reads). *Memory Graph* (next to Memory Files) maps your work into areas, systems, decisions and open work with their sources; a model builds it only when you press Build, from your notes and, with shared memory on, recent conversations (secrets masked), and the result stays on this Mac until you refresh or clear it. Conversation search is a separate, opt-in view.
- **Previews:** open a local dev server (Vite, Next…) on your phone, or stop it
- **Background:** see what runs on your Mac (tasks Claude Code left running, other Claude Code / Codex windows, scheduled jobs, services) and stop it
- Open files a session wrote (HTML, images, PDF) and open a project folder in VS Code or Terminal

Everything runs on your own Mac. Sessions, settings and the sign-in key live in `~/.ai-office`. API keys go to the macOS Keychain. Nothing is sent anywhere except to the model providers you sign in to.

> **Setting up with an AI assistant?** Open this folder in Claude Code, Codex or a similar tool and say:
> *"Set up AI Office on this Mac by following the Setup guide in README.md."*
> The guide below is written so an assistant can follow it step by step.

---

## Two ways to run it

- **Users:** install with Homebrew, `brew install ozgunakin/ai-office/ai-office`, then `ai-office start`. Releases, the public README and issues live in [ozgunakin/ai-office-releases](https://github.com/ozgunakin/ai-office-releases); the formula in [ozgunakin/homebrew-ai-office](https://github.com/ozgunakin/homebrew-ai-office). `ai-office update` runs `brew upgrade`.
- **Mac without Homebrew:** `curl -fsSL https://github.com/ozgunakin/ai-office-releases/releases/latest/download/install.sh | sh` (`packaging/macos/install.sh`): its own Node.js and the app under `~/.local/share/ai-office` (`app/current` symlink), a small `~/.local/bin/ai-office` that runs `bin/ai-office` with `AI_OFFICE_INSTALL=script`; the same launchd service as Homebrew. It refuses to install next to a Homebrew install (same service, port and data). `ai-office update` runs the latest installer again.
- **Windows (beta):** `irm https://github.com/ozgunakin/ai-office-releases/releases/latest/download/install.ps1 | iex` in PowerShell (`packaging/windows/install.ps1`): its own Node.js and the app under `%LOCALAPPDATA%\ai-office`, a hidden startup task (Task Scheduler), the `ai-office` command from `bin/ai-office.mjs`. `ai-office update` runs the latest installer again.
- **Working on the code:** run it from a git checkout with the Setup guide below. `ai-office update` then pulls from git.

## Releasing a version

1. Set the version in `package.json` and `package-lock.json` (both `version` fields at the top), commit and push.
2. Optional: release notes in `packaging/release-notes/v<version>.md` (public: write them for users, no internal names).
3. Tag and push: `git tag v<version> && git push origin v<version>`.

The **Release** workflow (`.github/workflows/release.yml`) builds `ai-office-<version>.tar.gz` with `scripts/package.sh` (committed files only; `test/`, `tools/`, notes and packaging are left out by `.gitattributes`; packages are installed by `npm ci` on the user's Mac), publishes it as a release in `ai-office-releases`, copies `packaging/releases/README.md` and `LICENSE` there, and writes the formula from `packaging/homebrew/ai-office.rb` into `homebrew-ai-office`. It also uploads `SHA256SUMS`, `packaging/macos/install.sh` and `packaging/windows/install.ps1` to the release; the one-line installers find the latest package through them. The **macOS install** workflow (`.github/workflows/macos.yml`) installs, starts, updates and removes AI Office on a clean Mac with `install.sh` (no tests there; Mac minutes count ten times). The **Windows** workflow (`.github/workflows/windows.yml`, run by hand or by pushing a `FEATURE-windows-*` branch) runs the tests on Windows and installs, starts, checks and removes AI Office there. It needs the repository secret `PUBLISH_TOKEN`: a fine-grained token with *Contents: Read and write* on those two repositories.

## Setup guide

Clone the repository and run the steps inside it:

```bash
git clone git@github.com:ozgunakin/ai-office.git
cd ai-office
```

The repository is private: ask the maintainer to give your GitHub account access. git reaches GitHub over SSH (`ssh -T git@github.com` should greet you by name; if not, `gh auth login` sets up a key).
**Two GitHub accounts on one Mac:** git uses your default SSH key for `github.com`. If that key belongs to the account without access, add a host alias for the other key in `~/.ssh/config` (for example `Host github-work` with `HostName github.com` and that account's `IdentityFile`) and clone with `git@github-work:<owner>/ai-office.git` instead.

Each step has a command, a check, and what to do if the check fails. Do the steps in order. Steps 5 and 6 are optional.

### 1. Check the Mac and Node.js

```bash
uname                 # must print: Darwin
node -v               # must be v22.13.0 or newer
```

- Not `Darwin`: AI Office runs on macOS only. Stop here.
- `node` missing or older than 22.13: install a current Node.js, then open a new terminal and check again. With Homebrew: `brew install node`. With nvm: `nvm install 22 && nvm use 22`. Ask the user before installing anything.

### 2. Install

From the repository folder:

```bash
npm install
```

Check: the command ends without `ERR!` lines and a `node_modules` folder exists.

### 3. Start it and sign in

```bash
./bin/ai-office start
./bin/ai-office link        # once: lets you type `ai-office` from any folder (~/.local/bin)
```

Check: it prints `AI Office is running at http://localhost:4320`. It installs a login service that starts AI Office when the Mac starts and restarts it if it stops. Logs go to `~/.ai-office/server.log` (`ai-office logs`).
`ai-office` finds a suitable Node.js on its own (nvm's newest or Homebrew's node@22), so it works even if your terminal's default `node` is older.

Open **http://localhost:4320**. On this Mac it opens without a key. Other devices connect with a code (step 6); the sign-in key is for recovery and scripts:

```bash
ai-office token
```

On first start AI Office creates `~/.ai-office/` (database and sign-in key) and adds the accounts it finds already signed in on this Mac:

- **Claude** if Claude Code is installed and signed in (step 4)
- **ChatGPT** from `~/.codex`, if Codex is signed in (step 5)

With no account yet, Home shows **Get started**: add an account, then start your first session.

```bash
ai-office status            # running? if it is down, shows why (the last lines of the log)
ai-office restart           # bring it back after it went down
ai-office update            # get the latest version (see Updating)
ai-office doctor            # check what is missing
ai-office uninstall         # remove the service and shared memory from Claude Code / Codex (data is kept)
```

If port 4320 is taken: `PORT=4330 ai-office start`. The next port (4321, or `PORT` + 1; `PAGES_PORT` to change it) serves pages for the Preview panel. Restarting ends the sessions that are running at that moment; they can be continued afterwards.

### 4. Claude (subscription or API key)

**Subscription (Pro / Max / Team):** AI Office uses Claude Code for this.

```bash
claude --version      # Claude Code is installed
claude auth status    # shows "loggedIn": true
```

- Not installed: install Claude Code from [claude.com/claude-code](https://claude.com/claude-code).
- Not signed in: run `claude` once and sign in in the browser.
- Then `ai-office restart` so it picks up the account.

**API key:** in the app, **Settings → Accounts → Add account → Claude → API key**. The key is stored in the macOS Keychain (service `ai-office`), never in the database or in this folder.

### 5. ChatGPT, Gemini, Kimi (optional)

AI Office uses the Codex CLI that comes with `npm install`. Sign in once:

```bash
npx codex login
```

Check: `npx codex login status` says you are logged in. Restart AI Office so it adds the ChatGPT account.

**Gemini / Kimi:** in the app, **Settings → Accounts → Set up** next to the model shows what you need (an API key from Google AI Studio or the Kimi Platform, or a Kimi Code plan). Both are built in; nothing to install.

More accounts (a second Claude or ChatGPT subscription) can be added any time in **Settings → Accounts → Add account**; AI Office opens the browser sign-in for you.

### 6. Use it from your phone with Tailscale

Tailscale puts your Mac and phone on a private network. AI Office only listens on `localhost` and on the Mac's Tailscale address, so the phone can reach it but the internet and your Wi-Fi cannot.

1. **Mac:** install Tailscale from the Mac App Store or [tailscale.com/download](https://tailscale.com/download) (`brew install --cask tailscale` also works). Open it and sign in.
2. **Phone:** install the Tailscale app (App Store or Google Play) and sign in **with the same account**. Turn the VPN switch on.
3. **Check on the Mac:**
   ```bash
   /Applications/Tailscale.app/Contents/MacOS/Tailscale ip -4      # e.g. 100.x.y.z
   /Applications/Tailscale.app/Contents/MacOS/Tailscale status      # the phone appears in the list
   ```
4. **Restart AI Office** (`ai-office restart`). The log now also shows `ai-office: http://100.x.y.z:4320`. (If Tailscale started after AI Office, it is picked up within 30 seconds anyway.)
5. **In AI Office,** open **Settings → Devices → Connect a device**. On the phone, scan the QR code with the camera and tap the link. On a tablet or another computer, open `http://100.x.y.z:4320` (your Mac's Tailscale address; with MagicDNS on, `http://<mac-name>:4320` works too) and type the 8-character code.
6. **iPhone:** Share → **Add to Home Screen** to use it like an app. Android: browser menu → **Add to Home screen**.

If the phone cannot connect:

- The Tailscale VPN switch on the phone is on, and both devices show as connected in `tailscale status`.
- Use the IP address, not the name, unless MagicDNS is on (Tailscale admin → DNS) and "Use Tailscale DNS" is on in the phone app.
- "via DERP" in `tailscale status` is fine; it is a relay and only a little slower.

**When the Mac is not with you:** a device that is already connected can connect another one: open **Connect a device** on your phone and type its code on the new computer. With no connected device at hand, sign in with the key (*Sign in with the key instead*); keep a copy in a password manager. Settings shows which device added which.

**Do not** expose AI Office to the internet (no Tailscale Funnel, no public tunnel, no port forwarding). Anyone with the sign-in key could run commands on the Mac through Claude Code.

**Shared tailnet (a team):** everyone on the same tailnet can reach your Mac's address; only device keys and the sign-in key keep them out. Ask your Tailscale admin to limit port 4320 to each person's own devices, for example with an ACL rule using `autogroup:self`.

### 7. Done

Open the app, check **Settings → Accounts** (each account shows a green status) and start a session with **New session**.

---

## Updating

```bash
ai-office update
```

It does, in order:

1. Checks the copy for local edits. If there are any, it stops and changes nothing.
2. Pulls the latest version from GitHub (`git pull`, fast-forward only).
3. If something new came in: installs exactly the packages in `package-lock.json` (`npm ci`), backs up the database to `~/.ai-office/backups/office.before-update.db`, then restarts the service. If not: `Already up to date`.
   If installing the packages fails, the copy goes back to the previous version and the running service is left alone.

Restarting ends the sessions that are running at that moment; they can be continued afterwards. Better to update when nothing is working.
Without `ai-office link`, run it from the repository folder as `./bin/ai-office update`.

If it stops:

- **`There are local changes…`**: files in the copy were edited. Throw the edits away with `git checkout .` in the repository folder, or keep them and ask the maintainer.
- **`git pull did not fast-forward`**: the copy has its own commits. Sort it out by hand with git, or clone again (your data in `~/.ai-office` is not in the repository and stays).
- **`Installing packages failed`**: the copy went back to the previous version and the service was not restarted. Run `ai-office doctor` and fix what it lists, then update again.

## When it is down

```bash
ai-office status     # running? if not, shows why: the last lines of the log
ai-office restart    # bring it back
ai-office doctor     # lists what is missing: Node.js, packages, service, port, Tailscale, GitHub access
ai-office logs 200   # more of the log
```

The service restarts on its own after a crash. It stays down when it cannot start at all, for example:

- **The Node.js it uses was removed** (an nvm version was deleted): `doctor` shows it; `ai-office start` sets the service up again with a current Node.js.
- **Port 4320 is taken** by another program: stop that program, or `PORT=4330 ai-office start`.
- **It was stopped** with `ai-office stop`: `ai-office start`.

`status` only checks that something answers on the port; if another program sits on 4320, it can look "running".

---

## For AI assistants setting this up

- Follow the Setup guide in order and run each check before moving on. Report what failed instead of guessing.
- Ask the user before installing software (Node.js, Tailscale, Claude Code) and before running `ai-office start`.
- Never print the sign-in key into files, commits, issues or chat logs that others can read. Tell the user to read it with `ai-office token`.
- Never expose port 4320 to the internet (Funnel, tunnels, port forwarding) and never change the server to listen on `0.0.0.0`.
- Never commit `~/.ai-office`, API keys or tokens to this repository.
- To change the code, see **Project layout** below; there is no build step. Restart the service after server changes; browser changes only need a page reload.

---

## Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4320` | Port for the web app |
| `AI_OFFICE_HOME` | `~/.ai-office` | Database, sign-in key, logs and extra account folders |
| `TAILSCALE_IP` | detected | Set it if the Tailscale address is not found automatically |
| `AI_OFFICE_TELEMETRY` | on | `0` turns off anonymous usage stats (`DO_NOT_TRACK=1` does too); see *Usage statistics* |

In the app, **Settings** can set an optional home folder (where your projects live; the first-run welcome suggests one): new projects get a folder inside it, and sessions started there are sorted into the matching project. Each project can also have its own folder and more places (folders or repositories, optionally a branch prefix).

AI Office also lists Claude Code and Codex sessions you started elsewhere (Terminal, VS Code, the desktop apps, and other apps such as Conductor or Cowork), labelled with the app they came from. It reads their own history files on this Mac, never writes to them, and sorts each session into a project by the folder it ran in, or for sessions started in your home folder, by the files it edited. Sessions you move by hand stay where you put them.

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

- Every API call needs the sign-in key or a device key. Keep `~/.ai-office/token` private. **Settings → Privacy & security** shows it on this Mac (hidden until *Show*; *Copy*); connected devices cannot see it (`GET /api/token` refuses device keys). **Change sign-in key** makes a new one: connected devices and open file links stop working, this browser stays signed in. A connected device not used for 30 days is signed out.
- **On this Mac** the browser gets the sign-in key by itself (`POST /api/local-key`), only when the request comes from this Mac (localhost or the Mac's own address), from AI Office's own page (`Origin`), without proxy headers (a local tunnel or Tailscale Serve would be refused), and from a program owned by the macOS user running AI Office (checked with `lsof`; other users on a shared Mac get the sign-in screen). **Sign out** stops it in that tab.
- **Device codes** are 8 characters (no 0/O or 1/I), work once and expire after 2 minutes; wrong codes are limited to 20 a minute per address.
- Your conversations are stored in plain text in `~/.ai-office` (database and backups). The folder is only readable by you, but it is included in Time Machine and cloud backups of your home folder.
- Claude Code sessions ask before risky actions unless you pick a more permissive mode. ChatGPT (Codex) Code sessions use the selected sandbox and show Approve / Deny cards for requested exceptions. Approvals apply only to the displayed request (additional permission grants last for the current turn); unknown request types are rejected. Chat sessions remain read-only without approvals.
- **Places** and **Memory** on a project page only read instruction and memory files. AI Office never writes them; *Merge* opens a visible session in the project's main folder where the assistant merges the notes (sources are only read, nothing is committed). *Move context* can add the old model's notes for that folder to the handover message; no file changes.
- **Preview panel pages** (mockups under `~/.ai-office/mockups` and pages a session wrote) open from the next port (4321) on the same addresses, so the page runs normally (its own storage, reading its own files) but cannot reach AI Office's data or sign-in key. Only those two kinds of pages are served there, with the same rules as on 4320. If the port is taken, the panel opens them the old, restricted way.
- **Previews** open a small proxy on your Tailscale address only, protected by a secret in the link, for 4 hours or until the dev server stops. Anyone with the link can use the whole dev server during that time; share it only with your own devices.
- **Memory → Rescan files** discovers Markdown memory files in known project folders, both Claude configuration directories, Codex memory folders and custom account folders. It reads external session metadata only to find working directories; it does not analyze conversations and uses no model. Add a folder or individual Markdown file under *Sources*. Files are canonicalized so symlinked account directories do not duplicate the same file. Open a file to read its last-scan snapshot, view raw Markdown or download it; missing sources keep a labeled cached copy.
- **Search conversations** is separate. Choose *Refresh conversations* explicitly to index local transcripts; no background conversation scan or analysis runs. Cloud-only Claude chats require importing `conversations.json`.
- **Background** can stop only tasks Claude Code started and the app's own `com.ocsbase.*` services; it never touches the Claude apps or system processes.
- **Open** links for session files are signed and expire after 2 hours. They reach the session's folder, or for a file elsewhere its own folder (a file directly in your home folder opens alone); never hidden files or `~/Library`. Everything except images and PDFs opens in a sandbox, so a file cannot reach the app or its sign-in key.
- **Add-ons** run their own code on this Mac with your access. AI Office loads only sources you add on this Mac with the sign-in key, never updates them on its own, and serves an add-on's page and API only while it is on. Git addresses that run commands (`ext::`) or read local paths (`file://`) are refused.
- Sessions continued in Terminal, VS Code or the desktop app are read back from the provider's own history files; AI Office never writes to them.

## Usage statistics

AI Office sends simple anonymous usage numbers so we can see what is useful and what to improve. It counts what is done, never what is written.

- **Sent:** app version, macOS version and chip; that the app was used that day; which pages and features are used, how often and for how many minutes (an add-on page by its id, like `addon:costs`); which kinds of AI accounts are connected (for example a Claude subscription) and how many; provider, mode and model name of new sessions (unknown model names become `other`); error codes; whether a phone is connected.
- **Never sent:** messages and replies, file and folder paths, project and repository names, email addresses, account names, API keys, device names.
- Counts are kept on this Mac (`usage_counts` in the database) and sent about once an hour to PostHog (EU cloud), tied only to a random ID for this install. IP addresses are not used for location.
- The welcome window (first start) says so. Turn it off in **Settings → Privacy & security**, with `ai-office telemetry off`, or with `AI_OFFICE_TELEMETRY=0` / `DO_NOT_TRACK=1`. Turning it off deletes counts not sent yet. **Show data sent** (or `ai-office telemetry show`) shows exactly what went out; **New ID** starts a new random ID.
- Off while running from a git checkout, so development use is not counted. `AI_OFFICE_TELEMETRY=1` turns it on there; those events carry `internal: true` so they can be filtered out.
- Code: `server/telemetry.js` (only listed page, feature, provider and model names are counted).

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
  project-memory.js  a project's memory files per folder, sync prompt, notes carried on Move context (read only)
  library.js      memory file list and search (read only, no model)
  library-sources.js  bounded memory-file discovery via project/session metadata
  archive.js      opt-in conversation archive and search
  archive-sources.js  read-only Claude/Codex/Desktop transcript adapters
  background.js   what runs on this Mac: tasks, Claude Code / Codex, schedules, services
public/           the web app (plain HTML, CSS and JavaScript, no build step)
bin/ai-office     start, stop, update and check AI Office (the launchd login service; Homebrew mode when AI_OFFICE_BREW=1)
scripts/package.sh       the release package (dist/ai-office-<version>.tar.gz)
packaging/        Homebrew formula template, public README of ai-office-releases, release notes
.github/workflows/release.yml   on a v* tag: package, release, formula
tools/
  install-service.sh     same as bin/ai-office start
  uninstall-service.sh   same as bin/ai-office uninstall
  mobile-overflow.mjs    checks every screen at phone width in headless Chrome
```

### Memory checks

Run `node --test test/*.test.mjs` with Node 22.13+ for transcript parsing, deduplication, full-text search, source citations and archive persistence. After UI changes, run `node tools/mobile-overflow.mjs` against the running server.

Codex approval integration uses the [official App Server protocol](https://learn.chatgpt.com/docs/app-server) over local stdio. Existing saved threads resume through the interactive connection after the service restarts.
