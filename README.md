# MinDeck

English | [简体中文](README.zh-CN.md)

A self-hosted console for Claude Code, Codex, DeepSeek, Gemini and Claude (AGY). It runs on your Mac and you use it in the browser: send messages, share screenshots, watch streaming output and handle approvals. Agents can also work on a schedule and send whatever needs your decision or attention to an Inbox.

One Mac is all you need. With Tailscale you can also reach it from your phone or another computer, for example keeping agents on an always-on Mac mini and driving them from a laptop.

Single user, self-hosted. Not a SaaS, no accounts.

![A project Room with parallel topics, model replies and a completed review](docs/images/room.png)

![Session conversation and project files](docs/images/session.png)

<p>
  <img src="docs/images/approval.png" alt="Approval card" width="74%">
  <img src="docs/images/mobile.png" alt="Approval card on a phone" width="21%">
</p>

## Features

- Run parallel sessions across five providers. You can switch providers in an empty session up until the first message.
- Discuss ideas with multiple models in Global. In a project Room, the lead can dispatch research, implementation and independent read-only reviews. Approvals and results return to the originating topic. Open parallel topics or fork one from a completed reply.
- Manage a shared skill library in Settings → Skills. Invoke a skill with `$name` in a session or Room, or include it in a worker assignment.
- Connect MiniMax to listen to a summary or the full text of a completed reply.
- Attach up to five files per chat message, up to 50 MiB each. Upload project files up to 256 MiB each in the desktop Files panel. A docked terminal keeps commands running when hidden.
- Approval and question cards; sessions ask for approval by default and can be switched to bypass individually
- Inbox: agents ask, report, schedule their own wake-ups and add todos through the MCP tools `ask_user`, `report_to_user`, `wake_later` and `add_todo`. Due todos appear in the Inbox
- Scheduled tasks (Automations) and lightweight todos
- Changes panel (Git diff, per-file discard), file preview and editing, `@` file / `#` session / `$` skill completion
- PWA, can be added to a phone's home screen

## macOS installer

Download `install.sh` from the latest release, run `sh install.sh`, then open `http://127.0.0.1:8004`. The installer includes Node. Sign in only to the providers you use. **Back up before upgrading.** The first v0.2.0 startup removes legacy Steward sessions, briefings and their attachments. [Download the release](https://github.com/vapao/MinDeck/releases/latest) · [Installation and upgrade details (Chinese)](docs/installer.md)

## Source requirements

| Item | Details |
|---|---|
| OS | **macOS**. The core server will probably run on Linux but is untested; the launchd service script requires macOS, and the Services feature needs `/bin/zsh` |
| Node | ≥ 24 (uses the built-in `node:sqlite`) |
| pnpm | 11 |
| Claude (optional) | Sign in to Claude Code as the user running the Hub. The pinned SDK supplies the executable. `ANTHROPIC_API_KEY` is not used |
| Codex (optional) | Sign in to Codex as the user running the Hub. MinDeck uses its pinned launcher and platform package |
| DeepSeek (optional) | API key entered in Settings |
| Gemini / Claude (AGY) (optional) | Install Antigravity CLI and run `agy acp --login` with the macOS account that runs the Hub |
| Remote access (optional) | [Tailscale](https://tailscale.com/), for HTTPS access from other devices |

MinDeck drives Claude Code and Codex with your own local login. It is meant for personal self-hosting; make sure your use complies with Anthropic's and OpenAI's terms.

## Run from source

```sh
git clone https://github.com/vapao/MinDeck.git mindeck && cd mindeck
pnpm install
pnpm build      # builds the web app; the Hub serves it directly
pnpm start      # starts the Hub on http://127.0.0.1:8004
```

Open http://127.0.0.1:8004. On first start the repository's own directory is added as a project; add more on the Projects page (**only directories inside your home folder can be added**).

### Environment variables

| Variable | Default | |
|---|---|---|
| `MINDECK_PORT` | `8004` | Hub port, bound to 127.0.0.1 only |
| `MINDECK_DB` | `data/mindeck.db` | SQLite database |
| `MINDECK_UPLOADS` | `data/uploads` | Attachments |
| `MINDECK_WEB_DIST` | `apps/web/dist` | Built web app; if missing, only the API is served |

All data lives under `data/` (gitignored).

### Run as a service (macOS)

```sh
scripts/launchd.sh install     # build and register with launchd: starts at login, restarts on crash
scripts/launchd.sh update      # rebuild and restart after pulling new code
scripts/launchd.sh status | logs | restart | uninstall
```

launchd does not read `~/.zshrc`. `install` copies the proxy variables (`http_proxy` and friends) from your current shell into the plist. If you need a proxy to reach Anthropic / OpenAI, set it in the shell before installing, and re-run `install` whenever it changes.

Agents only run while the Mac is awake. On a laptop that sleeps with the lid closed, running sessions and scheduled tasks pause too; for round-the-clock use, run MinDeck on an always-on Mac such as a Mac mini.

### Access from other devices (optional)

Skip this if you only use MinDeck on the Mac it runs on. The Hub only listens on localhost. Use Tailscale Serve to expose it over HTTPS inside your tailnet (PWA features such as adding to the home screen require HTTPS):

```sh
tailscale serve --bg --https=8450 8004
```

Then open `https://<machine>.<tailnet>.ts.net:8450` from any device in the tailnet.

## Security model (please read)

MinDeck has **no login or authentication**. Access control relies entirely on listening on 127.0.0.1 and exposing it only on a trusted private network such as Tailscale. Anyone who can open the page can:

- start agents in any project inside your home folder, including in bypass mode (commands run without approval)
- run arbitrary shell commands through the Services feature
- read and write files in your projects
- read saved secrets and the DeepSeek API key

Secrets and the DeepSeek API key are stored unencrypted in `data/mindeck.db`; anyone who can read that file can read them.

**Do not** put it behind a public reverse proxy, bind it to `0.0.0.0`, or expose it with Tailscale Funnel.

## Development

```sh
pnpm dev:server          # Hub (tsx watch), port 8004 by default
pnpm dev:web             # Vite on 5180, proxies to MINDECK_PORT (default 8004)
pnpm codex:schema        # generates Codex protocol types; required before typecheck (uses the pinned Codex launcher)
pnpm typecheck
pnpm --filter @mindeck/server test
```

If a Hub is already running as a service, develop on another port and give both sides the same value: `MINDECK_PORT=8024 pnpm dev:server` and `MINDECK_PORT=8024 pnpm dev:web`.

Design and implementation docs in `docs/` are in Chinese: `features.md` covers each feature's behavior and limits, `remote_agent_hub_technical_plan.md` the architecture and protocol. Conventions for AI coding assistants are in `AGENTS.md`.

### Project uploads and terminal

In a desktop session or project Room, open **Files** to upload files or drop a folder onto its destination. Each file can be up to 256 MiB. Choose **Replace** or **Skip** when a name already exists.

The terminal button in Projects, a session, or a project Room opens a login shell on the Hub Mac in that project's directory. Hide the panel to leave a command running. Reopen it to see recent output, or use **Close shell** to end the session. The shell runs with the Hub user's permissions.

## License

[MIT](LICENSE)
