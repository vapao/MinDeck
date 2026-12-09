# MinDeck

[English](README.md) | 简体中文

自托管的 Claude Code / Codex / DeepSeek / Gemini / Claude (AGY) 控制台。装在你的 Mac 上，在浏览器里使用：发消息、传截图、看流式输出、处理审批；Agent 可以按定时任务自己干活，有需要你决定或想汇报的事情会进 Inbox。

一台 Mac 就够用。配上 Tailscale 还可以从手机或另一台电脑访问，比如让 Agent 跑在常开的 Mac mini 上，在笔记本上操作。

单用户自用，不是 SaaS，也没有账号体系。

![项目 Room 中的多模型讨论、并行话题与派工回执](docs/images/room.zh-CN.png)

![会话记录与项目文件](docs/images/session.zh-CN.png)

<p>
  <img src="docs/images/approval.zh-CN.png" alt="审批卡" width="74%">
  <img src="docs/images/mobile.zh-CN.png" alt="手机上的审批卡" width="21%">
</p>

## 功能

- 五个 Provider 共用会话界面。空会话可切换 Provider，发送第一条消息后固定。
- 在 Global 汇集不同模型的意见，在项目 Room 由 Lead 派工探查、执行或独立只读审核。审批与结果回到原话题。可并行讨论多个话题，也可从已完成的回复处分叉。
- 在 Settings → Skills 维护跨模型技能库，用 `$name` 在会话或 Room 中调用，也可随任务交给执行者。
- 配置 MiniMax 后，可按摘要或全文朗读已完成的回复。
- 每条聊天消息最多附 5 个文件，每个上限 50 MiB。桌面 Files 支持上传项目文件，每个上限 256 MiB。停靠终端在项目目录运行，收起后命令继续执行。
- 审批卡、提问卡；权限模式默认逐项审批，可按会话改为 bypass
- Inbox：Agent 通过 MCP 工具 `ask_user` / `report_to_user` / `wake_later` / `add_todo` 提问、汇报、预约唤醒、记待办。到期未完成待办进入 Inbox
- 定时任务（Automations）、轻量待办
- 改动侧栏（Git diff、单文件回退）、文件预览与编辑、`@` 文件 / `#` 会话 / `$` skill 补全
- PWA，手机可添加到主屏幕

## macOS 安装版

下载最新 Release 的 `install.sh`，在终端运行 `sh install.sh`，再打开 `http://127.0.0.1:8004`。安装版自带 Node，按需登录所用 Provider。**旧版用户请先备份数据。** v0.2.0 首次启动会清理旧 Steward 会话、简报及附件。[下载发布版](https://github.com/vapao/MinDeck/releases/latest) · [安装与升级说明](docs/installer.md)

## 源码运行要求

| 项 | 说明 |
|---|---|
| 系统 | **macOS**。核心服务在 Linux 上大概率能跑，但未验证；常驻脚本（launchd）只支持 macOS，Services 功能依赖 `/bin/zsh` |
| Node | ≥ 24（使用内置 `node:sqlite`） |
| pnpm | 11 |
| Claude（可选） | 使用 Hub 用户的 Claude Code 登录。可执行文件由锁定的 SDK 提供。不使用 `ANTHROPIC_API_KEY` |
| Codex（可选） | 使用 Hub 用户的 Codex 登录。项目锁定启动器与平台包版本 |
| DeepSeek（可选） | 在设置页填 API Key |
| Gemini / Claude (AGY)（可选） | 安装 Antigravity CLI，在运行 Hub 的用户下执行 `agy acp --login` 登录 Google 账号 |
| 远程访问（可选） | [Tailscale](https://tailscale.com/)，用于从其他设备通过 HTTPS 访问 |

MinDeck 使用你本机自己的登录来驱动 Claude Code 和 Codex，仅面向个人自托管；请自行确认你的用法符合 Anthropic 与 OpenAI 的服务条款。

## 从源码启动

```sh
git clone https://github.com/vapao/MinDeck.git mindeck && cd mindeck
pnpm install
pnpm build      # 构建前端，Hub 会直接托管产物
pnpm start      # 启动 Hub，默认 http://127.0.0.1:8004
```

打开 http://127.0.0.1:8004 。首次启动会把仓库所在目录加为项目，之后可在 Projects 页添加其他目录（**只能添加家目录内的目录**）。

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `MINDECK_PORT` | `8004` | Hub 端口，只监听 127.0.0.1 |
| `MINDECK_DB` | `data/mindeck.db` | SQLite 数据库 |
| `MINDECK_UPLOADS` | `data/uploads` | 附件目录 |
| `MINDECK_WEB_DIST` | `apps/web/dist` | 前端构建产物；不存在时只提供 API |

数据都在 `data/` 下（已 gitignore）。

### 常驻运行（macOS）

```sh
scripts/launchd.sh install     # 构建并注册 launchd，开机自启、崩溃自动拉起
scripts/launchd.sh update      # 拉新代码后重新构建并重启
scripts/launchd.sh status | logs | restart | uninstall
```

launchd 不读 `~/.zshrc`。`install` 会把当前 shell 的代理变量（`http_proxy` 等）写进 plist；需要代理才能访问 Anthropic / OpenAI 时，先在 shell 里设好再 install，改了代理要重新 install。

Agent 只在 Mac 醒着时运行。笔记本合盖休眠后，进行中的会话和定时任务也会暂停；需要全天候运行的话，装在常开的 Mac（比如 Mac mini）上。

### 从其他设备访问（可选）

只在运行 MinDeck 的这台 Mac 上使用的话可以跳过。Hub 只监听本机。推荐用 Tailscale Serve 在 tailnet 内提供 HTTPS（手机添加到主屏幕等 PWA 功能需要 HTTPS）：

```sh
tailscale serve --bg --https=8450 8004
```

然后在 tailnet 内的设备打开 `https://<机器名>.<tailnet>.ts.net:8450`。

## 安全模型（请务必读）

MinDeck **没有登录和鉴权**，访问控制完全依赖"只监听 127.0.0.1 + 只在可信私有网络（如 Tailscale）中暴露"。能打开页面的人就能：

- 在你的家目录内任意项目启动 Agent，包括 bypass 模式（无审批执行命令）
- 通过 Services 功能执行任意 shell 命令
- 读写项目内文件
- 读取已保存的密钥和 DeepSeek API Key

密钥和 DeepSeek API Key 以明文存放在 `data/mindeck.db`，能读到这个文件的人就能拿到它们。

**不要**把它反向代理到公网，不要改成监听 `0.0.0.0`，也不要用 Tailscale Funnel。

## 开发

```sh
pnpm dev:server          # Hub（tsx watch），默认 8004
pnpm dev:web             # Vite 5180，代理到 MINDECK_PORT（默认 8004）
pnpm codex:schema        # 生成 Codex 协议类型，typecheck 前需要（使用项目锁定的 Codex）
pnpm typecheck
pnpm --filter @mindeck/server test
```

本机已有常驻 Hub 时，开发用别的端口，并让前后端一致：`MINDECK_PORT=8024 pnpm dev:server` 与 `MINDECK_PORT=8024 pnpm dev:web`。

设计与实现文档（中文）在 `docs/`：`features.md` 是各功能的行为与边界，`remote_agent_hub_technical_plan.md` 是架构与协议。AI 编码助手的约定见 `AGENTS.md`。

### 项目上传与终端

在桌面会话或项目 Room 的 **Files** 中选择多个文件，也可以把文件夹拖到目标目录。每个文件上限为 256 MiB。同名时选择 **Replace** 覆盖或 **Skip** 跳过。

Projects、会话和项目 Room 的终端按钮会在 Hub 的项目目录中启动登录 shell，使用 Hub 账户权限执行命令。收起面板后命令继续运行，再次打开可接着查看近期输出。点 **Close shell** 结束会话。

## License

[MIT](LICENSE)
