# Security policy

AI Office runs AI agents on your computer and can be reached from your other devices, so security reports are very welcome.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately on GitHub: **Security → Report a vulnerability** in this repository ([direct link](https://github.com/ozgunakin/ai-office/security/advisories/new)).

Include what you found, how to reproduce it, the AI Office version (`ai-office version`) and your operating system. Please don't include real sign-in keys, API keys or private conversations.

You will get a reply within 7 days. Once a fix is released, the advisory is published and you are credited unless you prefer not to be.

## Supported versions

Only the latest release gets security fixes. Update with `ai-office update`.

## Scope

In scope: anything that lets someone without the sign-in key or a device key use AI Office or read its data, for example sign-in and device pairing, the `/mcp` endpoint, signed file links, preview pages and proxies, add-on loading, or a web page in your browser reaching AI Office.

Out of scope:

- Setups the README warns against, such as exposing AI Office to the internet (Tailscale Funnel, tunnels, port forwarding).
- What a program already running as your user on the same computer can do; it can read `~/.ai-office` directly.
- Code you chose to run: add-ons you added, or what an agent does with the permissions you gave it.
- Problems in Claude Code, Codex, Gemini CLI, Kimi or other tools AI Office starts; please report those to their makers.

[README → Security notes](README.md#security-notes) describes what AI Office reads, writes and sends.
