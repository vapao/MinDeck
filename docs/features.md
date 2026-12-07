# 功能规格

按垂直切片实现，每片端到端可用。本文只记已定的行为、边界与未做项；验收过程见 git 历史。

## 切片 1–6：核心

1. shared 契约；ClaudeProvider（Streaming Input + normalizer）、`node:sqlite` sessions / events、`POST /sessions`、`POST /sessions/:id/messages`、WS subscribe + seq 重放；单会话页。
2. `pending_requests` 表；canUseTool → approval / user_input 事件；`POST /pending/:id/resolve` 原子 resolve + 广播；审批卡、提问卡、"已在别处处理"态。
3. 聊天输入框支持选择、粘贴或拖入任意文件，每条消息最多 5 个附件，每个最多 50 MiB。可只发文件。PNG、JPEG、WebP、GIF 作为原生图片发送，其余文件由 Hub 在发给 Agent 的正文末尾附上文件名、类型、大小和本机路径。新消息和运行中追加使用同一规则，聊天记录只显示用户原文与附件。点击文件芯片可只读预览和下载。
4. workspace allowlist、会话列表、interrupt、Hub 重启后 resume、额度条。（追加指令已改为插入当前轮，见 AGENTS.md 规则 9。）
5. Codex Provider：app-server stdio adapter 映射到同一套事件；审批 / requestUserInput / localImage。
6. Tailscale Serve、launchd、PWA manifest、移动端、断线重连。

Session 首屏显示最近 40 条对话及轮次、工作流事件。上翻可继续加载，每页 40 条。进行中的轮次额外完整恢复工具进度，跨轮等待的审批和问答由快照补齐。断线后从服务端上次扫描到的 seq 继续。

桌面安装的 PWA 支持 Window Controls Overlay：会话栏并入系统标题栏，避开窗口控件与 Chrome 菜单，空白处可拖动，按钮可点击。非会话页保留拖动区域；窄窗口预留系统标题栏。普通浏览器、手机与关闭覆盖模式时保持原布局。

## 切片 7：易用性

输入框草稿（localStorage 按会话）；用户消息 hover 出现 Copy（触屏常显）；每轮落款（Completed / Stopped）右侧有 Copy，复制这轮最后一段回复的原文 Markdown，便于转贴给其他会话（中间过程段落不单独提供复制）；「新开一轮」（同 cwd / provider 新建会话，等价 `/clear`，弹窗可选删除旧会话）；会话通知；头部显示当前模型。

- 发送收到成功回执后才清空输入框和附件；请求期间锁定编辑及重复发送，发送按钮显示 loading 转圈（减少动态效果偏好下不旋转）。发送失败保留原文、文字草稿和当前页面的已上传附件，错误在输入框上方完整显示，用户手动重试。文字草稿刷新后仍在；附件仍沿用当前页面内存保存，不跨刷新恢复。不自动重发、不新增服务端去重协议；回执丢失时可先核对聊天记录再重试。

- 站内提醒和浏览器系统通知共用 presence WebSocket 的 `notice`。Hub 在事件发生时广播，已连接页面也能收到短轮次的结果。会话列表和侧栏角标继续独立刷新。
- 页面可见且窗口有焦点时，当前 Room、当前普通会话或已打开的目标详情静默。其他提醒显示在右下角，同一 Room、普通会话或 Inbox 条目按 `key` 替换。点击打开通知的 `path` 并收起提醒，也可以手动关闭。进入目标页会移除对应提醒。站内提醒无需系统通知权限。
- 页面在后台且已授权时，通过浏览器 `Notification` 展示相同事件，包括当前打开的 Room 或会话。广播正文保留 Markdown 链接标签、去除常见标记，超过 120 字符时截短并以省略号结尾。站内卡片正文最多显示三行，系统通知以 `key` 为 `tag`，替换时仍请求横幅提醒。点击后聚焦窗口并打开目标页，回到前台会撤掉本页弹出的系统通知。关闭页面后由手机推送规则决定是否提醒。
- macOS 上即使从"添加到程序坞"的独立窗口打开，系统通知也以 Google Chrome 名义发出：系统设置 → 通知里 Chrome 关着会全部静默丢弃（MinDeck 那一项开着没用）；第二行网址是 Chrome 强制显示的来源，去不掉。

## 切片 8：项目与设置

`workspaces` 表 + 目录浏览（限家目录内，弹窗内选）添加、别名、移除，源码运行首次启动种入本仓库；安装版初始为空，由用户添加项目（见 `installer.md`）。添加成功直接弹出新建会话并选中该项目；项目行可新建会话，桌面另有项目终端。新建会话是全局弹窗（不占路由）：项目页、侧栏分组头 hover 的 `+`、侧栏 New session（带上当前会话的项目）都可打开并预选项目，没带时用上次新建所选；项目选择框可按别名 / 路径搜索。设置页：各 Provider 默认模型与 effort，创建会话时传给 Provider，靠 init 回包校验。

Settings → Features 顶部可分别编辑两项多行指令。停止输入或离开输入框时自动保存，清空后同样生效。设置页按修改字段保存，在另一标签页修改角色配置后仍可独立保存指令。

- **Session Instructions** 用于所有 Provider 的工程会话。普通会话、Automation、Room execute / scout / review、普通会话 Review 与 Agent 派生的项目子会话在创建时保存快照。修改或清空只影响之后创建的会话，恢复、切换 Provider、分叉和回退沿用原快照。升级后自动沿用旧的 `globalInstructions`，下次保存设置时写入 `sessionInstructions`。已有会话的指令快照保留。
- **Room Instructions** 为项目 Room的 Lead 和参谋提供跨项目个人背景，约定讨论与派工风格。成员冷启动时收到当前指令，活跃成员在修改后的下一次发言收到完整新指令，仅曾收到非空指令的原生会话在清空后收到一次提示，重启后也按投递记录判断。盲评会话排除两项自定义指令。

Claude / DeepSeek 把快照追加到现有 Markdown 文件展示规则之后；Codex 使用原生 developerInstructions；Gemini / AGY-Claude 使用 ACP 的 systemPrompt.append。配置非空时，缺少该能力的 Antigravity CLI 会提示升级。

Codex 模型目录手工维护。2026-11-18 升至依赖 `0.169.1`，新增 `gpt-6.2-astra` / `gpt-6.2-sol`，两者均提供 low / medium / high / xhigh / max / ultra；可选模型仅保留 6.2 Astra / 6.2 Sol / 6 Luna；启动时把默认设置和定时任务中的 Codex 旧 Astra / Sol 分别迁移为 6.2 Astra / Sol（含 6.1 Sol），保留原思考等级与权限，已有会话保存的模型不迁移。已通过真实 Provider 验证两个 6.2 模型的流式回复、重启 app-server 后恢复上下文、shell 审批与执行；档位来自该版本 `model/list`，未逐档进行真实调用。

## 切片 9：删除会话

只允许 idle / error（否则 409）。级联删 events / pending_requests / attachments 及 `data/uploads/<id>/`；Provider 原生记录（`~/.claude/projects`、Codex thread）不动。

有子会话（按 `parent_id` 递归，含孙会话、子会话的分叉，不分 Active / Inactive）时，确认框选「Delete with N sub-sessions」（主按钮，`DELETE ?descendants=true`）或「Delete this only」（子会话留作独立会话）；× / Esc 取消。整棵树先整体检查，任一会话 running / waiting_user 即 409 并列出标题，一个都不删。

发送按钮旁「新开一轮」选择「Delete and start fresh」时，连同原会话的全部子会话递归删除，确认框明确包含 Inactive 子会话及全部历史；选择「Keep and start fresh」则全部保留。先创建并进入新会话，再尝试删除旧会话树；任一旧会话仍在运行或等待用户时，保留整棵树并提示删除失败，新会话照常保留。

删除当前会话后，手机布局（< 1024px）返回会话列表；桌面优先进入同项目最近活跃的 Active 会话，其次任意 Active 会话，没有其他会话才回首页。在别处删除当前会话时也遵循此规则。

## 切片 10：改动侧栏（桌面）

cwd 内查看 Git 改动和文件；`turn.completed` 与写类工具完成后节流刷新。diff 由服务端返回 HEAD 与工作区两份全文（HEAD 中没有时原文为空，已删除时现文为空；二进制或任一侧超过 512 KiB 时只提示），点击列表中的文件打开预览弹窗，工作区中可预览的图片默认显示当前图像，其余默认显示 diff，标题栏可切换 File / Diff；diff 用 `@codemirror/merge` 的单栏合并视图渲染，带语法高亮、行内改动标记，未改动区域折叠。重命名文件按新路径显示为整份新增。cwd 不是仓库时向下找两级子仓库合并展示，没有仓库时显示提示；cwd 是仓库子目录时只列该目录内的改动。

Changes 的 diff 视图和图片预览底部均提供 `Discard changes`；列表不显示回退按钮，必须通过确认弹窗。基准为当前分支最近一次提交（HEAD），同时还原工作区和暂存区：修改恢复原内容，删除恢复文件，新增（含未跟踪、已暂存及尚无首次提交的仓库）删除文件并移出暂存区。这会丢弃该文件所有未提交改动，包括本会话开始前的修改；不提供撤销，也不是回退某一轮 Agent。成功后关闭弹窗，刷新改动列表、目录树和文件预览。弹窗打开期间列表可能刷新，丢弃时按路径取最新 Git 状态；不可丢弃或有活跃任务时提示原因。

只支持单文件；重命名 / 复制、合并冲突、子模块禁用。接口重新读取 Git 状态，HEAD 或恢复 / 删除动作与确认时不同则拒绝；路径限 cwd 内，不沿父目录符号链接、不接受目录或 `.git` 路径，文件名按字面匹配。叶子符号链接只操作链接本身。同仓库或覆盖该仓库的工作区有 running / waiting_user 会话或 Agent 后台任务时禁用；回退期间阻止相关会话新一轮和并发回退。外部编辑器、终端进程不受 Hub 锁保护。

## 切片 11：`@` 文件引用

`GET /api/sessions/:id/entries?q=`：相对 cwd，`~` 展开为家目录；直接子项在前、深层匹配在后，目录以 `/` 结尾可继续敲；cwd 内递归限 4 层 / 3000 项 / 1.5s，`~` 下只列直接子项。弹层支持上下键 / Enter / Tab / Escape。路径含空格时插入 `@"a b/c.md"`（选目录时引号不闭合，可继续往里补全），着色与补全都识别引号形式。

**未做**：会话中切模型（Codex 按轮传 model / effort 简单；Claude 只有 `setModel()`，effort 需 resume 重开）。

## `#` 会话引用

- 输入框在行首或空白后输入 `#` 补全其他会话，支持按标题、项目、Provider 或 ID 搜索；当前项目优先，组内沿用最近更新排序，包含 Inactive 会话。候选显示标题、项目、Provider 和短 ID。
- 上下键选择，Enter / Tab 插入，Escape 关闭；`@` 仍只补全文件，`$` 仍只补全 skill。
- 插入 `#[标题](session:ID)` 纯文本引用，草稿与消息保留完整 ID；消息气泡显示可点击的 `#标题`。仅传引用，不自动注入历史，Agent 按需调用 `get_session` 读取；标题变化不影响 ID 定位。

## 切片 12：Active / Inactive

`sessions.archived_at`、`PATCH /api/sessions/:id { archived }`（running / waiting_user 409；给归档会话发消息自动取消归档）。侧栏两个页签共用分组列表：分组按组内最近活动排、可折叠（localStorage），折叠后仍露出 running / waiting_user 会话。Active 行 hover 可移到 Inactive / 永久删除（仅桌面、idle / error）；Inactive 行 hover 可移回 / 永久删除。会话页头部固定为「删除」；「新开一轮」在发送按钮左侧。图标 `EyeOff` / `Eye`。

**未做**：侧栏过滤框。

## 切片 13：空会话换 Provider / 模型

`PATCH /api/sessions/:id { provider | model | effort }`，只允许无事件、Provider 未启动的会话（否则 409，不做中途切换）。换 provider 时 model / effort 重置为新 Provider 默认、permissionMode 保留；effort 不被新模型支持时重置为默认。新建会话页沿用上次的 Provider（`localStorage newSession:provider`）。

## 切片 14：项目服务

`workspace_services` 表（名称、命令、相对项目根的子目录、展示用链接）；桌面右侧 Services 页签增删改、起停、看日志，侧栏分组头与页签有运行点。

- 进程 `/bin/zsh -lc <cmd>` detached 自成进程组，输出写 `data/logs/services/<id>.log`，**与 Hub 解耦**：Hub 重启后按库里 pid + `ps lstart` 接管（组长退出但组内仍有进程也算运行）。
- 停止向整个进程组 SIGTERM，5s 后 SIGKILL。只区分运行 / 停止。
- 日志用不透明 cursor（inode:偏移）增量读，重启后 reset。
- 运行中的服务不能删、所在项目不能移除（409）；移除项目连同服务配置一起删。
- **风险**：能连 Hub 的设备都能执行任意命令，等同 bypass。
- **未做**：自动 `tailscale serve` 映射、健康检查 / 自动重启、环境变量编辑、启动顺序。

## 空闲后更新 Hub

- `scripts/launchd.sh update-when-idle`：先确认 launchd 服务已加载，再启动独立的一次性后台进程，立即返回 PID 和日志路径，不占用 Agent 会话等待。日志追加到 `data/logs/update-when-idle.log`，等待期间可用 `kill <PID>` 取消。
- 每 2 秒读取本机 `/api/sessions`（端口沿用 `MINDECK_PORT`，默认 8004），只有所有会话均为 idle / error 且没有后台任务才构建；running / waiting_user 和后台任务都阻止更新。构建后再次等空闲，再调用现有 `restart`。
- 构建前和重启前都无限等待空闲。连接拒绝、连接重置、套接字断开或请求超时仍限时重试，连续 60 秒无法重连即记失败。HTTP / 数据错误和构建失败也会记录阶段与原因。
- 同时最多一个更新进程。重复调用以退出码 0 返回现有 PID、日志路径和取消命令。构建前的请求共用下一次构建；构建中或构建后等空闲时收到请求，会标记需要重编，再次等空闲并构建，最后统一重启。若请求到达时已进入重启阶段，该进程会在新 Hub 就绪后再走一轮。机器重启后需重新安排更新。
- 后台任务将阶段与待构建标记 `buildPending` 原子写入 `data/update-status.json`，`GET /api/update-status` 返回最近一次更新及本次 Hub 的实例 ID；重启后最多等待 60 秒，确认新实例可访问才记成功。失败、取消或后台进程意外停止都会显示失败。
- 顶部独立更新通知每 5 秒查询更新状态，显示等待 / 构建 / 重启 / 成功 / 失败和时间；不会自动消失，关闭只针对本次更新的当前阶段，后续结果仍会出现。关闭浏览器后重开仍可查看未关闭的最近结果；成功提供 Refresh 按钮，不主动刷新页面。状态文件与 SQLite 位于同目录，日志仍在项目 `data/logs/`。
- 保留 `update` 的立即构建并重启行为（不生成上述通知）。空闲轮询不锁住新消息，最终检查与重启之间仍有短暂竞争窗口，不提供严格的无中断升级保证。

## 切片 15：会话编排 MCP

`POST /mcp` 无状态 Streamable HTTP（`src/mcp.ts`）：`list_workspaces` / `list_sessions` / `create_session(provider, prompt, workspace?)` / `get_session(id, afterSeq?, beforeSeq?, waitSec?)`（最多 40 条；`waitSec` ≤ 600）/ `send_message` / `interrupt` / `move_session(id, parent?)`。

- **读取范围**：`get_session` 的记录只含用户消息、助手回复、错误和中断，不含工具调用；筛选后取最近 40 条，超过时标记 `truncated`。`role: user` 的消息同时返回已保存的 `source`，区分用户、其他会话与系统；旧消息缺少来源时不推断为用户输入。另外返回当前状态和待处理的审批 / 问题；`nextSeq` 用于后续增量读取。
- **只给 Hub 拉起的会话用**：按会话注入（Claude `mcpServers`、Codex thread `config.mcp_servers`），请求头 `x-mindeck-session` 标识调用方，缺失或未知 403。请求头不是安全边界（REST 无鉴权）。
- **消息署名**：MCP `send_message`、`create_session` 首条任务及内置审核任务保存发送方会话 ID、发送时标题和 Provider；详情显示 `From Codex / Claude / DeepSeek · #标题 · 时间`，标题可点击进入来源会话，无标题时用短 ID。发给 Agent 的正文前也由 Hub 注入这些来源信息，明确这是其他会话的任务协调消息，不代表用户新增授权；新开轮次和运行中插入均适用，界面正文仍保留原文。原生 `/compact` 控制命令保持原样执行，不附加署名或回报提示，来源仍可从事件与历史查询读取。手动输入与提问卡答案显示 `You`，自动回调、压缩提示和预约唤醒显示 `MinDeck`。来源快照随事件保存，改名、删除来源会话和分叉不改写历史署名；旧消息未保存来源，显示 `Message`，不推断补填。
- **派生必须审批**：`create_session` 由 Hub 在调用方会话弹审批卡（与权限模式无关），批准后按设置默认值建会话并发首条消息。派生授权（该会话之后派生免审批，供用户离开时让监督会话自主派活）可由定时任务预先授予当次主会话（见「定时任务」），也可在会话顶栏打开（需二次确认，可随时关掉），在审批卡上选择"本会话允许"，或在 Coordinate 面板点 Start & allow。授权落库、只给该会话、子会话和分叉不继承，Hub 重启后仍有效，关掉开关或删除会话即失效；子会话仍按设置默认权限模式跑，无人值守需先把默认改成 bypass。`move_session` 按调用方权限模式走 Provider 审批（Codex 为 elicitation，见方案 §16.3）。对于已注册相应工具的角色，只读工具、`create_session`、`send_message` 和 `interrupt` 在 Provider 侧免审。不能对自己的会话 send / interrupt / 等待。
- **定位**：把对话里已定的需求整理成交接单派给新会话，用户之后接管；prompt 取材于对话，不为写 prompt 查仓库、不转述项目规则、不加活。
- **结果回调**：`notify` 默认 false，仅发送方需要结果才能继续时开启；不等待 / 轮询。接收方本轮处理完（idle / error）时 Hub 回传会话 ID、标题、Provider 和最后回复；成功文案为 `ended its turn`，明确本轮结束不等于任务完成或验收通过。回调只在内存，Hub 重启即丢。没有派生授权的会话，在用户未发消息时最多自动回调 5 次；有派生授权时不设次数上限，授权确认文案说明这一点。计数仍累计，关闭授权后按普通上限检查；用户发消息后清零。
- **派发与汇报约定**：工具提示要求派发时写清已约定的范围、交付内容和交付条件，不擅自增加验收要求。`create_session` / `send_message` 设置 `notify: true` 时，在实际发给 Agent 的任务正文后附加回报说明：最终回复会自动转交发送方，按任务需要说明结论、实际依据或检查、未完成 / 未验证 / 阻塞项，不再主动发送重复的完成汇报；`send_message` 用于需提前告知的阻塞、协调或影响其他工作的发现。接收回调后根据交付条件判断下一步，只有任务要求时才安排独立审核或验证。约定适用于编码、调查、写作等任务，由提示词引导，不做内容去重或程序化验收。
- **预约压缩**：`compact_after_turn(instructions)` 只作用于调用方自己的会话（Claude / DeepSeek；Codex 400），Provider 侧免审。Hub 在内存记下，本轮正常结束（idle）时以 `agent` 身份发 `/compact <instructions>`；本轮中断 / 失败则作废，发送失败（如工作区有文件操作）记一条 error 不重试，Hub 重启即丢。压缩期间到达的 `notify` 回调照常插入，SDK 排在压缩之后、在新上下文里处理，整段只报一次 `turn.completed`（已用 SDK 0.3.284 验证）。用户中断压缩那一轮时排队中的回调随 `cancelQueued` 丢弃，父会话可用 `get_session` 补读。
- **自适应压缩提示**：Agent 看不到自己的上下文用量，由 Hub 判断阈值。Hub 在内存记各会话最近一次 `context.updated`；Claude / DeepSeek 会话一轮正常结束（idle）时若 ≥ 150K、本轮没预约压缩、没有后台任务，Hub 以 `agent` 身份单独发一条提示，要求它调 `compact_after_turn` 写明要保留什么后结束本轮，不让它判断要不要压（压缩约等于多跑一个请求，之后的请求都少带大量上下文）。提示那一轮结束时不再提示，Agent 没预约就等下一轮。代价：会话多跑提示和压缩两轮（这两轮的落点不通知，Finished 通知在提示前就按真正那轮的回复发出）；提示与回复在聊天界面可见。发出 `/compact`（预约或手动）时清掉记录，等压缩后的新值。Hub 重启后要等下一次上下文上报。
- **压缩后续跑**：`compact_after_turn` 可选 `continueWith`。Hub 发出 `/compact` 后紧接着以 `agent` 身份插入这条消息，与压缩期间到达的回调同一路径，排在压缩之后处理；用户中断压缩时一并丢弃。等子会话回调或用户回话时不需要传。
- **隶属关系**：`create_session` 建的会话记 `sessions.parent_id`（调用方会话），用户手动新建为 null，fork 沿用源会话的；之后只能经 `move_session` 改（省略 `parent` 即移到顶层），用于把一条工作线拆成平级会话：先建新会话、移到顶层，再把相关子会话挂过去。不能挂到自己或自己的后代下（400，防成环）。汇报对象跟着父级走：原父会话登记、还没触发的 `notify` 回调转给新父会话，移到顶层则丢弃；其他会话登记的回调不动。新父会话要靠交接单知道自己接手了哪些子会话。侧栏里子会话挂在父会话下缩进一级（孙会话挂直接父会话、缩进不再加深），整棵树按其中最近活动排；折叠分组时子会话需要关注，父会话一并露出。父会话不在同一页签或同一项目（跨项目派生、只有一方归档）时照常排，行内注 `↳ 父标题`；父会话已删除则不显示任何关系。会话页顶栏有回到父会话的按钮。加列前的派生会话无法回填。
- **不暴露**：resolve 审批、设置与 Key、删除、项目增删。

### 内置工作流

- 空闲、已连接的空会话有三张起手卡：Clarify an idea、Coordinate a task、Simplify project。Clarify 在输入框上方显示可取消的模式标签，支持附件。已有对话也可就地澄清，直接发送即可沿用当前话题。Simplify 在空会话就地梳理整个项目，可用 Focus 限定目录或里程碑。
- Workflows 菜单按当前会话与独立子会话分组。Review plan 审视当前方案；Review changes 审核未提交改动及未忽略的新文件，桌面 Changes 栏的 Review 直接打开其配置。有对话时 Simplify project 派生子会话，默认带入背景，可关闭。运行中、等待用户或有后台任务时不可发起；代码审核和项目梳理还要求同工作区任务已结束。
- 独立工作流默认使用 Settings → Features → Reviews 中的 Reviewer，包括与原会话使用同一个 Provider 的情况。面板可为本次审核另选 Provider。只有选中的 Provider 与 Reviewer 配置相同时才应用其模型和思考等级覆写，普通会话的审核沿用目标 Provider 的默认权限。
- Coordinate 在当前会话启动。空会话必填一句 Goal，附件不能代替目标。已有对话默认沿用讨论，也能另填目标。默认推进到实施与验证（`execute`）并保留未提交改动（`keep`），可选分阶段本地提交（`local_commits`）。只做方案（`plan`）时传 Git 策略会返回 400。角色默认自动决定，显式选择时至少一项，可选 Implement、Verify、UI、Research、Review，服务端去重。补充约束最多 2000 字符。
- Coordinate 面板列出 Settings 中四个 Provider 的默认执行权限。Start & allow 一次授权当前会话自动派生及接收不限次数的结果回调。已授权时显示 Start coordinating。Hub 检查会话状态、后台任务、配置、目标、工作区写锁、附件及 Provider 可用配置，接受消息后写入授权。可随时用顶栏开关撤销，子会话仍使用各自 Provider 的 Settings 默认权限。
- 调度指令要求当前会话区分用户已确认事项与助手提议，通过 `ask_user` 补齐关键决策，用 `create_session` 和 `send_message` 分工、协调共享文件或设备。统筹者核对交付依据，执行会话负责具体调查、实现与验收。只做方案时止于调研和方案，执行时遵循本次提交策略。两种模式均禁止 push 和对外发布。每项交付最多自动返工三轮，之后报告阻塞或提问。这些行为由 Provider 指令约束。
- 就地发送使用消息接口的可选 `workflow`。历史保存用户原话、附件与工作流元数据，Coordinate 的配置与约束存入 `workflow.config`。沿用讨论时显示 `Coordinate the task from this conversation.`。场景指令只附加到 Provider 输入。独立任务使用 `POST /api/sessions/:id/reviews`，可传 `provider`、`focus`、`autoNotify`，派生的 Simplify 还可传 `includeContext`。
- 带入背景时，Hub 在启动时内联原对话、来源、seq 和附件路径，最多 20,000 字符。超限时附最近部分和向前查询的游标；单条消息超限时附其尾部，游标可取回该条全文。只读调查由指令约束，子会话需要用户决定时使用 ask_user。
- Review plan / Review changes 默认自动回流，Simplify 默认关闭。启用回流时，待答问题保留回调，失败或中断回传实际状态；原会话简明核实结论，等待用户选择实施项。原会话的持久化卡片展示子会话进度，可直接处理同一条 Inbox 问题。Hub 从开始和完成事件恢复待答工作流，回答后仍向原会话交卷。
- 独立工作流子会话可用专属工具 `submit_review_result` 提交摘要与最多 30 项发现，多次交卷取最后一次。未交卷时卡片保留最后一条助手回复。关闭自动回流也会保存结果；用户可勾选发现或发送纯文本结果给当前 Agent。
- 手机端 Attach files 收进 Commands 菜单，为 Workflows 图标腾出位置；桌面保留独立上传入口。

## 切片 16：项目服务 MCP

`list_services(workspace?)` / `create_service(name, command, subdir?, url?, workspace?)` / `update_service(id, …)` / `start_service` / `stop_service` / `restart_service` / `get_service_log(id, cursor?, lines?)`，复用切片 14。`workspace` 省略取调用方项目。创建只存配置，更新只改传入字段，运行中更新需重启生效；启动立即返回；日志首次取末尾 100 行（最大 1000），超出标 `truncated`。不暴露删除。写操作按调用方权限模式由 Provider 审批，Hub 不另弹卡。

## 切片 17：分叉 / 原地回退（CLI `/rewind`）

每轮落款上的「Fork / Rewind」打开选择弹窗。两种操作都保留到所选轮次结束，包括这一轮的提问和回复。**Fork** 保留原会话并打开分支，输入框留空。**Rewind** 打开截到该轮的新会话并删除原会话。例如有 A、B、C 三轮时，在 B 下回退会保留 A、B，并把 C 的首条用户消息的文字填入输入框，供修改后发送。该条草稿的附件需重新添加。最后一轮没有后续内容可移除，Rewind 置灰。出错轮次有结束锚点且后面还有轮次时，可在错误下方选择 Rewind。全部选项不可用或会话运行中时隐藏入口，关闭弹窗不做操作。

- `POST /api/sessions/:id/fork { beforeSeq?, rewind }`，省略 `beforeSeq` 即从末尾分叉；idle / error 才行。
- 分叉来源记在 `sessions.forked_from_id` / `forked_at_seq`（分叉点 = 保留到的最后一条 seq，源会话与新会话里同号）；原地回退、第一轮前分叉不记。分叉点挂在它之前最后一个落款 / 报错下面：源会话显示「Forked here」+ 各分支链接，分叉会话显示「Forked from」+ 源会话链接；源会话已删除则不显示。侧栏不变，分叉与源会话平级（沿用源会话的 `parent_id`）。加列前的分叉无法回填。
- 与派生回调（切片 15 `notify`）：分叉是新 id，不继承任何回调，父会话只收原会话的结果。分叉一个还在等子会话回调的监督会话时，回调仍只回原会话，分叉会话收不到，需用户让它用 `get_session` 自取（有意不复制回调，避免两个监督会话同时驱动一个子会话）。
- 各分支共用同一工作目录，适合讨论；分头改代码会互相覆盖。
- Provider 侧按上一轮 `turn.completed` / `turn.failed` 上的 `anchor` 复制：Claude / DeepSeek `forkSession(upToMessageId)`（该轮最后一条主链消息 uuid，含中断标记）；Codex `thread/fork(lastTurnId)` 后必须 `thread/unsubscribe`，否则同进程 resume 忽略权限覆盖、规则 10 校验失败。
- Hub 复制此前事件（seq 重排、保留原时间）与附件（新 id、文件复制）；截断处仍在等的请求记为过期；第一轮前分叉 = 同配置空会话。
- 插入的追加指令处不能分叉；上一轮无锚点 409，前端不显示按钮。
- Fork 标题加 ` (fork)`。Rewind 沿用原标题，前端跳转后调 DELETE 删除原会话，删除失败时提示。
- **不做**文件回滚。

## Provider 启用开关

- Settings → Providers 可分别停用五个 Provider。开关保留模型、思考等级、权限和密钥。旧设置缺少开关时按启用读取，旧客户端保存时保留已存开关；DeepSeek 还需配置 Key。
- 禁用后仍可查看历史及中断当前轮。新建、切入、续发、插话、唤醒、分叉和派工会在调用前被拒绝。无人值守任务记录执行错误。
- Room 的成员、Lead、点名补全和广播只使用可用成员。手动点名不可用成员时整条消息被拒绝。Lead 不可用时回退至首个可用成员，全部不可用时暂停，重新启用后补投待处理的任务结果。

## Gemini 与 Claude (AGY) 接入

- 在运行 Hub 的 macOS 用户下安装 Antigravity CLI，执行一次 `agy acp --login`。在 New session 中选 Gemini 即可使用本机 Google 登录。已验证 CLI 1.5.15、Gemini 3.8 Flash；思考等级支持 Low、Medium、High。
- Hub 通过 ACP 接收流式回复、工具步骤和审批，请求里带图片时传入图片内容。原生会话 ID 随 MinDeck 会话保存，Hub 重启后用它续聊。普通追加指令走 ACP steer；等待审批时到达的指令在原请求完成后发送，整轮只记一次结束。中断会作废未处理的审批与追加指令。MinDeck MCP 复用现有会话身份和派生审批。
- Antigravity 的会话和策略分别保存在 `~/.gemini/mindeck-approval/` 和 `~/.gemini/mindeck-bypass/`。Hub 管理这两个目录的工具权限设置，沿用个人 CLI 的 deny 规则；approval 模式还沿用 ask 规则，对命令和文件写入请求审批。审批卡只授予单次许可。
- Gemini 可用于普通会话、工作流、定时任务和 Room。支持手动发送裸 `/compact` 和用 `$` 选择技能。原生历史分叉暂未接入。
- 独立成员 `@agy-claude` 显示为 Claude (AGY)，通过相同 ACP 适配器使用 Opus 5.5 或 Sonnet 5.5，默认 Opus 5.5 / Medium。可与 `@gemini` 并发。两者新建及恢复时均显式应用模型和思考等级，核对两项回包后才发送提示；均支持裸 `/compact`、技能和会话恢复，不支持预约压缩、原生分叉。
- 两个 ACP Provider 任一启用时，两者任一轮末都会在后台刷新同一份账号快照。`gemini-*` 属于 Gemini，`3p-5h` 和 `3p-weekly` 属于 Claude (AGY)，两套周窗口均显示周进度；原生 Claude 订阅独立。额度条只显示已启用成员，读取失败保留上次缓存。

## 消息朗读

- 在普通会话每轮最后一段助手回复、项目 Room 或 Global Room 已完成的助手回复旁点击 **Read aloud**。首次合成会将该条回复清洗后的正文发送到所选 MiniMax 站点。标题、段落、列表、链接文字和短行内代码保留，代码块、图片和裸 URL 跳过。
- **Settings → Features → Read aloud** 配置 MiniMax 的站点、密钥、模型和音色。默认中国站、`speech-2.8-turbo`、`Chinese (Mandarin)_Warm_Bestie`，也可输入自定义音色 ID。偏好保存在 `defaults.tts`，独立密钥保存在 `settings.tts_minimax_api_key`。普通设置响应只报告是否已配置。
- **Default mode** 自动保存，默认 **Summary**。清洗后不足 250 个 Unicode 字符的消息直接朗读；长消息用同一把 Key 调用所选站点的 `MiniMax-M3.1-Flash`（低思考档），先说结论，保留失败、风险和待确认事项，通过的检查一句带过。摘要超过 12 秒、失败或没有可播正文时自动读原文，下次选择 Summary 可重试。选择 **Full text** 始终读原文。
- Hub 按消息引用读取已持久化正文，每段最多 3,000 字符，按顺序合成为一条 MP3。摘要与原文分别缓存。相同正文、模式、摘要版本及语音参数共用合成任务与文件，命中时直接取音频，缓存位于数据库同级的 `tts/`，按最近访问保留最多 128 条、256 MiB。音频支持 HTTP Range。
- 播放条支持暂停、拖动和四档倍速，浏览器记住上次速度。每次合成使用 Settings 的 Default mode。点另一条消息会切换音轨。离开 Room 话题会停止该话题的朗读。支持 Media Session 的浏览器可用系统媒体控件播放、暂停和跳转；浏览器要求播放手势时，合成完成后轻点播放键。

## DeepSeek 接入

- `provider` 为 `claude | codex | deepseek`，平级；DeepSeek 复用 Claude Provider / SDK。
- 设置页独立配置 API 地址、Key、Flash / Pro 默认模型和权限。API ID `deepseek-flash` / `deepseek-v4-pro`；Pro 接受普通文件，前后端均拒绝四种原生图片。effort 与压缩参数按 DeepSeek 官方 Claude Code 配置注入。
- Key 存 `settings.deepseek_api_key`，普通设置接口只返回 `apiKeyConfigured`；点眼睛才经不缓存的独立接口取原文。保存时省略 Key 保留原值，空字符串清除。
- 仅 DeepSeek 会话注入端点、认证、模型别名 / 子 Agent 模型，经 SDK flag 层 `settings.env` 覆盖 user/project 配置；不改 Hub 全局环境或本机 Claude 配置。
- 默认模型和权限只作用于新会话；地址和 Key 在 Provider 进程下次启动（含 resume）时读取。不展示 Claude 订阅额度。
- 「验证连接」经真实 SDK 发简短请求，需先保存配置，有少量费用。**真实 DeepSeek 服务尚未验证。**

## 会话标题

- `sessions.title` 单独持久化；无标题时显示首条消息首行前 80 字符。更新不改 `updated_at`。

## 会话输出文件与项目文件树

开发者明确授权：消息链接的文件预览 / 下载不限工作区目录，受 macOS 进程权限约束；不改变 cwd allowlist 和上传附件边界。桌面右侧 Changes / Files 页签，Files 按需展开项目目录。细节见 `docs/file-preview.md`。

Files 支持在项目根目录或指定子目录新建空文件 / 文件夹，重名不覆盖；文件行、目录行和搜索结果提供确认后永久删除，删除文件夹包含全部子项。写入限定 cwd 内，保护根目录、Git 元数据和符号链接边界；活跃任务期间禁用。只修改工作区，不改暂存区；预览弹窗支持编辑项目内文本。根工具栏和目录行可上传多个文件，也可拖入带子目录的文件夹。单文件上限为 256 MiB，同名文件逐个确认覆盖。桌面 Projects、会话和项目 Room 共用项目登录 shell，收起保留进程，重连回放最近 64 KiB 输出。具体交互与限制见 `docs/file-preview.md`。

## `$` 调用 skill

- 输入框底部指令按钮（手机免切符号键盘）弹出小菜单，各项只往输入框填内容，不直接发送：`$` 插到消息开头并弹出 skill 补全，已有 skill 会被替换、原文保留在后面；`#` 插在光标处（前面不是空白就补一个空格）并弹出会话补全；`/compact` 见下。
- 各 Provider 统一用 `$` 触发，**只在消息开头生效**（Claude 的 slash 命令只认开头的一个）。输入框光标前整段是 `$xxx` 时弹出候选，按 name 子串过滤，交互同 `@`，选中插入 `$name `。
- Settings → Skills 管理所有 Provider 共用的托管库。每个 skill 保存在数据库同级的 `skills/<name>/SKILL.md`，可编辑描述、触发方式与 Markdown 正文，并预览内容。默认手动触发。
- Import from local 可以从本机 Claude、Agents 和 Gemini 的全局目录批量导入。整目录导入保留脚本、参考资料和可执行位，单文件 command 包装成 `SKILL.md`。导入忽略 `.git`、`node_modules`、`.DS_Store` 及子树内的软链。正文上限 512 KiB，附加文件单个上限 8 MiB，每个目录合计上限 32 MiB。重名默认跳过，失败会逐项显示。编辑只更新正文文件，删除会连同附加文件一起删除。
- Room 和普通会话的补全均列出托管库。输入开头的 `$name` 命中时，Hub 将正文附到投递给模型的消息，有附件时带上目录绝对路径。事件流和消息气泡保留原文；未命中时普通会话仍可使用 Provider 原生技能调用。
- Auto + Manual 在手动调用的基础上，把名称和描述列入普通会话、项目 Room Lead 和 worker 的提示词。模型按需调用 `get_skill({ name })` 读取正文。没有自动技能时省略清单。
- Room 参谋只接收显式指定的技能。项目 Room Lead 可用 `room_dispatch({ ..., skills: ['name'] })` 为 scout、execute 或 review 指定技能，正文随首条派工消息送达。

## Claude 后台任务

- 后台 Bash（`run_in_background`）不拦 `session_state_changed: idle`：Agent 先结束本轮（记 Completed、置 idle），任务结束后 SDK 自动唤醒它继续。唤醒时的 `session_state_changed: running` 映射为 `turn.started`，Hub 若仍是 idle 就落库并置 running；Hub 自己发起的轮次已是 running，丢弃这条。
- `background_tasks_changed`（全量列表、替换语义）去掉 `ambient` 后的数量只记在 Hub 内存，随 `/api/sessions` 以 `backgroundTasks` 返回；Provider 进程退出或 Hub 重启即清零。
- 后台任务未结束时：会话仍是 idle（照常 Finished 通知、可发消息 / 删除 / 归档），列表显示 Background，输入框上方提示会自动继续。只有 update-when-idle 会等它：重启会杀掉后台任务，Agent 不会再被唤醒。常驻后台任务（如 dev server）会让更新持续等待，直到任务结束或手动取消更新。
- 未覆盖：MCP 子会话回调（`notify`）和 `get_session` 的 `waitSec` 仍只看 status，子会话起后台任务时会提前回报。

## `/compact` 手动压缩

- 指令菜单里的 Compact context 把 `/compact` 填到消息开头（已有草稿保留在后面，Claude 会当作压缩说明；Codex 带说明会被拒），由用户自己发送；运行中、等待中、空会话时置灰。Gemini 仅接受单独的 `/compact`，有其他草稿或附件时菜单置灰。
- 消息开头是 `/compact` 时触发，是唯一放行的内置命令（不改会话身份、模型、权限）。事件流照常存用户原文，显示为一轮普通的"运行 → 完成"，不新增事件类型。
- Hub 前置校验：运行中 / 等待中 409（压缩独占一轮，不插入）；空会话 409；不能带附件；Gemini 和 Codex 不接受附带指示（`/compact 其余文本` 400），Claude / DeepSeek 原样透传给 SDK 作为压缩指示。
- Claude / DeepSeek：原文推入 Streaming Input，SDK 依次发 `status: compacting` → `compact_boundary` → `result: success` → `idle`；`compact_boundary.compact_metadata.post_tokens` 映射为 `context.updated`（自动压缩同样生效）。
- Gemini：ACP 收到裸 `/compact` 后在原会话生成压缩摘要，返回一次 `end_turn`。沿用原来的会话 ID 和上下文用量事件；不触发预约压缩或自动续跑。
- Codex：改调 `thread/compact/start`（回包为空），随后 `turn/started` → `contextCompaction` item → `turn/completed`；turnId 从 `turn/started` 取，压缩中可中断。压缩那轮 `tokenUsage.last.inputTokens` 为 0，忽略，上下文数字等下一轮更新。

## 定时任务

- 侧栏 / 手机底部 tab 的 Automations 页（路由仍是 `/schedules`）：到点在指定项目新建一个会话并发出 prompt。支持一次性、每天、工作日（周一至周五，不处理法定假日和调休）和两种固定间隔，时间均按 Hub 本机时区解释。每次执行都新建会话，标题为"任务名 · 日期"。
- 调度在 Hub 进程内：`schedules` 表 + 每 30 秒检查一次，启动时立即检查一次。先用条件更新推进 `next_run_at`（认领）再建会话，同一次到期最多执行一次；下一次从当前时间算，不逐次补跑。
- 固定间隔可选每 1–365 天的固定时刻，或每 1–168 小时。前者从起始日期按日历天数对齐，跨月、闰年和夏令时仍按当地时钟排期。后者从起始日期时间按实际经过的小时数对齐。省略起点时，Hub 分别保存当天日期或当前分钟；起点在未来就从起点执行，小时任务以当前分钟为起点时，首次执行在一个间隔后。编辑名称或提示词、停用再启用、手动运行均保留起点。Room Lead 和普通会话通过 MCP 创建或更新时，审批卡显示周期和起点。
- 错过（Hub 重启、宕机）：过期 1 小时内的启动后补跑一次；更久的只在 `last_error` 记一条 Missed，不执行。执行失败（项目被移除、Key 未配等）也记在 `last_error`，不重试。一次性任务执行或错过后自动关闭。
- model / effort 保存具体值（空 = Provider 默认）；权限模式存在任务上、不跟设置走，默认 approval，选 bypass 时前端二次确认。approval 模式下首个审批会停住等人，此时会话是 waiting_user，`update-when-idle` 会一直等它。
- 「Auto-approve child sessions for future runs」默认关闭，已有任务按关闭读取。打开并确认后，定时触发和 Run now 都在发送首条消息前给新主会话授予派生权限；主会话可多次调用 `create_session` 并接收不限次数的自动结果回调。子会话使用所选 Provider 的默认权限模式，派生授权只给主会话。修改任务开关从下次运行生效，已启动的主会话可在会话顶栏单独撤销授权。MCP 新建任务默认关闭，修改任务保留现有授权，开关由用户在 Automations 编辑。
- Run now 立即执行一次，不影响下次执行时间。
- MCP（`src/mcp.ts`）：`list_schedules` / `create_schedule(name, provider, prompt, kind, time?, interval?, anchorDate?, workspace?, model?, effort?)` / `update_schedule(id, …)`（只改传入字段）/ `delete_schedule(id)`。写操作先校验再由 Hub 在调用方会话弹审批卡，**每次都弹，不提供"本会话允许"**（任务会无人值守执行）；Provider 侧免审。model / effort 省略取设置默认值并存成具体值；权限模式创建时取该 Provider 设置里的默认值，卡上展示，MCP 不能改（换 Provider 也保留原值），要改只能在页面上。不暴露 Run now。
- 项目 Room 中，当前 Lead 可直接调用这四个工具。项目 Room 仅列出和管理绑定项目的任务，创建时可省略 `workspace`。创建、修改、删除均在发起调用的 Room 输入框上方逐次审批，可批准一次或拒绝；跨项目请求在弹卡前驳回。如果等待期间切换了 Lead，或待修改、删除的任务配置已变化，需要重新发起。参谋与 Scout 无这些工具。
- 未做：任意 cron 表达式、自选星期、完成推送。

## Inbox（2026-11-04）

方向：工作模式逐步转向 Agent 自主运行，用户只处理汇报和决策。Inbox 是首页（`/`），汇总所有需要用户处理的事。

- 四类事项：
  - **Blocking**：卡着一轮的审批和同步提问（会话 waiting_user），在 Inbox 详情里直接用原审批卡 / 提问卡处理。
  - **Decide**：异步提问——Agent 经 MCP `ask_user` 提交的待决定事项，密钥请求和 Codex 的非阻塞提问（规则 14）。普通问题的答案作为一条用户消息发回原会话并唤醒它（运行中则插入当前轮）。密钥请求只回送密钥名，处理规则见「密钥」。可 Dismiss：不答就关掉，记为作废，不通知 Agent。
  - **Report**：Agent 经 MCP `report_to_user` 提交的汇报，只读，Mark as read 后进 Done。只用于结果（任务完成或确定无法完成）；等用户时只发 `ask_user`，进度写进 details，同一件事不同时出现在 Decide 和 Report（工具说明里约束）。
  - **Reminders** 显示本机日期已到 `remindOn` 的未完成待办，可完成、编辑或改期。
- `ask_user(question, details?, options?, multiSelect?)`：存为 `pending_requests` 里 `kind: 'question'`、`delivery: 'async'`、`filed: true` 的一行，不挂起调用方、不改会话状态，提交即返回。`filed` 事项 **Hub 重启不作废**（其余待处理请求照旧作废）；用户中断提交它的那一轮时作废（之前几轮提交的不动）；会话删除时随会话删除。会话流里显示为非阻塞提问卡（说明按纯文本），Inbox 里问题作标题、说明按 Markdown 渲染。
- `report_to_user(title, summary, body)`：存 `reports` 表，随会话删除。两个工具 Provider 侧免审。
- REST：`GET /api/inbox`（待处理请求、未读汇报和到期待办；`?done=true` 为已处理的异步提问（带答案）与已读汇报，各最近 50 条）、`POST /api/pending/:id/dismiss`（只限异步提问）、`POST /api/reports/:id/read`。前端 5s 轮询，桌面和手机抽屉共用角标计数。
- Agent 是否使用这两个工具取决于它自己的判断和任务 prompt；定时任务的 prompt 里要写明"待决定事项用 ask_user 提交，结论用 report_to_user 汇报，等用户时不另发汇报"。
- 新提问和汇报会推送到手机，见「推送到手机」。

## Automations 与唤醒（2026-11-04）

- 定时任务执行时新建的会话记 `scheduleId`（`sessions.schedule_id`）。Automations 页的 Recent runs 按创建时间倒序列出最近 6 次运行。未归档的定时任务会话在运行中、等你（waiting_user）、有 Inbox 待处理提问或汇报、或正在查看时出现在 Active 列表。同项目有可见子会话时，Active 也会显示它的主会话，让子会话缩进归组。其余空闲运行默认收起。分叉出来的会话不带 `scheduleId`，回到侧栏。归档后照常在 Inactive。
- Recent runs 芯片：日期 + 状态点（蓝 = 运行中、琥珀 = 等你或有未处理事项并注明条数、红 = 出错、绿 = 正常结束），点击进会话。错过 / 执行失败仍只显示在任务的 `lastError`。
- MCP `wake_later(note, inMinutes | at)`（二选一，`at` 为本机时区 `YYYY-MM-DDTHH:mm`，须晚于现在；Provider 侧免审）：存 `wakeups` 表，到点由调度器（30 秒一次的 tick）把 `[MinDeck] Wake-up you scheduled at …: <note>` 作为消息发回同一会话（运行中则插入当前轮）。先删后发，同一个最多发一次；Hub 停机期间到点的启动后照发；发不出去（如项目正在做文件操作）在会话里记一条 error，不重试。用户中断某一轮时，这一轮预约的唤醒作废；会话删除时一起删。
- Automations 页的 Upcoming wake-ups 列出全部待触发唤醒（时间、note、会话），可取消（`GET /api/wakeups`、`DELETE /api/wakeups/:id`）。Agent 侧没有取消工具。
- 未做：自动唤醒的次数上限（bypass 会话可以无限续约，靠 Upcoming 列表人工发现）。

## 待办（2026-11-04）

- **待办**（`todos` 表，`/todos` 页，侧栏主导航与手机 tab）：标题、备注、项目（存路径，可空）、提醒日期（本机本地日期，可空）、关联会话（可空）；状态只有未完成 / 完成。到提醒日期当天起进 Inbox（Reminders 段），可 Done / 推到明天 / 推一周 / 编辑。删除关联会话时待办保留、关联置空。
  - 来源：Todos 页输入框回车即加，New todo 填全字段；Agent 经 MCP `add_todo(title, note?, remindOn?)`（关联调用方会话与项目，Provider 侧免审）。
  - REST：`GET /api/todos?done=`（未完成按提醒日期、没日期的在后；完成的按完成时间倒序最近 100 条）、`POST /api/todos`、`PATCH /api/todos/:id`（只改传入字段，`done` 切换完成）、`DELETE /api/todos/:id`。
- 未做：待办的排序 / 分组 / 优先级、重复提醒、到点推送。

## 密钥（2026-11-08）

解决"Agent 要密钥时只能贴进对话，或让用户自己建文件"。目标是让值不进对话和日志，Agent 下次能自己找到并使用；**不是隔离**。

- **存储**：`secrets` 表（`workspace_id` 为 `''` 是 Shared，否则只对该项目可见；`(workspace_id, name)` 唯一，同一作用域同名即覆盖）。`username` 非空表示一对账号密码，值是密码；账号不算机密，明文显示在 Settings 和 `list_secrets` 里。值明文存在 `data/mindeck.db`，拷库 / 备份会连同密钥一起带走。删除项目时其私有密钥一并删除。
- **请求**：MCP `request_secret(name, description, shared?, withUsername?)`，`withUsername` 时卡片多一个明文 Username 框（经 `answers.username` 提交），名字限环境变量风格，默认本项目私有（调用方 cwd 必须是项目）。走 `ask_user` 同一套 filed 异步提问（`kind: 'question'` 带 `secret` 字段），会话流与 Inbox 显示为密码输入卡；名字、说明、作用域只读，填错就 Dismiss 让 Agent 重提。保存后以一条只含名字的消息唤醒会话。
- **值只在 `secrets` 表里**（有测试）：卡片提交的值经 `resolution.response` 传到 Hub，Hub 存表后以 `answers: {}` 结算，`pending_requests`、`user_input.resolved` 事件、发回会话的消息都不带值。
- **查与用**：MCP `list_secrets` 只返回本项目私有和 Shared 的名字、说明、作用域（同名私有优先），不返回值，附带用法。Agent 在 shell 里用 `$(node <repo>/scripts/secret.mjs get NAME)` 取值，脚本按当前目录（解析软链接后取最长匹配的项目）判断作用域，读不到时非零退出。浏览器自动化脚本（如 `ego-browser nodejs`）不继承 shell 环境、cwd 是 `/`，`usage` 里给出在脚本内 `execFileSync` 调 `secret.mjs`（显式传项目 `cwd`）后直接 `page.fill` 的写法；已实测 `page.fill` 失败的报错和页面快照都不带填入的值。
- **管理**：Settings 页最下方 Secrets 分组，即时生效、不归 Save changes 管：列表（名字、作用域、账号、说明）、点眼睛单独取值显示（`GET /api/secrets/:id/value`）、新增 / 覆盖、编辑说明与作用域（目标作用域已有同名时 409）、删除。REST：`GET/POST /api/secrets`、`PATCH/DELETE /api/secrets/:id`。
- 边界：Agent 有 shell，直接读库能拿到所有项目的密钥；命令输出若回显了值（如报错打印请求头）仍会进上下文；Agent 被注入的指令诱导外发也拦不住，token 尽量给最小权限。
- 未做：Keychain、加密、过期、按会话注入环境变量、命令占位符替换。

## Room 活跃话题

Global Room 用于开放讨论，Lead 的 MCP 工具仅有 `search_room_history` 和 `add_todo`。Global 和每个项目各占一个侧栏入口，入口汇总活跃话题的运行状态和未读动态。顶栏 **+** 可并行打开空白话题。两个及以上活跃话题时，桌面显示横向标签栏，移动端点顶栏当前话题序号打开右侧抽屉，可切换、归档话题或点底部 **+ New topic** 新建并行话题。浏览器记住每个 Room 上次查看的话题。首条用户消息或工作流消息生成标题。

仅已完成的助手回复旁提供 **Fork** 按钮。点击后会打开新的活跃话题，保留截至该条消息（含）的历史和附件。只复制当时已结算的任务，进行中的工作和后续回调继续留在原话题。新话题中的成员首次发言时从复制的历史重建上下文。

底栏 **New topic** 关闭当前话题并换成空白话题。标签 **×** 直接归档，关闭最后一个时自动补一个空白话题。成员运行、待答、排队或有未结算任务时须先处理完才能关闭。归档内容仍可由同一 Room 的 `search_room_history` 检索。

成员及 Lead 配置由 Room 共享。各话题独立保存会话、消息、已读位置和派工回执。升级旧数据库时重建 Room 时间线、全文索引及成员游标，保留项目记忆。

## Room 输入区

底栏的 Members 图标位于 Skill 和 Workflows 之间，选中多人时高亮。点击可切换可用成员，查看 Lead、运行状态和额度。面板与 Workflows、`@` 和 `$` 补全互斥，点击外部或按 Esc 可收起。手机底栏六个按钮保持单行。

项目 Room 在行首或空白后输入 `@`，可同时从 **Members** 和 **Files** 选择。成员按名称前缀匹配，排在文件前。文件补全走 `GET /api/workspaces/:id/entries?q=`，沿用普通会话的按名称匹配、排序和递归预算。例如 `@apps/web/Composer` 可以找到 `apps/web/src/components/Composer.tsx`。单独输入 `@` 列项目根目录，选目录可继续补全。搜索仅限绑定项目，不展开 `~`，拒绝绝对路径、`..` 分量和指向项目外的链接。选择文件插入相对路径，含空格时加双引号；选择成员插入 `@name `。上下键可跨组移动，Enter 或 Tab 选择，Escape 关闭。没有候选时显示 `No matches`。Global Room 只补全成员。

## Room 派工

Settings → Features → Room 可分别设置 Lead 和 Worker（Scout & Execute）的 Provider、模型和思考等级。每个字段选中即保存，切换角色的 Provider 会清空该角色的模型和思考等级。Provider default 沿用该 Provider 的设置。若角色模型不支持继承的思考等级，则交给模型自行决定。旧客户端保存同一角色 Provider 时，省略的模型和思考等级保留；显式传空可清除单项覆写。DeepSeek 仅配置模型。已有设置升级时保留默认 Lead、Reviewer 和两类 Instructions，缺省 Worker 为 Codex。

Room 实际 Lead 与设置中的默认 Lead 相同时使用 Lead 覆写。切换到其他 Lead 或作为参谋发言时使用对应 Provider 的默认值。下次发言时若有效模型或思考等级变化，该成员会换用新线程。

`room_dispatch` 的 scout / execute 默认使用 Worker，review 与项目 Room 的 **Review changes** 默认使用 Reviewer。显式指定其他 Provider 时使用该 Provider 的默认模型和思考等级。review 创建独立只读子会话，首条消息包含审核目标，完成后将结果送回原 Room。派审和手动审核均须等待同工作区的 execute 等任务结束。超过 6000 字符的任务结果会保留开头和结尾，并附截断提示及供查阅全文的会话 ID。无终端的 Reviewer 同时收到 Git 变更文件清单以及有界的暂存、未暂存 diff；工作区干净时收到明确提示。Gemini / Claude (AGY) 可读文件、列目录、按内容或文件名检索；Claude / DeepSeek 可用 Read、Glob、Grep。以上工具均在只读任务中免审批，写文件、终端与联网被禁用。Codex 沿用 scout 的只读沙箱。

Settings → Features → Reviews 的 **Auto-review high-risk Room changes** 默认开启，旧设置自动沿用开启状态。它是项目 Room 的 Lead 派工指令：涉及数据库 schema、迁移或数据删除、权限或安全边界、Provider 协议或核心状态机，以及横跨 shared、server、web 的中大型功能，Lead 要求执行者先验证并保留未提交改动，再自动派独立只读 review。未命中红线的样式、文案、配置、单点小修和提交清理，验证后直接收尾。

Lead 的派审 goal 仅包含用户核心原话与背景、约定与边界、变更基准、红线类别，以及执行者待核实的声明、妥协或未测项。手动 Review changes 与自动派审共用审核规则。审核员先独立通读改动、追踪调用链和测试边界，再核对执行者声明，以文件行号、触发条件和最小建议区分阻断缺陷、重要风险及确有依据的简化项。Lead 只对已证实的阻断缺陷自动派修，必要时复审。业务或设计取舍及大范围简化交用户决定，其余无阻断时按授权上线或收尾并一次性汇报。切换开关后，活跃 Lead 在下次发言时同步；重启沿用投递记录。关闭后仍可手动发起审核。参谋和盲评会话不接收该协议。

项目 Room 和 Global Room 都在消息滚动区之后、输入区正上方显示未结算任务。每行显示状态、scout / execute / review、标题与耗时，点击进入子会话。任务结算时该行立即移除，结果保留在时间线卡片中。桌面项目右栏只显示 Changes、Files、Services，Global Room 和手机使用单列聊天。

## Room 记忆

Projects 页每个项目行的 **Project memory** 支持查看、新增、编辑和删除当前项目的记忆。记忆绑定 workspace ID，项目改别名后仍保留。成员在冷启动或项目记忆变化后的下一次发言收到完整列表。Global Room 没有记忆入口和记忆工具。升级时，若 Room Instructions 为空，系统按创建顺序把旧全局记忆正文合并到该设置，然后清理全局记忆行；已有非空指令优先。

## 推送到手机（2026-11-08）

开发者的主力手机是国行小米（HyperOS），连不上 FCM，Web Push 不可靠，所以走 Spug 推送 App（厂商通道，不依赖 Tailscale）。手机不在前台时也能知道哪个会话跑完了、要处理什么。

- **通道**：Hub 向 Shared 密钥 `SPUG_PUSH_URL` 的地址 POST `{"channel":"app","type":"markdown","title","content"}`，标题截到 32 字。没配这个密钥就不推；删掉即关闭。失败（响应体 `code` 不是 200 或网络错误）只打日志，不重试。
- **什么时候推**（`push.ts`，在 `hub.ts` 调）：
  - 会话一轮"在跑"之后落到 Finished / 等待处理 / Failed，以 Hub 状态变化为准（不漏短轮次）；用户中断的不推。桌面系统通知也按这里的时机和内容。标题 `✅ / ⏳ / ❌ 会话标题 · 项目`，正文分别是这轮最后一段回复全文、待处理的审批（命令一行摘要）或提问（问题和选项）、错误信息。
  - Hub 发的压缩提示和压缩那几轮不算落点（2026-11-10 改）：一轮结束紧接着发出提示或压缩时，按这一轮的回复立刻推，提示轮和压缩轮的 idle 不推（失败照推）；压缩带 `continueWith` 时等续跑那轮结束再推。期间用户插话、子会话回报或异步提问的答案进来，这一轮就照常推。
  - 父会话经 `notify` 等着结果的子会话结束时不推，由父会话收尾时推；子会话等审批照推。父会话还有 `notify` 回报没到时落到 idle 也不推（如"已交给 xx 复核"），最后一个回报处理完的落点才推；回报因自动唤醒超限被跳过时推一条 `❌`，免得停住没人知道。登记只在内存，Hub 重启后父会话不再被唤醒也不会补推。
  - 异步提问（MCP `ask_user` / `request_secret`、Codex 非阻塞提问）提交时推 `❓`，`report_to_user` 推 `📋 标题`，正文为摘要和全文。
  - Room 成员和 worker 的审批、提问、密钥请求直接打开所属 Room。worker 的完成或失败由 Room 时间线记录。Lead 或 advisor 失败时立即提醒，正常结束时等当前话题的任务结算、同 Room 成员和排队的发言全部处理完，由最后结束的成员推一次收尾回复。
- **人在的时候不推**（2026-11-08 改）：每个页面开一条单独的 WS，在线状态变了就发 `{ type: 'presence', device, foreground, locked }`（`device` 按 `(pointer: fine)` 分 desktop / mobile；`foreground` 为页面可见且窗口有焦点）。有任一页面在前台，或电脑页面在线且没锁屏（如切去微信）时不推；电脑锁屏、合盖、没开页面，只有手机连着时推。只在内存里，Hub 重启后等页面重连再报。
  - 锁屏：Chromium 的 `IdleDetector`（`screenState`），电脑上需授权一次（侧栏 Detect screen lock 按钮，通知授权之后出现）。没授权或不支持时只靠合盖判断，锁屏也不推。只认锁屏不认熄屏，系统设置里熄屏后要求密码的延迟会直接反映到推送上。
  - 合盖：Hub 对所有 WS 连接每 15 秒发协议层 ping（浏览器网络层自动回 pong，不受后台标签页定时器节流），连续 3 次没回就断开，在线状态随之清掉，即合盖后约 30–45 秒开始推。这段时间内的结果不补推。
  - 未实测：经 `tailscale serve` 代理时 ping 是否真到浏览器（若代理代回 pong，合盖检测失效）；Chrome 内存节省模式冻结 / 丢弃标签页会断开连接，被当成离开（可把站点加进"始终保持活动"）。
- Spug 正文末尾的 `Open in MinDeck` 使用最近一次非本机 presence Host（含端口）和与站内提醒相同的目标路径。普通及定时会话状态打开 `/s/:sessionId`，Inbox 汇报和异步请求打开对应详情，Room 提醒打开 Global 或项目 Room。尚未记录 Host 时仅发送正文。经 Tailscale 访问时，手机需要连接 Tailscale。
- 正文直接带回复全文，不做脱敏（开发者明确不在意）。4K 字符正文实测可推。
- 未做：推送开关 UI、按事件类型过滤、合并节流。
