# MinDeck

English | [简体中文](README.zh-CN.md)

MinDeck is a local web console on macOS for **Claude Code, Codex, Gemini, Claude (AGY), and DeepSeek**.

Use it in your browser to run parallel agent sessions, review code changes, handle approvals, and open a project terminal. For larger tasks, bring multiple models into a project Room to discuss an approach, then let the lead model dispatch research, edits, and independent reviews. With remote access configured, you can continue from your phone or another Mac.

Single-user and self-hosted. No accounts, local storage only, using your existing local logins.

![MinDeck tour showing several projects running in parallel. In a project Room, Codex delegates a free shipping change and Gemini reviews it. The user checks the diff, commits and deploys from the terminal, then verifies shipping rates from a phone.](docs/images/mindeck-tour.webp)

*Agent replies, the commit, and deployment are simulated. Phone access requires remote setup. [View a static Room screenshot](docs/images/room.png)*

## Install (macOS)

```sh
curl -fsSL https://github.com/vapao/MinDeck/releases/latest/download/install.sh | sh
```

Then open `http://127.0.0.1:8004`.

The installer bundles Node. Use whichever providers you already have: a local login for Claude Code, Codex, or AGY, or a DeepSeek API key. Having any one of them is enough to start. See the [latest release](https://github.com/vapao/MinDeck/releases/latest) and [installation guide (Chinese)](docs/installer.md) for details.

## How It Works

### Multi-Model Rooms and Dispatch

When a task benefits from a second opinion, you don't need to copy and paste between tools.

In Global chat or a project Room, you can ask multiple models in the same thread, run parallel topics, or fork from a completed reply. Once a plan is clear, the lead model dispatches read-only research, code changes, or an independent review, with approvals and results routed back to the original topic.

### Sessions, Changes, and Terminal

![Session conversation, project files and docked terminal](docs/images/session.png)

- **Diffs and files**: View Git diffs, discard individual files, and preview or edit project files in the side panel.
- **Uploads and terminal**: Attach images or files in chat, drag and drop files into the project Files panel, and use the built-in project terminal (commands keep running when the panel is hidden).
- **Skills and mentions**: Maintain a shared skill library under `Settings → Skills`, and use `$skill`, `@file`, and `#session` completion across models.

### Approvals, Mobile, and Background Tasks

<p>
  <img src="docs/images/approval.png" alt="Desktop approval card" width="74%">
  <img src="docs/images/mobile.png" alt="Mobile approval card" width="21%">
</p>

- **Approval by default**: File edits and shell commands ask for approval by default, with an option to switch individual sessions to bypass mode.
- **Mobile PWA**: Add MinDeck to your phone's home screen to check progress, send screenshots, and approve actions while away from your desk.
- **Automations, Inbox, and TTS**: Schedule background tasks and collect questions or reports in the Inbox. Connect MiniMax if you want summary or full-text audio playback for long replies.

## Access From Other Devices (Optional)

By default, the Hub listens only on the loopback address `127.0.0.1:8004`. For remote access, use an HTTPS reverse proxy that authenticates every HTTP request and WebSocket upgrade. Preserve the original `Host` header, including the port.

> Agents only run while the Mac is awake. For round-the-clock sessions and scheduled tasks, run MinDeck on an always-on Mac.

## Security Model

MinDeck has **no built-in login or authentication**. A Host allowlist cannot authenticate users. Anyone who can open the page can start agents in projects under your home folder, run shell commands, read or write files, and read saved secrets.

- Never expose the Hub or Vite directly to the public internet. Restrict remote access to your own account or trusted devices.
- MinDeck drives Claude Code and Codex using your own local logins for personal self-hosted use. Make sure your usage complies with each provider's terms.

## Run From Source and Development

<details>
<summary>Expand for requirements, launchd service setup, and dev commands</summary>

### Requirements

| Item | Details |
|---|---|
| OS | **macOS** (launchd scripts are macOS-only; Services requires `/bin/zsh`) |
| Node / pnpm | Node ≥ 24 (built-in `node:sqlite`), pnpm 11 |
| Claude (optional) | Local Claude Code login (uses pinned SDK; `ANTHROPIC_API_KEY` is not used) |
| Codex (optional) | Local Codex login (uses pinned launcher and platform package) |
| DeepSeek (optional) | API key entered in Settings |
| Gemini / Claude (AGY) (optional) | Install Antigravity CLI and run `agy acp --login` |

### Start

```sh
git clone https://github.com/vapao/MinDeck.git mindeck && cd mindeck
pnpm install
pnpm build      # builds the web app; the Hub serves it directly
pnpm start      # starts the Hub on http://127.0.0.1:8004
```

On first start, the repository directory is added as a project; add more directories under your home folder from the Projects page. Runtime data lives in `data/` (gitignored).

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `MINDECK_PORT` | `8004` | Hub port, bound to `127.0.0.1` only |
| `MINDECK_DB` | `data/mindeck.db` | SQLite database path |
| `MINDECK_UPLOADS` | `data/uploads` | Attachments directory |
| `MINDECK_WEB_DIST` | `apps/web/dist` | Built web app directory |

### Run as a macOS Service (launchd)

```sh
scripts/launchd.sh install     # build and register with launchd (start at login, restart on crash)
scripts/launchd.sh update      # rebuild and restart after pulling updates
scripts/launchd.sh status | logs | restart | uninstall
```

`launchd` does not read `~/.zshrc`. `install` copies proxy variables from your current shell into the plist; re-run `install` whenever proxy settings change.

### Local Development

```sh
pnpm dev:server          # Hub (tsx watch), default port 8004
pnpm dev:web             # Vite on 5180, proxies to MINDECK_PORT
pnpm codex:schema        # generates Codex protocol types (required before typecheck)
pnpm typecheck
pnpm --filter @mindeck/server test
```

If a background Hub is already running, set `MINDECK_PORT=8024` for both `dev:server` and `dev:web`.

To use Vite through an authenticated proxy, set `MINDECK_ALLOWED_HOST=dev.example.com` in the Git-ignored `apps/web/.env.local` and restart Vite. Use one exact domain you control, without a scheme, port, path, or wildcard. Development and preview keep Vite’s default Host restrictions if the value is missing or invalid.

Design and behavior docs (Chinese): [`docs/features.md`](docs/features.md), [`docs/remote_agent_hub_technical_plan.md`](docs/remote_agent_hub_technical_plan.md), and [`AGENTS.md`](AGENTS.md).

</details>

## License

[MIT](LICENSE)
