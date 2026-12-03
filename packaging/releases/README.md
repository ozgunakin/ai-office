# AI Office

**One control surface for your AI work.** Run Claude, ChatGPT (Codex), Gemini and Kimi sessions side by side, across several accounts, from your Mac or your phone. Projects, memory, previews and background jobs live in one place, on your own machine.

This repository holds AI Office's releases and is the place for questions and bug reports. The source code is not public.

## Install (macOS)

Requires a Mac (Apple Silicon or Intel) and [Homebrew](https://brew.sh).

```bash
brew install ozgunakin/ai-office/ai-office
ai-office start
```

Open [http://localhost:4320](http://localhost:4320); on your Mac no key is needed. AI Office starts with your Mac from then on.

Then add your accounts under **Settings → Accounts**:

- **Claude**: a Claude subscription (sign in with Claude Code) or an Anthropic API key
- **ChatGPT**: a ChatGPT subscription (Codex)
- **Gemini** and **Kimi**: an API key

**Phone, tablet or another computer:** install [Tailscale](https://tailscale.com) on the Mac and the device, then **Settings → Devices → Connect a device**: scan the QR code, or type the short code. A connected phone can connect further devices when the Mac is not with you.

Windows support is planned.

## Update

```bash
ai-office update
```

It backs up the database, installs the new version and restarts AI Office. Sessions that were running can be continued afterwards.

## Commands

```
ai-office start | stop | restart | status | open | token | logs | update | doctor | uninstall | telemetry | version
```

`ai-office doctor` checks what AI Office needs and tells you what to fix.

## Your data

Everything stays on your Mac: sessions, settings and the sign-in key in `~/.ai-office`, API keys in the macOS Keychain. Your conversations go only to the model providers you sign in to.

**Usage statistics.** To improve AI Office, it sends simple anonymous usage numbers about once an hour: app and macOS version, which pages and features are used and how often (add-on pages by their id), which kinds of AI accounts are connected, model names of new sessions and error codes. Your messages, replies, files, folder and project names, email addresses and keys are never sent. Turn it off in **Settings → Privacy & security** or with `ai-office telemetry off` (`DO_NOT_TRACK=1` also works). `ai-office telemetry show` shows exactly what was sent.

## Uninstall

```bash
ai-office uninstall
brew uninstall ai-office
```

Run `ai-office uninstall` first: it also removes shared memory from Claude Code and Codex.

Your data stays in `~/.ai-office`; delete that folder to remove it too.

## Questions and bugs

Open an [issue](https://github.com/ozgunakin/ai-office-releases/issues). Please don't paste sign-in keys, API keys or private conversation text.

## License

AI Office is proprietary software. Copyright © 2026 Özgün Akın. All rights reserved. See [LICENSE](LICENSE).
