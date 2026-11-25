# AI Office

**One control surface for your AI work.** Run Claude, ChatGPT (Codex), Gemini and Kimi sessions side by side, across several accounts, from your Mac or your phone. Projects, memory, previews and background jobs live in one place, on your own machine.

This repository holds AI Office's releases and is the place for questions and bug reports. The source code is not public.

## Install (macOS)

Requires a Mac (Apple Silicon or Intel) and [Homebrew](https://brew.sh).

```bash
brew install ozgunakin/ai-office/ai-office
ai-office start
```

Open [http://localhost:4320](http://localhost:4320) and sign in with the key printed by `ai-office token`. AI Office starts with your Mac from then on.

Then add your accounts under **Settings → Model Accounts**:

- **Claude**: a Claude subscription (sign in with Claude Code) or an Anthropic API key
- **ChatGPT**: a ChatGPT subscription (Codex)
- **Gemini** and **Kimi**: an API key

**Phone:** install [Tailscale](https://tailscale.com) on the Mac and the phone, then **Settings → Hosts & Devices → Connect a phone** and scan the QR code.

Windows support is planned.

## Update

```bash
ai-office update
```

It backs up the database, installs the new version and restarts AI Office. Sessions that were running can be continued afterwards.

## Commands

```
ai-office start | stop | restart | status | open | token | logs | update | doctor | uninstall | version
```

`ai-office doctor` checks what AI Office needs and tells you what to fix.

## Your data

Everything stays on your Mac: sessions, settings and the sign-in key in `~/.ai-office`, API keys in the macOS Keychain. AI Office sends nothing anywhere except to the model providers you sign in to.

## Uninstall

```bash
ai-office uninstall
brew uninstall ai-office
```

Your data stays in `~/.ai-office`; delete that folder to remove it too.

## Questions and bugs

Open an [issue](https://github.com/ozgunakin/ai-office-releases/issues). Please don't paste sign-in keys, API keys or private conversation text.

## License

AI Office is proprietary software. Copyright © 2026 Özgün Akın. All rights reserved. See [LICENSE](LICENSE).
