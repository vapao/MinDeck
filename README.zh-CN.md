# MinDeck

[English](README.md) | 简体中文

MinDeck 是一个装在 Mac 上的本地 Web 控制台，用来统一使用 **Claude Code、Codex、Gemini、Claude (AGY) 和 DeepSeek**。

你可以在浏览器里同时跑多个会话、看代码改动、点审批、用终端；也能把几个模型拉到一个讨论室里先商量方案，再直接派活查代码、改代码和做审核。配置远程访问后，也可以用手机或另一台电脑继续处理会话。

单人自用，没有账号体系，数据留在本地，直接复用你本机已有的登录。

![MinDeck 多项目并行演示。在项目讨论室里，Codex 派工实现满 50 美元免运费，Gemini 独立审核。用户查看代码差异，在终端提交并上线，再用手机回到原话题核对运费。](docs/images/mindeck-tour.zh-CN.webp)

*界面文字仅为本次演示译成中文。模型回复、提交和上线均为模拟。使用手机前需配置远程访问。[查看 Room 静态截图](docs/images/room.zh-CN.png)*

## 安装（macOS）

```sh
curl -fsSL https://github.com/vapao/MinDeck/releases/latest/download/install.sh | sh
```

装好后在浏览器打开 `http://127.0.0.1:8004`。

安装包自带 Node。模型按需使用：本机已登录 Claude Code、Codex、AGY，或在设置里填一个 DeepSeek API Key，有其中任意一个就能直接用。更多安装和登录细节见 [发布页](https://github.com/vapao/MinDeck/releases/latest) 与 [安装说明](docs/installer.md)。

## 主要用法

### 多模型讨论与派工

做复杂改动时，不用在几个工具之间来回复制粘贴。

在全局讨论或项目 Room 里，你可以同时问多个模型，支持多个话题并行，也能从某条回复分叉出新讨论。思路定下来后，由主控模型直接派工去只读调查、修改代码或做独立审核，过程中的审批和最终结果都会回到原话题。

### 会话、代码改动与终端

![会话记录、项目文件与停靠终端](docs/images/session.zh-CN.png)

- **代码与文件**：在侧栏直接看 Git Diff、按单文件回退，或预览、编辑项目文件。
- **上传与终端**：聊天支持附带截图和文件；桌面端支持在 Files 里拖拽上传项目文件，并内置项目目录终端（收起面板后命令继续运行）。
- **技能与补全**：在 `Settings → Skills` 维护跨模型技能，输入 `$技能名`、`@文件`、`#会话` 即可快速引用。

### 远程审批与后台任务

<p>
  <img src="docs/images/approval.zh-CN.png" alt="桌面端审批卡" width="74%">
  <img src="docs/images/mobile.zh-CN.png" alt="手机端审批卡" width="21%">
</p>

- **逐项审批**：文件修改和命令执行默认弹出审批卡确认，也可以按单个会话切换为自动放行（bypass）。
- **手机端**：支持作为 PWA 添加到手机主屏幕，出门时也能看输出、发截图、点审批。
- **定时任务、Inbox 与朗读**：可以设定时任务让 Agent 后台执行，需要你确认或汇报的事会进 Inbox；配置 MiniMax 后支持按摘要或全文朗读长回复。

## 从手机或其他电脑访问（可选）

Hub 默认只监听回环地址 `127.0.0.1:8004`。远程访问时，使用 HTTPS 反向代理，对每个 HTTP 请求和 WebSocket 握手鉴权，并保留原始 `Host` 头（含端口）。

> Agent 只在 Mac 唤醒时运行；需要全天候运行会话或定时任务时，建议装在常开的 Mac 上。

## 安全说明

MinDeck **没有内置登录或鉴权**。Host 白名单不能替代鉴权。能打开页面的人就能在你家目录的项目中启动 Agent、运行终端命令、读写文件，以及读取保存的密钥。

- 禁止将 Hub 或 Vite 直接暴露到公网。远程访问只允许自己的账号或受信设备。
- MinDeck 使用你本机自己的登录驱动 Claude Code 和 Codex，仅面向个人自托管；请自行确认符合相应服务条款。

## 从源码运行与开发

<details>
<summary>展开查看源码要求、启动命令、launchd 常驻与开发说明</summary>

### 运行要求

| 项 | 说明 |
|---|---|
| 系统 | **macOS**（launchd 脚本仅支持 macOS，Services 功能依赖 `/bin/zsh`） |
| Node / pnpm | Node ≥ 24（使用内置 `node:sqlite`）、pnpm 11 |
| Claude（可选） | 本机已登录 Claude Code（使用锁定的 SDK，不依赖 `ANTHROPIC_API_KEY`） |
| Codex（可选） | 本机已登录 Codex（使用项目锁定的启动器与平台包） |
| DeepSeek（可选） | 在设置页填写 API Key |
| Gemini / Claude (AGY)（可选） | 安装 Antigravity CLI 并执行 `agy acp --login` 登录 |

### 启动

```sh
git clone https://github.com/vapao/MinDeck.git mindeck && cd mindeck
pnpm install
pnpm build      # 构建前端，Hub 直接托管产物
pnpm start      # 启动 Hub，默认 http://127.0.0.1:8004
```

首次启动会把当前仓库加为项目，之后可在 Projects 页添加家目录内的其他目录。运行数据存放在 `data/`（已 gitignore）。

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `MINDECK_PORT` | `8004` | Hub 端口，只监听 `127.0.0.1` |
| `MINDECK_DB` | `data/mindeck.db` | SQLite 数据库路径 |
| `MINDECK_UPLOADS` | `data/uploads` | 附件目录 |
| `MINDECK_WEB_DIST` | `apps/web/dist` | 前端构建产物目录 |

### 常驻运行（macOS launchd）

```sh
scripts/launchd.sh install     # 构建并注册 launchd（开机自启、崩溃拉起）
scripts/launchd.sh update      # 拉取代码后重新构建并重启
scripts/launchd.sh status | logs | restart | uninstall
```

`launchd` 不读 `~/.zshrc`，`install` 会把当前 shell 的代理环境变量写入 plist；改了代理需重新执行 `install`。

### 本地开发

```sh
pnpm dev:server          # Hub（tsx watch），默认 8004
pnpm dev:web             # Vite 5180，代理到 MINDECK_PORT
pnpm codex:schema        # 生成 Codex 协议类型（typecheck 前需运行）
pnpm typecheck
pnpm --filter @mindeck/server test
```

本机已有常驻 Hub 时，可给前后端同时设置 `MINDECK_PORT=8024` 避免端口冲突。

通过鉴权代理访问 Vite 时，在 Git 忽略的 `apps/web/.env.local` 中设置 `MINDECK_ALLOWED_HOST=dev.example.com`，然后重启 Vite。只填写一个自己控制的完整域名，不含协议、端口、路径或通配符。未设置或值无效时，开发和预览均保留 Vite 默认的 Host 限制。

详细设计文档见 [`docs/features.md`](docs/features.md)、[`docs/remote_agent_hub_technical_plan.md`](docs/remote_agent_hub_technical_plan.md) 和 [`AGENTS.md`](AGENTS.md)。

</details>

## License

[MIT](LICENSE)
