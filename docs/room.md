# Room 多模型群聊与任务编排

> 当前入口包括 Global Room（`/room`）和每个已注册项目的 Room（`/room/:workspaceId`）。文末保留原始切片规划。

## 1. 背景与目标

在按「项目 → 会话 → 单一 Provider」组织的模式下，日常使用有两个明显摩擦：

1. **发起摩擦与会话泛滥**：很多需求起初只是一个跨项目或未定型的想法，强制先选工作区和模型增加了决策负担；随手新建的大量会话事后难以清理。
2. **单模型视角局限与额度不均**：MinDeck 已同时支持 Codex、Claude、Gemini、DeepSeek 和 Claude (AGY)。不同厂商模型有天然的能力互补（无需虚构 PM / QA 等角色扮演），且个人账号在各家的额度差异很大（例如 Codex 额度充裕适合探路与编码执行，Claude 额度宝贵适合架构推敲与方案挑刺）。

跨项目或尚未归属项目的讨论从 Global Room 开始；已知归属时可直接进入项目 Room。每个话题有独立的时间线、成员会话和派工记录。任务结果与审批都回到发起派工的话题。同 Room 的话题共享 Lead 配置和历史搜索范围。

`roomId` 取 `'global'` 或已注册的 `workspace.id`。升级到多话题时清理旧时间线与成员映射，保留 Room 配置和项目记忆。项目改别名后沿用同一个 Room；移除项目后，原 Room 从列表消失，原链接返回 404。**Move to project**（从 Global 转入项目 Room）延后。

---

## 2. 核心设计决策

| 维度 | 决策 | 说明 |
|---|---|---|
| 入口名称与路由 | **Global 与项目 Room**（`/room`、`/room/:workspaceId`，图标 `MessagesSquare`） | 与 `Inbox`、`Todos`、`Automations` 命名风格一致，简短直白、无戏剧化包装 |
| 讨论与派工 | Global 开放讨论，项目 Room 可派工 | 项目 Lead 选择 scout、execute 或独立 review，任务回执与审批回到发起话题 |
| 角色定位 | **不设虚拟人设，按真实厂商身份 + 工具边界分工** | 只分「可选出场的主力（Lead）」与「参谋（Advisor）」，成员以各自 Provider 名称发言，包括独立的 Claude (AGY) |
| 代码探路与省额度 | **主力探路，参谋纯聊** | 参谋在 Room 内显式关闭全部本地文件、搜索与命令工具，只看群聊文字与探路摘要发言，杜绝翻仓库烧掉数万 Token |
| 出场控制 | **Members 面板多选 + `@provider` 单轮定向点名** | 默认由面板中选中的成员发言。输入 `@claude` 仅唤醒 Claude，输入 `@codex @claude` 则让两者同轮发言。 |
| 多模型同轮节奏 | **首轮并发盲评 → 次轮增量交锋** | 同轮多模型并发独立输出（防跟风与复读）；下一轮通过 `seq` 增量自动看到彼此上一轮观点 |
| 只追加时间线 | **任务生命周期双事件落库，UI 单卡片合并** | `room_entries` 严格 append-only：派工记 `task.started`，结束追加带新 `seq` 的 `task.completed`（关联原卡序号），确保参谋按 `seq` 补课与客户端重连均不漏结果 |
| 无限对话防撑爆 | **UI 永久时间线与底层原生上下文解耦** | 成员按 `lastSyncedSeq` 增量同步，换线程时载入有界历史。更早的内容可通过 FTS5 检索 |
| 后台子会话可见性 | **仅在 Room 展示** | 探路与执行子会话不进入 `/sessions` 的 Active / Inactive 列表，仅在 Room 任务卡展示；点卡片仍可进 `/s/:id` 看完整工具流与 Diff |
| 权限与审批 | **派生免审；探路只读免审；执行沿用默认权限并透传审批** | Room 主力自带派生授权；`scout` 强制只读不弹卡；`execute` 沿用 Settings 权限，审批/提问直接浮现在 Room 处理 |

---

## 3. 成员职责与权限边界

### 3.1 可选出场的主力（Lead）
- 顶栏可选择任一可用 Provider 担任 Lead，同 Room 的话题共享选择。每轮可单独点名参谋；Lead 无需每轮出场。全部 Provider 不可用时，Lead 为空，启用成员后可继续发送。
- 各话题的 Lead 会话运行在服务端目录 `data/room/<topicId>/lead/`（不走 `workspaces` allowlist），自动持有派生授权（`spawnGranted = true`，不设自动回调唤醒上限）。
- Global Lead 只可搜索本 Room 历史和添加待办。以下工具属于项目 Lead：
  - Room 专属 MCP：`room_dispatch`（派发探路、执行或审核任务）、 `search_room_history`（检索远期讨论）与 `remember` / `forget`（项目 Room 的长期记忆）；
  - 既有编排与全局只读 MCP：`list_workspaces`、`get_session`、`interrupt`、`list_services`、`get_service_log`、`add_todo`。
  - Automations MCP：当前 Lead 可用 `list_schedules`、`create_schedule`、`update_schedule`、`delete_schedule`。项目 Room 只管理绑定项目。三项写操作都在本 Room 输入框上方请求单次审批，拒绝结果直接返回 Lead。立即运行、修改权限模式和自动批准子会话开关仅在 Automations 页面操作。
- **限制**：禁止在 `data/room/` 内直接写业务代码；凡涉及具体项目的代码调查与修改，均通过 `room_dispatch` 派往对应 `workspace` 执行，确保目标仓库的 `AGENTS.md` / `CLAUDE.md` 与技能正常加载，且不污染群聊上下文。

### 3.2 参谋成员（Advisors）
- 可用的非 Lead 成员均可担任参谋，包括 Claude (AGY)。
- 各话题的参谋使用 `data/room/<topicId>/advisors/<provider>/`。
- **严格纯脑力模式（物理关闭本地探查工具）**：
  - 禁用全部本地文件读写、目录搜索与命令执行工具；R1 无额外工具（纯看群聊上下文），R2 仅开放只读的 `search_room_history` MCP。
  - 各 Provider 侧落地方式：
    - **Claude / DeepSeek**：SDK `options.tools: []` 关闭内置本地工具（R1 不挂载 MCP，R2 `canUseTool` 仅放行 `mcp__mindeck__search_room_history`）。
    - **Codex（R2 支持切换主力、Codex 担任参谋时）**：**不能**仅靠空目录 + `sandbox: 'read-only'`（`read-only` 沙箱仍允许免审运行 `rg`、`git log` 等命令跨目录读取本机仓库）。必须复用 `apps/server/src/providers/codex/index.ts:298-306`（标题生成线程）的 `config` 覆盖方式：设 `web_search: 'disabled'`、`project_doc_max_bytes: 0`、`features.skip_host_skill_discovery: true`，显式将 `shell_tool`、`unified_exec`、`apply_patch_freeform` 等本地特性全部置为 `false`，关闭本机配置的外部 `mcp_servers`，仅挂载只暴露 `search_room_history` 的 MinDeck MCP，且 `onRequest` 拒绝任何非预期工具请求。
    - **Gemini（R2 接入时）**：独立受限策略结合 `session/request_permission` 拦截，拒绝本地读写与命令调用，仅放行 `mcp_mindeck_search_room_history`。

### 3.3 后台任务（Workers）：`scout`、`execute` 与 `review`
项目 Room 的 Lead 通过 `room_dispatch` 派工，省略 `workspace` 时使用绑定的项目路径。Global 仅用于讨论。显式传入其他已注册路径时，子会话仍归发起派工的 Room，任务卡、审批和结果随该 Room 路由。

Room 消息开头的 `$name` 会把托管 skill 正文交给本轮发言的成员。Lead 派工时可通过 `skills` 数组把指定技能随首条任务消息交给 worker。Lead、scout 与 execute 也可根据自动技能清单调用 `get_skill` 按需读取，scout 的 MinDeck MCP 工具仅此一项。

1. **`scout`（只读探路任务，免审）**
   - 用途：在讨论方案前快速摸清目标仓库的相关实现、调用链与约束，整理为精炼摘要（建议 ≤ 1500 字，明确保留关键文件路径、行号与约束依据）回流至 Room。
   - 代码调查和线上数据、接口、数据库、日志核查默认先派 Codex Scout。线程启动和恢复均要求 `sandbox: 'read-only'`、`approvalPolicy: 'never'` 和 `approvalsReviewer: 'user'`，校验通过后，每次 `turn/start` 显式传入 `{ type: 'readOnly', networkAccess: true }`。沙箱禁止写本地文件，Scout 继续拒绝文件变更和沙箱外提权请求。
   - 联网仅用于无副作用的 GET、SELECT 和日志读取。`networkAccess` 允许 TCP 连接，协议和语句的只读约束来自任务指令。仅当 Scout 报告明确的沙箱阻塞（如本机 Unix socket、SSH agent 或工具必须写临时文件）时，Lead 才直接改派 Execute，在 goal 中限定只读核查并禁止变更项目或线上数据，无需再次确认联网。
   - **R2 扩展其他 Provider 探路**：Claude / DeepSeek 在 `canUseTool` 中仅免审放行 `Read`、`Glob`、`Grep` 并拒绝 `Bash` / `Edit` / `Write`；Gemini 仅放行只读文件读取并拒绝 `write_file` / `command` / `unsandboxed`。
2. **`execute`（编码与执行任务）**
   - 用途：方案敲定后在目标项目实施代码修改、运行 `typecheck` / 测试并核对交付条件。
   - scout 与 execute 默认使用 Settings → Features → Room 的 Worker 配置，也可在派工时显式指定 Provider。execute 沿用其默认权限模式。
   - `approval` 模式下触发的审批卡与提问卡，通过 `pending_requests` 原样透传至 Room 输入框上方处理区，可在发起派工的 Room 内批准。
3. **`review`（独立只读审核）**
   - 使用 Settings 中的 Reviewer 开启全新只读子会话，检查指定工作区相对 HEAD 的未提交改动。待该工作区的执行任务结束后才能派审。任务回执送回原话题，超过 6,000 字符时保留首尾与会话 ID。

---

## 4. 发言编排与额度联动

### 4.1 出场选择与 `@` 临时点将
Room 输入框底栏的 Members 图标位于 Skill 与 Workflows 之间，选中超过一人时高亮。点击展开可用成员列表，可连续切换多位成员。Lead 带星标，运行中的成员名称显示流光。断线、保存配置和发送期间禁用成员切换。面板与 Workflows、`@` 和 `$` 补全互斥，点击外部或按 Esc 收起。

- **默认 Lead**：Global 和项目 Room 的初始选择跟随 Settings → Features → Room 的 Default lead，初始为 Codex。在某个 Room 顶栏切换 Lead 后，该 Room 记住自己的选择。首选成员不可用时，按 Codex、Claude、Gemini、DeepSeek、AGY Claude 的顺序回退；首选恢复可用后自动切回。
- **额度水位直显**：复用 `GET /api/usage` 缓存，展示各 Provider 当前主控窗口（优先周窗口或利用率更高者）的百分比；当周用量超过时间均匀参考线或利用率 ≥ 90% 时，百分比以 `--danger` 着色警示。面板只列出可用成员。
- **确定本轮出场集合 `speakers`**：
  1. 识别消息开头或空白后的 `@codex`、`@claude`、`@gemini`、`@deepseek`、`@agy-claude`、`@all`，忽略大小写。名字后紧接 `/` 或「点号 + 字母或数字」视为路径，句末 `@codex.` 和中文标点前的点名仍有效。`@all` 展开为当前全部可用成员。
  2. 消息中有有效点名，或 API 请求传入非空 `speakers` 时，只有这两处指定的成员在本轮发言，重复点名只算一次。
  3. 两处都没有指定成员时，使用面板中选中的成员（未保存过选择时仅选中当前可用的 Lead）。单轮点名保留常驻设置。Lead 入选时排在首位。
- **附件兼容处理**：用户消息支持与普通会话一致的最多 5 个附件（图片与文件）。R2 接入 DeepSeek Pro 时，若消息含原生图片且本轮出场含 DeepSeek Pro，发送前提示移除图片或取消勾选 DeepSeek。

### 4.2 同轮并发与多轮交锋
```mermaid
sequenceDiagram
    participant U as User (Room UI)
    participant H as Hub (Room Orchestrator)
    participant C as Codex (Lead)
    participant A as Claude (Advisor)
    participant W as Worker Session (Workspace)

    U->>H: "想给项目 X 加某特性，先看看现在怎么写的" (仅点亮 Codex, seq=10)
    H->>C: 同步增量 + 用户消息
    C->>H: MCP room_dispatch(mode="scout", workspace="X", ...)
    H-->>U: 追加 task.started (seq=11, 渲染任务卡 Running)
    H->>W: 启动只读探路子会话
    W-->>H: 完成探路，产出带文件路径的现状摘要
    H-->>U: 追加 task.completed (seq=12, startedSeq=11, 原卡合并更新为 Completed)
    H->>C: 自动回调探路结果
    C-->>U: 简明收尾提示 (seq=13)

    U->>H: "@codex @claude 基于上面的现状，怎么设计最稳？" (seq=14)
    par 首轮并发独立盲评
        H->>C: 补齐增量(至 seq=14) -> 独立输出方案
        H->>A: 补齐增量(含 seq=12 完整探路结果与文件位置) -> 独立输出方案
    end
    C-->>U: 流式卡片 1 (落库 seq=15)
    A-->>U: 流式卡片 2 (落库 seq=16)

    U->>H: "按讨论收敛的方案去改吧" (仅点亮 Codex, seq=17)
    H->>C: 补齐增量(含 seq=15、16 双方方案) -> 派发 execute 子会话实施
```

- **防复读提示词**：当本轮或近期上下文存在多模型发言时，Hub 注入简短规则：*“群聊中已有其他模型发言。严禁复述他人已讲清的背景与共识；若完全同意仅用一两句话表态，只输出你发现的遗漏边界、反例、风险或更简替代方案。”*
- **单卡独立控制**：同一轮并发运行的多个模型各自拥有运行状态与 `Stop` 按钮，中断某一个 Provider 只调该底层会话的 `interrupt()`，其余模型照常完成。

---

## 5. 无限时间线与上下文解耦架构

每个活跃话题保留独立时间线。底层成员按当前话题读取有界上下文，切换话题与翻阅历史相互独立。

### 5.1 存储模型（SQLite，严格只追加）

1. **`room_entries`（Room 主时间线表，不可变 Append-Only）**
   - `seq INTEGER PRIMARY KEY AUTOINCREMENT`：全局严格递增序号。**所有状态演进均追加新行，绝不原地覆写旧 `seq` 内容**。
   - `room_id TEXT NOT NULL` 指明条目归属；按 `(topic_id, seq)` 翻页和回放，单个 Room 的序号允许跳号。
   - `kind TEXT NOT NULL`：`'user'` | `'assistant'` | `'task.started'` | `'task.completed'` | `'error'`。
   - `provider TEXT`：`assistant` / `error` 时记录发言 Provider；任务条目记录执行任务的 Provider。
   - `model TEXT`：实际回复模型名快照。
   - `session_id TEXT`：对应的底层成员 `Session` ID 或后台 `Worker Session` ID。
   - `payload TEXT NOT NULL`（JSON）：
     - `user`：`{ text, attachments }`；
     - `assistant`：`{ messageId, text, durationMs, costUsd }`；
     - `task.started`：`{ mode: 'scout' | 'execute' | 'review', workspace, alias, goal, title }`；
     - `task.completed`：`{ startedSeq, mode, workspace, alias, outcome: 'completed' | 'failed' | 'interrupted', summary }`（`summary` 保存子会话最终回复的有界摘录，保留文件位置与检查依据）；
     - `error`：`{ message }`。
   - `created_at TEXT NOT NULL`。
2. **`room_members`（各 Provider 底层线程游标表）**
   - 主键为 `(topic_id, provider)`，每个话题 独立维护成员游标。
   - `session_id TEXT REFERENCES sessions(id)`：当前复用的底层原生会话。
   - `last_synced_seq INTEGER NOT NULL DEFAULT 0`：该底层会话已读到的最新 `room_entries.seq`。
   - `updated_at TEXT NOT NULL`。
3. **`sessions` 表扩展列**
   - `room_id TEXT` 和 `topic_id TEXT` 记录成员与任务会话所属 Room 和话题，普通会话为空。
   - `room_kind TEXT`（取值 `NULL` | `'lead'` | `'advisor'` | `'scout'` | `'execute'`）与 `room_started_seq INTEGER`（后台子会话对应的 `task.started` 序号）。
4. **`room_fts`（R2 引入：FTS5 全文检索虚拟表）**
   - R2 对 `room_entries` 中的用户文本、助手回复与 `task.completed` 摘要建 FTS5 索引，支撑跨周远期讨论检索。

### 5.2 按 `seq` 增量补课、有界背景摘取与静默换血

当某 Provider 被唤醒参与本轮回复时，Hub 检查其 `room_members` 记录：

1. **为什么任务完成必须占新 `seq`（关键一致性保证）**：
   - 假设 `task.started` 落在 `seq = 11`，任务运行期间用户曾唤醒 Claude（`last_synced_seq` 推进到 `12`），随后探路结束。
   - 若原地修改 `seq = 11`，下一轮点名 Claude 时查询 `seq > 12` 将漏掉探路结论，而 Lead 的简短收尾发言未必复述完整的文件路径与代码细节。
   - 追加 `task.completed` 为新行（如 `seq = 13`）后，无论参谋何时曾被唤醒，只要在任务结束后出场，`seq > last_synced_seq` 都必然包含 `task.completed` 中的原始探路结论与文件位置。
2. **判断是否需要静默换血（Rotate）**——满足任一条件即关闭旧底层会话（不动历史记录），新建底层 `Session`：
   - 尚无可复用的底层会话、上轮中断或异常结束；
   - 最近一次上下文用量达到 Lead 的 120,000 tokens 或参谋的 80,000 tokens；
   - 距上次活跃超过 **6 小时**。跨自然日仍沿用当前线程；
   - 未同步的缺席消息 `(last_synced_seq, current_seq]` 超过 **20,000 字符**（或超过 30 条）；
   - Settings 中该 Provider 的默认 `model` 或 `effort` 已改变（或 R2 切换了 Lead 身份）。
3. **新底层线程冷启动（复用有界背景摘取）**：
   - 原始历史在 50,000 字符内时完整发送。超过后保留最新两次用户发言附近的任务及最近两个回执，将更早的任务结果折叠；总上限为 150,000 字符。仍超限时保留首条用户消息开头（最多 2,500 字符），其余预算给最新记录。完整回执可按原序号查阅。
     - 首条发送给 Provider 的底层文本前置注入：`角色系统说明` + Room Instructions（如有）+ 项目记忆（仅项目 Room）+ `有界最近 Room 记录（区分用户确认、各模型建议与 task.completed 实证结果）`，同时将 `last_synced_seq` 对齐至 `current_seq`。
4. **热线程增量补课（Delta Sync）**：
   - 无需换血时，提取 `(last_synced_seq, current_seq]` 之间新增的 `user`、`assistant` 与 `task.completed` 条目（跳过纯过程态 `task.started`，若任务仍在跑则附一行运行中提示），格式化为带清晰署名的群聊增量块发送给该 Provider，随后更新 `last_synced_seq = current_seq`。

项目记忆保存在 `room_memories` 表，按稳定的 workspace ID 隔离。项目成员在冷启动或记忆变化后的下一次发言收到完整的「当前项目记忆」。Global Room 没有记忆段落。升级时，若 Room Instructions 为空，旧全局记忆按创建时间拼接迁入，随后清理旧全局行。已有非空 Room Instructions 优先保留。

项目 Lead 可调用 `remember(text)` 和 `forget(id)`。编辑和删除均校验记忆所属项目。Global Room 的 Lead 没有这两项工具。Settings → Features → Room Instructions 统一维护所有 Room 的跨项目个人背景和讨论、派工风格。活跃 Lead 与参谋下次发言时收到变更。每个成员线程记录已投递指令的摘要，清空时仅向曾收到非空指令的线程提示一次。盲评会话不接收指令或项目记忆。

### 5.3 手动开启新话题

顶栏 `+` 并行新建，底栏 `New topic` 经确认后归档当前话题并新建。关闭最后一个标签后自动补建。成员忙、待答、消息排队或任务在途时，关闭和替换均返回 409。标题取首条用户输入或工作流消息的首句。各话题的状态、时间戳、标题和已读序号保存在 `room_topics`。

按话题读取记录、恢复成员和投递任务回调。归档释放成员线程，保留可检索的历史条目。升级旧 schema 时在事务中重建时间线、全文索引和成员表。

### 5.4 远期话题回溯
- 项目 Lead 可对任务 `sessionId` 调用 `get_session` 查看工作记录。
- 为所有 Room 成员（Lead 与 Advisors）注入免审只读工具 `search_room_history({ query?, aroundSeq?, limit? })`，按调用成员的 `roomId` 搜索本 Room 全部历史或读取指定 `seq` 附近的记录，包含已归档话题的讨论。

---

## 6. 后台任务防串线与系统兼容

### 6.1 任务卡片生命周期（双事件合并渲染、定向结算）
- **单卡视觉、双事件数据**：对齐现有内置工作流（`workflow.started` + `workflow.completed` → `WorkflowCard`）：
  - `task.started (seq = S1)` 在时间线原位置渲染一张 `RoomTaskCard`；运行期间的实时状态（`Running` / `Waiting for you`）由活跃子会话状态驱动；
  - 子会话结束时写入 `task.completed (seq = S2, startedSeq = S1)`，前端按 `startedSeq` 将终态与结果摘要合并到 `S1` 处的同一张卡片上，不出现重复卡片。
- **主对话不锁死**：后台任务运行期间，用户可在主输入框继续与任意模型讨论其他想法。
- **审批与提问原地结算、不混流**：
  - 后台 `execute` 任务产生待处理的 `PendingRequest` 时，固定展示在 Room 输入框上方的待处理栏（标明所属项目与任务标题）。
  - 用户点击「允许 / 拒绝」或提交问题答案时，直接调用现有的 `POST /api/pending/:id/resolve` 结算给该后台 Worker 会话，**不会变成一条普通群聊消息污染当前正在聊的其他话题**。
- **回到 Room 验收**：
  - 本话题的任务结束后，通知所属 Room 的 Lead 核对交付条件并收尾；
  - Scout 时间线卡片不请求工作区改动，也不显示 `Changes`。Execute 时间线卡片在改动文件数大于零时显示 `Changes (N)`，点击可查看工作区 Diff 或 Discard。两种卡片都可通过 `Open session` 进入 `/s/:id` 查看完整工具步骤。

### 6.2 与现有基础设施的无损兼容
- **普通会话列表过滤**：前端 `SessionTabs`、普通会话调用的 MCP `list_sessions`过滤掉 `roomKind != null` 的会话。
- **安全锁与空闲更新不漏检**：
  - `/api/sessions` 仍包含带 `roomKind` 标记的活跃会话，因此 `scripts/launchd.sh update-when-idle` 在 Room 有模型正在回复或有后台任务运行时**会自动等待，绝不中途杀进程重启**。
  - `repositoryBusyReason` 照常扫描运行中的 Room 后台子会话，防止后台改代码期间误执行 Discard changes 或文件删除。
- **Room 通知（R3）**
  - Lead、advisor 和 worker 的阻塞审批或提问、异步提问及密钥请求立即提醒，标题带 Room 名与 provider。Lead 和 advisor 失败时也立即提醒。worker 成功、失败或中断仅更新任务卡；结果唤醒原话题的 Lead。
  - Lead 或 advisor 正常结束时，Hub 在状态落库、Room 同步回调处理完后检查收尾资格。当前话题还有未结任务，或本话题有成员运行、等待用户或排队换线程时，暂缓完成提醒。最后一个成员正常结束时，通知使用 Room 名和该轮最后一段回复。用户中断静默。并行话题独立收尾。
  - 站内提醒与浏览器系统通知消费同一条 presence `notice`，按 `room:<roomId>:<topicId>` 归并。前台正在查看该话题时静默。点击通知打开 `/room`（Global Room）或 `/room/<编码后的项目 ID>`。查询参数 `topic` 指向派工原话题。Spug 使用同一目标路径和既有的在线、锁屏判断。

---

## 7. API 与实时协议概要

| 接口 | 行为 |
|---|---|
| `GET /api/rooms` | 返回 `RoomSummary[]`，包含标识和工作区、最近落库时间与序号（`lastEntryAt`、`lastSeq`）、最近非用户记录的序号（`lastNonUserSeq`），活跃话题列表和未读数，以及最近活跃话题的单行纯文本 `lastPreview`。无记录时序号为 0，时间和预览为空。活动摘要包含审批与提问数、首个待处理请求关联的任务标题、活跃派工数与首个派工的模式、标题和状态，以及当前 Lead 和回复状态。 |
| `GET /api/rooms/:roomId` | 返回 `RoomResponse`，含 `roomId`、绑定工作区、配置、可用成员、成员与后台任务状态、待处理请求，以及最近 30 条时间线条目和 `hasMore`。无效或已移除的项目返回 404。 |
| `GET /api/rooms/:roomId/entries?beforeSeq=&limit=` | 返回该 Room 的 `{ entries, hasMore }`，默认每页 40 条，上限 200 条。客户端按 `startedSeq` 合并已经加载的任务开始与结束条目。 |
| `GET /api/rooms/:roomId/topics/:topicId/tasks` | 按派工发起话题返回全部未结算任务和最近 20 个已结算任务。每项包含开始记录、可选的结束记录及子会话是否仍可打开。归档后，历史结果仍可通过 Room 历史搜索查看。 |
| `GET / POST /api/rooms/:roomId/memories` | 列出当前项目记忆，或按 `{ text }` 新增。Global Room 返回 400。 |
| `PATCH / DELETE /api/rooms/:roomId/memories/:id` | 改写文本或删除。ID 不可见时返回 404。 |
| `PATCH /api/rooms/:roomId/config` | 更新本 Room 的 `lead` 或 `enabled`，返回 `RoomConfig`。 |
| `POST /api/rooms/:roomId/messages` | 接受 `{ text, attachmentIds?, speakers? }`，以 202 返回 `{ seq, speakers }`。 |
| `POST /api/rooms/:roomId/interrupt` | 接受 `{ provider? }`，中断指定成员或本 Room 的全部发言成员，返回 `{ ok: true }`。 |
| `POST /api/rooms/:roomId/topics` | 并行新建话题并返回 `{ id }`。 |
| `DELETE /api/rooms/:roomId/topics/:topicId` | 归档并返回可选中的活跃话题 ID。 |
| `GET /api/rooms/:roomId/topics/closed` | 按关闭时间倒序返回本 Room 最近 7 天内有用户消息或助手回复的已关闭话题，最多 20 个。 |
| `POST /api/rooms/:roomId/topics/:topicId/restore` | 恢复原话题并返回 `{ id }`。保留原记录和已读位置，历史任务结果视为已投递。重复恢复返回同一 ID。 |
| `POST /api/rooms/:roomId/topics/:topicId/reset` | 替换为空白话题并返回其 ID。 |
| `POST /api/rooms/:roomId/topics/:topicId/read` | 接受 `{ seq }`，单调推进该话题的已读位置。 |
| `POST /api/room/attachments` | 共用附件上传入口；发送消息时引用上传返回的附件 ID。 |

客户端读取快照、翻页、查看任务、发送消息、启动工作流和中断成员时使用 `/api/rooms/:roomId/topics/:topicId` 前缀，省略话题时默认取最新活跃话题。

WebSocket 在 `/ws` 接受 `{ type: 'room.subscribe', roomId, topicId, afterSeq }`。省略 `roomId` 默认订阅 Global。成功订阅后先回放所选话题中 `seq > afterSeq` 的条目，再发送当前状态；`room.unsubscribe` 取消当前订阅。无效 Room 返回 `{ type: 'error', code: 'not_found', message }`。

客户端分别通过 `room.entry` 的 `entry.roomId`、`room.state` 的 `state.roomId`、`room.delta` 顶层的 `roomId` 与对应的 `topicId` 校验归属。`room.topics` 通知客户端刷新活跃话题摘要和最近关闭列表。切换话题时重置显示和游标；每个话题 只用自己收到的条目推进游标。流式增量不落库。


---

## 8. 界面布局规范

严格遵循 `docs/ui-design-spec.md` 的深色单强调色（琥珀 `#E0A25F`）与紧凑排版约定：

1. **导航栏**：
   - 桌面主导航与移动抽屉在 Automations 下方共用 `ROOMS` 分组。Global 固定第一，所有项目与它左对齐，按最近记录时间倒序排列；空项目排在末尾，相同时间沿用项目创建顺序。仅当前 Room 高亮。
   - 每项常驻两行。首行显示名称，右侧依次取琥珀待处理数、蓝色运行点、绿色未读点或相对时间。次行依次取审批或提问、后台派工（模式、标题与额外任务数）、Lead 回复状态、本机草稿、当前话题最近动态、空状态。侧栏汇总全部活跃话题。
   - 服务端按话题保存已读位置。前台查看话题时推进该话题的游标，其他话题的未读动态保留。
   - 左侧栏优先展示 Room。两端的单行 Sessions 入口打开 `/sessions` 二级页，集中提供新建普通会话和 Active / Inactive 分组列表。
   - 已注册项目在会话列表分组头和 Projects 页都有进入项目 Room 的快捷按钮。移动端从详情返回最近停留的 Room。
2. **顶栏**：
   - 标题显示 `Global` 或当前项目别名，手机上点击标题打开导航抽屉。
   - `Lead` 选择器作用于当前 Room。桌面端（≥1024px）仅在当前 Room 有成员忙碌或有任务运行时显示状态摘要，空闲或数据尚未到达时不占位。手机端（≤1023px）省略摘要，将右侧操作组前的剩余宽度留给项目名或 `Global` 标题。
   - 桌面项目 Room 的右栏显示绑定项目的 Changes、Files、Services，右上角开关控制显隐。每个项目在当前浏览器标签页记住选中的页签，旧 Tasks 选择回退到 Changes。Global 使用整列聊天布局。项目 Room 可从顶栏打开 Project memory。
   - 桌面与手机的聊天列均在消息滚动区与输入区之间固定显示当前话题发起的未结算派工，每项一行，包含状态点、模式、标题和从派工起算的耗时。点击进入子会话。等待审批或回答时仍保留，结算后实时移除，最后一项移除后释放任务条占用的空间。历史结果在时间线任务卡查看。
3. **消息流（居中 880px 列）**：
   - 用户消息沿用靠右 `UserMessage` 气泡，`@claude` 等模型点名芯片使用高亮标签样式；
   - 助手回复采用无边框纯聊天流（不套卡片外框），与 `UserMessage` 对称在正文上方展示轻量单行署名栏（Provider 名 · 模型简称 · 时间 / 耗时 + `Copy`，流式回复中显示蓝点 `Replying…` 与无边框 `Stop`），正文复用 `AssistantMessage`；
   - 任务卡片 `RoomTaskCard`：`--surface` 底、`--border-2` 边（待审批 `--accent`、出错 `--danger-border`），展示 `Scout` / `Execute` / `Review`、项目别名、`ProviderChip`、状态点、目标与完成摘要，并提供 `Open session`。仅 Execute 时间线卡片在工作区改动数大于零时显示 `Changes (N)`。
   - 桌面顶栏的加号可并行新建话题。加号右侧的历史按钮打开 `Recently closed` 居中弹窗。多个活跃话题的标签在顶栏下方独占一行，按创建顺序从左到右排列，可横向滚动。选中弹窗中的话题会恢复并切换到原话题，同时关闭弹窗。手机从 Topics 抽屉底部的同名折叠列表恢复话题。
   - 同一轮多模型并发回复按顺序纵向排列（各自流式增长，已完成的先落款，不跳位）。
4. **底部输入区**：
   - 待处理审批/提问区（仅在后台任务 `waiting_user` 时固定浮现，内嵌原 `ApprovalCard` / `QuestionCard`）；
   - 成员出场栏（单行轻量无边框开关，选中用 `--accent-bg-2` / `--accent` 浅底高亮，展示 Lead 星标与实时额度百分比）；
   - 项目 Room 在行首或空白后的 `@` 弹出 Members 和 Files 两组，隐藏无匹配的组。成员与 `all` 按前缀匹配，文件按项目相对路径搜索。空查询或末尾的 `/` 列出该目录的直接子项，目录排在文件前。选目录可继续下钻；选文件插入相对路径及尾随空格，路径含空格时用双引号包裹；选成员插入 `@name `。上下键跨组移动，Enter / Tab 选择，Escape 关闭。Global Room 保留纯成员列表；
   - 输入框底栏左侧是附件，右侧是 `New topic` 和一个共用按钮位。有非空白文字或附件时显示 Send，运行中也可以发送追加消息；草稿为空时，运行中显示 Stop，空闲时显示禁用的 Send。点击 `New topic` 后弹出确认框，确认后归档当前话题并打开空白话题，等待连接、成员忙碌或重置请求进行中时禁用。
   - 文字草稿、已上传附件和消息引用填充按话题隔离。文字草稿使用 `draft:room-topic:<topicId>`，附件使用 `draft:room-topic:<topicId>:attachments`。

---

### Room Workflows

输入框的 Workflows 菜单在 Global Room 有两项，在项目 Room 有五项。

| 分组 | 入口 | 行为 |
|---|---|---|
| Think & Decide | Clarify | 在输入框显示模式标签，先提问、等用户回答。 |
| Think & Decide | Review & decide | 空话题填写问题，已有对话可直接选评审模型，或指定重点。有模型回复时可开启盲评。 |
| Think & Decide | New project | 仅项目 Room。填写目标即可启动，也可在第二步补充边界、原型、部署约束和评审模型。 |
| Code & Verify | Review changes | 仅项目 Room。显示 Git 变更数，派独立只读 review 审核改动。 |
| Code & Verify | Simplify | 仅项目 Room。可限定目录、模块或阶段，派只读 scout 给出精简建议。 |

**并行评审。** 空话题和常规评审使用正常成员会话，同步话题历史。盲评使用新会话，仅提供用户发言与任务结果。评审限时 10 分钟，超时按失败处理。全部评审结束后，有非 Lead 的有效回复时由 Lead 汇总一次，并指出缺席模型。用户中断后结束本轮。

**项目启动。** 已注册的空项目和空话题可以直接启动。工作区忙碌时等待已有任务结束。用户气泡只显示表单摘要，Lead 按阶段主持，每轮标进度与待确认事项。选择续接时先派 scout 核对已有文档与实跑证据。

| 阶段 | 交付与确认 |
|---|---|
| 0 · Requirements | 每轮最多四问，只补缺口。PRD 记录可观察验收标准和首版范围外；用户确认后才进入选型。 |
| 1 · Tech Stack | 记录版本、理由、弃选项。解决质疑并经用户确认后标记 Reviewed。 |
| 2 · Data & Invariants | 核对归属、权限、状态与金额等表示，经反例检查和用户确认后标记 Confirmed。此前禁止建库或写迁移；待定实体排除在骨架之外。可选参谋通过 Review & decide 在阶段 1、2 提出质疑。 |
| 3 · Vertical Skeleton | Lead 派 execute 打通一个实体的页面、接口、真实库读写和 E2E 测试。有原型时先确认设计变量，再截图比对。 |
| 4 · Engineering Handoff | 写入 AGENTS.md，CLAUDE.md 引用它，记录实际版本、实跑命令和分层边界。 |
| 5 · Handoff Report | 汇报实测结果、待定项和按依赖排序的前三个切片，停止派工。 |

## 9. 分阶段实施切片

按最小闭环优先切分，**第一片即完整验证「能否替代找项目、找会话」的核心假设**：

1. **切片 R1：单主力（Codex）+ 单参谋（Claude）端到端派活试用闭环**
   - 独立 `/room` 入口、只追加 `room_entries`（含 `task.started` / `task.completed` 双事件单卡合并）与 `room_members` 游标表；
   - 固定 `Codex` 为常驻主力、`Claude` 为纯聊参谋（关闭全部本地工具），支持芯片点亮、`@claude` 单轮临时点名、实时额度水位展示与单卡独立中断；
   - 复用有界背景摘取（参考 `apps/server/src/review.ts:47`）+ `lastSyncedSeq` 增量补课 + 超限或闲置超过 6 小时静默换新底层会话；
   - 实现 `room_dispatch(mode: 'scout' | 'execute')`：Codex `read-only` 沙箱免审探路 + `execute` 默认权限执行，后台子会话隐藏于普通会话列表但接入 `update-when-idle` 与仓库写锁，审批/提问卡透传至 Room 底部原地结算，完成后追加新 `seq` 结果记录、回调唤醒 Lead 收尾，并在任务卡直接查看工作区 Diff 或跳入 `/s/:id` 验收。
   - **试用记录要求**：用 R1 跑 1–2 周真实需求（查仓库 → 点名讨论 → 派工 → 回 Room 验收），重点记录哪一步仍不得不手动去找项目或单会话，据此校准后续切片优先级。
2. **切片 R2：全员参谋接入、主力切换与长周期检索**
   - 扩齐 `Gemini`、`DeepSeek` 参谋与 `@all`；开放 `Lead` Provider 切换（Codex 任参谋时复用 `apps/server/src/providers/codex/index.ts:301` 配置覆盖关闭 `shell_tool`、`unified_exec` 等全部本地能力与外部 MCP）；
   - 补齐 Claude / Gemini / DeepSeek 担任 `scout` 子会话的只读免审策略；
   - 引入 `room_fts` 全文检索（`search_room_history`）及项目记忆读写。
3. **切片 R3：试用断点消解、任务抽屉与通知推送**
   - 定向消除 R1/R2 试用中暴露的手动找项目/找会话断点；
   - 桌面右侧近期后台任务与改动概览抽屉；
   - 站内提醒与手机 Spug 推送降噪接入。
