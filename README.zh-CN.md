# MinDeck

[English](README.md) | 简体中文

自托管的 Claude Code / Codex / DeepSeek / Gemini 控制台。装在你的 Mac 上，在浏览器里使用：发消息、传截图、看流式输出、处理审批；Agent 可以按定时任务自己干活，有需要你决定或想汇报的事情会进 Inbox。

一台 Mac 就够用。配上 Tailscale 还可以从手机或另一台电脑访问，比如让 Agent 跑在常开的 Mac mini 上，在笔记本上操作。

单用户自用，不是 SaaS，也没有账号体系。

![会话页：工具步骤与 Changes 面板](docs/images/session.zh-CN.png)

<p>
  <img src="docs/images/approval.zh-CN.png" alt="审批卡" width="74%">
  <img src="docs/images/mobile.zh-CN.png" alt="手机上的审批卡" width="21%">
</p>

## 功能

- 多会话并行，Claude / Codex / DeepSeek / Gemini 统一界面，会话中途可切换 Provider
- 审批卡、提问卡；权限模式默认逐项审批，可按会话改为 bypass
- Inbox：Agent 通过 MCP 工具 `ask_user` / `report_to_user` / `wake_later` / `add_todo` 提问、汇报、预约唤醒、记待办。到期未完成待办进入 Inbox
- 定时任务（Automations）、轻量待办
- 改动侧栏（Git diff、单文件回退）、文件预览与编辑、`@` 文件 / `#` 会话 / `$` skill 补全
- PWA，手机可添加到主屏幕

## 运行要求

| 项 | 说明 |
|---|---|
| 系统 | **macOS**。核心服务在 Linux 上大概率能跑，但未验证；常驻脚本（launchd）、Finder / iTerm2 联动只支持 macOS，Services 功能依赖 `/bin/zsh` |
| Node | ≥ 24（使用内置 `node:sqlite`） |
| pnpm | 11 |
| Claude | 本机已登录 Claude Code（`claude` 登录一次即可，SDK 自带可执行文件）。不使用 `ANTHROPIC_API_KEY` |
| Codex（可选） | `codex` CLI 在 PATH 中并已登录 |
| DeepSeek（可选） | 在设置页填 API Key |
| Gemini（可选） | 安装 Antigravity CLI，在运行 Hub 的用户下执行 `agy acp --login` 登录 Google 账号 |
| 远程访问（可选） | [Tailscale](https://tailscale.com/)，用于从其他设备通过 HTTPS 访问 |

MinDeck 使用你本机自己的登录来驱动 Claude Code 和 Codex，仅面向个人自托管；请自行确认你的用法符合 Anthropic 与 OpenAI 的服务条款。

## 快速开始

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
pnpm codex:schema        # 生成 Codex 协议类型，typecheck 前需要（依赖本机 codex）
pnpm typecheck
pnpm --filter @mindeck/server test
```

本机已有常驻 Hub 时，开发用别的端口，并让前后端一致：`MINDECK_PORT=8024 pnpm dev:server` 与 `MINDECK_PORT=8024 pnpm dev:web`。

设计与实现文档（中文）在 `docs/`：`features.md` 是各功能的行为与边界，`remote_agent_hub_technical_plan.md` 是架构与协议。AI 编码助手的约定见 `AGENTS.md`。

### Finder / iTerm2 联动（可选）

适用于在另一台 Mac 上使用 MinDeck 的情况。在 Settings → Finder & Terminal 点击 **Copy install command**，将命令粘贴到**使用浏览器的那台 Mac** 的终端执行。它会自动识别芯片、下载并校验已编译助手，安装到 `~/Applications/MinDeck Finder.app`；无需下载源码或安装 Xcode，重复执行即可更新，也不会安装 Hub。

先在这台 Mac 挂载共享目录，再在设置页填写 Hub 目录到本机挂载目录的映射、SSH 主机名。保存后点击 **Test Finder / Test SSH**，在 Finder / iTerm2 中确认结果；远程 SSH 需要本机已安装 iTerm2。之后可以在会话里一键打开项目目录或 SSH 到项目。

开发者也可在浏览器所在 Mac 运行 `bash scripts/install-finder-helper.sh` 从源码安装（需要 Xcode Command Line Tools）。

## License

[MIT](LICENSE)
