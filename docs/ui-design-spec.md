# MinDeck UI 设计规范

设计稿：https://claude.ai/artifact/Q4D8So6aNPffo4oiLezwze（5 块画板：桌面会话视图、iPhone 会话列表、iPhone 会话与审批、iPhone 重连回放 + 提问、事件卡片组件表）。本文是设计稿的文字版约束，实现时以本文为准；两者冲突以本文为准并回头改稿。

## 1. 基调

- 单一深色主题。不做浅色版，不做主题切换。
- 这是一个"盯着 Agent 干活"的控制台，视觉重心在**它在等你**的时刻。整个界面只有一个强调色（琥珀 `#E0A25F`），用于主按钮和审批、提问、等待状态；其余全部灰阶 + 语义色。
- 密度偏高、字号偏小（UI 13px、消息正文 14px 桌面 / 15px 移动），信息优先于留白。
- 不用渐变、不用 emoji、不用品牌色区分 Provider、不做 toast 承载审批（审批是消息流里的卡片）。
- 前台其他会话的状态提醒使用右下角轻量通知，显示会话标题、状态和项目，可点击跳转或关闭；多条纵向堆叠，同会话只保留最新一条。使用现有 surface、border、圆角和阴影变量；审批与提问在会话消息流或 Inbox 中处理，通知本身不带操作。
  - 顶行从左到右依次为状态矢量图标、标题和关闭按钮 `×`。站内卡片标题移除开头的状态 emoji，单行显示，超长时以省略号截断。窄屏上关闭按钮保留 44 × 44 px 的点击区域。
  - 正文在顶行下方占满内容宽度，左右边缘与顶行对齐。Markdown 链接只显示链接文字，正文超过三行时在第三行末尾显示省略号。

## 2. Token

实现为 `apps/web/src/styles/tokens.css` 里的 CSS 变量，组件样式只引用变量，不写裸色值。视觉基线：系统字体、13px 基准、半透明白描边、两档圆角、琥珀单强调色、克制的悬停态（120ms 过渡）。

### 颜色

| 变量 | 值 | 用途 |
|---|---|---|
| `--bg` | `#0F1012` | 页面底 |
| `--panel` | `#141518` | 侧栏、顶栏、改动侧栏 |
| `--surface` | `#1B1D21` | 卡片、输入框、控件、菜单 |
| `--surface-2` | `#202328` | 带描边控件的悬停底 |
| `--surface-3` | `#23262B` | 用户气泡、行内代码、命令块、附件芯片 |
| `--hover` | `rgba(255,255,255,0.05)` | 无描边按钮 / 列表项的悬停底 |
| `--selected` | `rgba(255,255,255,0.075)` | 当前会话、键盘选中项（选中项再加 `inset 0 0 0 1px --border`） |
| `--border` | `rgba(255,255,255,0.07)` | 分隔线、控件描边 |
| `--border-2` | `rgba(255,255,255,0.09)` | 卡片描边 |
| `--border-3` | `rgba(255,255,255,0.13)` | 悬停描边、菜单描边 |
| `--text` | `#D5D8DD` | 正文 |
| `--text-strong` | `#F2F4F6` | 标题、品牌名、悬停后的按钮文字 |
| `--text-2` | `#9AA0A9` | 次级文字、工具名 |
| `--text-3` | `#777D86` | 说明、时间、图标按钮 |
| `--text-4` | `#5E646D` | 占位符、禁用、分组标题 |
| `--accent` | `#E0A25F` | 唯一强调色：主按钮（发送、新建、保存、弹窗确定）、审批 / 提问卡图标与芯片、选中勾 |
| `--accent-hover` | `#EFB87A` | 主按钮悬停 |
| `--on-accent` | `#1B1510` | 琥珀实心按钮上的文字 |
| `--accent-bg` / `--accent-bg-2` | 琥珀 7.5% / 12% | 琥珀卡片底、聚焦光晕 / 芯片底、选中选项底 |
| `--accent-border` / `--accent-ring` | 琥珀 28% / 42% | 琥珀卡片与次级按钮描边 / 聚焦描边 |
| `--running` / `--running-border` | `#7FA8D9` / 蓝 28% | 运行中（状态点、工具转圈） |
| `--ref` / `--ref-bg` | `#7FA8D9` / 蓝 12% | 输入框与用户消息里的 `@` 文件引用与 `#` 会话引用（`$skill` 用 `--accent` / `--accent-bg-2`） |
| `--ok` / `--ok-bg` | `#8DBB9D` / 绿 10% | 服务在线、完成、成功、diff 新增 |
| `--danger-hover` | 红 20% | 危险按钮悬停底色 |
| `--danger` / `--danger-bg` / `--danger-border` | `#D98D84` / 红 12% / 红 25% | 出错、失败、diff 删除、中断与危险按钮 |

工具、任务和会话运行中使用蓝色 `--running`。服务在线和操作成功使用绿色 `--ok`。对比度：`--text-3` 是允许的最浅正文色；`--text-4` 只用于占位符、禁用态和分组标题。

### 字体

- 正文：`-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Helvetica Neue', system-ui, sans-serif`，字重 400 / 500 / 600，不再自托管 UI 字体。
- 等宽：`'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, monospace`（`@fontsource/jetbrains-mono` 自托管），用于：文件路径、命令、session/seq/ID、模型名、额度数字、diff、附件文件名、Provider 芯片。
- 字号只用整数：10（分组标题，大写 + 600）· 11（辅助信息）· 12（次级文字、紧凑控件）· 13（UI 基准，桌面 body）· 14（消息正文、输入框）· 15 / 17 / 19（Markdown h3 / h2 / h1，桌面 h3 为 16）· 16（页面标题）。移动端 body 15。行高：UI 1.5，用户消息与输入 1.65，助手正文 1.7。
- 助手消息 B+C 阅读排版：正文、强调、标题分别用 `--assistant-text`、`--assistant-emphasis`、`--assistant-heading`。纯文本段落、列表、引用和标题最大宽 720px，外层消息列、表格和代码块可用满 880px。助手与用户消息正文桌面 14px，宽度 ≤1023px 时 15px。
- 不做字距微调；标题不用 `letter-spacing`。

### 圆角、尺寸、间距

| 项 | 值 |
|---|---|
| `--separator-gap` 4px | 消息署名、轮次落款、输入框状态栏与 Inbox 元信息的圆点两侧间距；不叠加布局 gap 或文字空格 |
| `--radius-control` 6px | 按钮、输入框、下拉、菜单项、芯片、附件、选项 |
| `--radius-card` 8px | 卡片、工具卡、审批卡、输入区、弹窗、菜单 |
| 其它 | 徽标 4px；发送 / 中断按钮 50%（28px 圆） |
| 触控目标 | 移动端 ≥ 44px；桌面按钮高 29–30px、下拉 / 输入框 32px、图标按钮 28px |
| 桌面 | 侧栏 280，顶栏 60，消息列与输入框同宽 880；助手消息、工具组、审批 / 提问 / 报错卡撑满列宽，用户气泡最大宽 660 |
| 移动 | 顶栏 48px，另加设备顶部安全区；底部安全区 30，底栏输入区最小高 44 |
| 间距阶梯 | 4 · 6 · 8 · 10 · 12 · 14 · 16 · 20 · 24 · 28 |

宽度 ≤1023px 时，标题行和卡片内的文字操作、选项芯片及行尾图标使用紧凑按钮。可见框高 30–32px，圆角 6px。常规文字按钮用 13px 字号和 10–12px 水平内边距，图标的可见框为正方形。每个控件保留至少 44×44px 的可点击区域，可见框外保持透明。同排和换行后的相邻热区都须独立。表单行内的 Save 与输入框等高，Clear 随说明文字对齐。

独立主 CTA、弹窗底栏的确认 / 取消、审批与提问卡的操作保留 44–46px 的实体按钮（弹窗底栏 44px，审批 / 提问卡主提交 46px、次操作 44px）。抽屉导航、会话列表整行以及 Room、Session 输入栏沿用各自章节的尺寸。

### 交互态

- Switch 用于表示功能、偏好或授权的启用状态，沿用所在表单的保存与确认时机。紧凑工具栏的纯图标位使用图标切换按钮；卡片和列表中的 Switch 与一次性操作按钮通过留白分组。Checkbox 用于勾选待办、列表项、群聊成员和工作流启动选项。

- 带描边的按钮 / 下拉：悬停 `--border-3` + `--surface-2` + `--text-strong`；聚焦 `--accent-ring` 描边 + `0 0 0 2px --accent-bg` 光晕。
- 无描边的图标按钮 / 列表项：悬停 `--hover`；当前项 `--selected` + 1px 内描边。
- 纯鼠标悬停反馈统一放在 `@media (hover: hover)` 内；选中、按下及键盘焦点独立生效。触屏保留显式操作入口。
- 主按钮悬停 `--accent-hover`；危险按钮是红色描边 + 红色 12% 底，不用实心红。
- 禁用态 `opacity: 0.42`。菜单弹出 110ms 淡入，`prefers-reduced-motion` 下关闭。
- 全局 `:focus-visible` 为 1px `--accent-ring` 描边，滚动条 9px 半透明白。会话列表（/sessions）与聊天消息区仅在滚动时显示滑块，停止 800ms 后隐藏；这些区域的滚动条宽度 4px（仅支持标准属性的浏览器用 thin），保留滚动条占位，避免内容宽度跳变。

### 图标

- 用 `lucide-react`，线宽 2，尺寸 12 / 14 / 16 / 18 / 20。设计稿里的 SVG 就是 lucide 风格。
- Room 与 Session 顶栏常规操作、Room 输入栏 Members / Workflows 使用共享图标按钮。桌面热区及视觉框为 28×28px。宽度 ≤1023px 时热区为 44×44px，悬停与选中底色、1px 内描边仅绘制在居中的 30×30px、6px 圆角框内。常规图标桌面 16px、窄屏 18px，导航返回 32px、新建 24px。侧栏紧凑工具键、主发送键、消息内联操作、文字页签和整行选中沿用各自尺寸与样式。
- 图标本身不承载语义色以外的颜色；图标按钮必须有 `aria-label`。

## 3. 事件 → 组件

Changes 列表不显示回退按钮；点击文件打开预览弹窗（工作区中的图片默认看当前图像，其余默认看 diff，标题栏可切换 `File` / `Diff`），diff 视图和图片预览底部均提供危险样式的 `Discard changes` 按钮。操作前使用统一危险确认弹窗，显示完整路径，并说明恢复 HEAD（含暂存区）或删除新增文件；成功后关闭弹窗并刷新。不可操作的 Git 状态或活跃任务时点击给出提示弹窗说明原因；执行失败用统一提示弹窗展示服务端错误。

Files 工具栏提供 `FilePlus` / `FolderPlus` 图标，在项目根新建文件 / 文件夹；有鼠标悬停能力时仅在悬停行上显示操作，触屏常显。目录行显示这两个入口及 `Trash2`，文件行和搜索结果显示 `Trash2`；点击或焦点停留不使操作按钮常驻。新建走统一输入弹窗，删除走统一危险确认弹窗，显示路径和永久删除范围；操作按钮与行展开 / 预览按钮独立。活跃任务、操作进行中和 `.git` 路径禁用写入，tooltip 显示原因。

统一协议 §7.2 的每个事件在 UI 里只有一种呈现。组件名即实现时的文件名。

| 事件 | 组件 | 规则 |
|---|---|---|
| `session.status` | `StatusPill` | 五态：运行中（running）、等待审批 / 等待回答（accent）、空闲（text-3）、出错（danger）。带 6px 圆点。列表项和顶栏共用。 |
| `message.*`（user） | `UserMessage` | 靠右，气泡 `--surface-3`，圆角 `12 12 4 12`。上方小字按来源显示 `You · 时间`、`From <Provider> · #来源会话标题 · 时间` 或 `MinDeck · 时间`；历史来源未知显示 `Message`。来源会话用发送时标题与 Provider，标题链接沿用 `--ref` / `--ref-bg`，长标题省略、悬停显示完整标题及 ID；无标题用短 ID。手机端上方来源（省略 `From`，标题链接无底色）与时间右对齐，时间在发送人右侧，以 `·` 分隔，标题单行超长省略；Copy 位于时间右侧，仅显示图标，点击区域 32px，复制成功短暂显示对勾；气泡下方不另设 Copy。每轮结束处的 Fork / Rewind 按钮打开统一操作弹窗。两项都保留到该轮结束。Fork 保留原会话，输入框留空。Rewind 移除后续轮次，并将被移除的首条用户消息的文字填入输入框作为草稿。最后一轮的 Rewind 置灰。出错轮次有结束锚点且后面还有轮次时也可回退。桌面仍为气泡上方单行。附件以缩略图 + 文件名 + 来源列在气泡内。 |
| `message.delta / completed`（assistant） | `AssistantMessage` | 不做气泡，也不带发送者 / 时间头部（时间由 `TurnRow` 落款承担）。流式时末尾 8×15 实心光标。行内代码用 `--surface-3` 底。 |
| 连续的 `tool.started / completed` | `ToolGroup` | 对齐 Turnwork 的命令组：一张卡默认折叠，头部两行——"Ran N tools"（运行中为 "Running N tools" + 旋转圆环）+ 最新一个工具的 `name summary`（等宽、单行省略）+ 右箭头；任一失败时边框 `--danger-border`、红叉。点开逐条列出（图标 + 工具名 + 摘要）。服务端不保存工具输出，没有可展开的正文；改动看侧栏 diff。 |
| `approval.requested` | `ApprovalCard` | 边框 `--accent`，底 `--accent-bg`。头部：警告图标 + "需要你的批准" + 工具名芯片 + 等待时长。正文**必须**完整展示 command（等宽块）、目录、原因；file-change 类型列出文件与 `+n −m`。按钮：主按钮"允许一次"（实心琥珀），次级"本会话允许 &lt;pattern&gt;"（琥珀描边），"拒绝"（灰描边）。桌面横排，空间不足时整键换行，同排等高。移动端各按钮纵向全宽排列，会话或话题授权按钮独占一行。单行标称高度为桌面 30px、移动端主按钮 46px、次按钮 44px；长授权规则可在按钮内断行，多行时随内容自然增高。不提供"永远允许"。 |
| `approval.resolved` | `ApprovalCard`（resolved） | 保留在流中，`opacity: 0.85`，边框改 `--border`，头部改为"命令审批 · 已允许/已拒绝"+ 处理设备与时间，正文只留一行等宽命令。按钮移除。 |
| `user_input.requested` | `QuestionCard` | 同琥珀卡片。头部：问号图标 + "&lt;Provider&gt; 想确认" + "单选/可多选"。选项是真实的 `<label><input type=radio|checkbox>`，选中项底 `--accent-bg-2` 边 `--accent`；末尾一个"其它"文本输入。主按钮"提交回答"。 |
| `user_input.resolved` | `QuestionCard`（resolved） | 同审批 resolved 态，正文显示所选答案。 |
| `turn.interrupted` | `InterruptedRow` | 虚线边框单行，`--surface-2` 底，方块图标 + "已中断 · 设备 · 时间"。 |
| `error` | `ErrorCard` | `--danger-bg` 底、`--danger-border` 边，标题 danger，说明 text-2（含可恢复提示）。 |
| `GET /api/usage`（5s 轮询，不走事件流） | `RateMeter` | 桌面侧栏底部、"项目 / 设置"之上，按 Provider 分组；每条：标签 `5h` / `week` + 4px 进度条（填充 `--text-2`，不用琥珀）+ 等宽 `42%` + 等宽重置倒计时 `2h14m`。周额度条上加一条比进度条高的竖线（`--text`），标出按时间均匀消耗此刻应用到的位置；用量超过竖线时填充和百分比改 `--danger`。 |
| 连接状态 | `ConnectionBanner` | Session 与 Room 共用单行浮动胶囊，采用 `--surface-2` 底、细边框、轻阴影和琥珀状态点。断线后静默等待 1.5 秒，仍在重连时显示 `Reconnecting…` 和紧凑的 `Retry` 按钮。恢复时若补发 0 条事件，直接收起；实际补发时显示 `Replayed 1 event` 或 `Replayed N events`，2 秒后收起。 |
| 附件上传 | `AttachmentChip` | `--surface-3` 底、`--border-2` 边、6px 圆角：22px 缩略图 + 等宽文件名 + 大小/进度 + 移除按钮。 |
| Provider | `ProviderChip` | 等宽、`--border-2` 描边、`--text-2`，内容 `claude · opus-5`。不上色。 |

## 4. 页面布局

### 桌面（≥ 1024）

安装的桌面 PWA 启用 Window Controls Overlay 时，品牌栏、Room 和会话详情顶栏合并进系统标题栏，高度取 44px 与系统标题栏高度的较大值。按浏览器提供的标题栏安全区域避开窗口控制按钮与 Chrome 菜单；标题和空白区域可拖动窗口，按钮保持可点击。品牌栏省略 logo、通知入口仅显示铃铛。Sessions 列表等非聊天页保留同高拖动区域；窗口窄于 1024px 时单独预留系统标题栏。普通浏览器、手机与未启用覆盖模式的 PWA 保持原布局。

三栏：侧栏 280（`--panel`，右边线）· 主区（顶栏 60 + 消息流 + 输入区）。消息流居中 880 列（与输入框同宽），上内边距 28。输入区：附件芯片行 + 提示文字，下方输入框（`--surface`、`--border-2`、12px 圆角），右侧附件按钮与发送按钮各 36px。有一轮在运行时提示"当前有一轮在运行，发送将作为追加指令排队"，顶栏显示"中断"按钮（danger 描边）。

左侧栏优先展示 Room。品牌行下方依次为 Inbox、Todos、Sessions、Automations 和 `ROOMS` 分组。Global 固定第一，项目按最近活动时间倒序，空项目在末尾按创建顺序排列。Global 与项目名称左对齐。Inbox 用琥珀角标显示待处理数，Todos 用等宽文字显示未完成数，Automations 显示下次运行时间（当天显示时刻，其他日期显示日期）。当前项使用 `--selected` 和 1px 内描边。Sessions 为单行入口，在 `/sessions` 与 `/s/:id` 高亮。导航可独立滚动，额度区和 Projects / Settings 固定在底部。

桌面 Room 顶栏仅在有成员忙碌或有任务运行时显示状态摘要。空闲或数据尚未到达时，摘要不占位。

桌面和移动端均从 Projects 页项目行的书本按钮打开 Project memory 弹窗，查看和管理该项目的记忆。

移动端（≤1023px）Room 顶栏以单行显示项目名或 Global，Lead 下拉仅显示当前选项，保留无障碍名称 `Room lead`。单话题时最右侧显示 `+`。多话题时最右侧的中性圆角框显示当前话题序号 `#N`，从 1 起按 Topics 抽屉顺序编号，其他话题运行时带蓝点，有未读时带绿点，运行优先。点击数字打开右侧全高抽屉，宽 `min(304px, 86vw)`，遮罩为 55% 黑色，160ms 从右滑入，减少动态效果时直接显示。顶部固定的 Topics 标题栏与导航抽屉品牌栏同高，右侧放置关闭按钮。中部列表独立滚动，每行依次显示状态点、弱化的等宽序号和标题。长标题在标题列内换行，当前项以浅底、细边框和高亮文字标识。关闭与行内归档按钮的触控区均为 44×44px。底部固定 `+ New topic`，留出安全区。点击遮罩、关闭按钮、按 Esc 或选中话题均收起抽屉。桌面（≥1024px）沿用横向标签栏。

Room 项常驻两行，桌面行高 44px，移动抽屉 48px。13px 名称和 11px 摘要间隔 3px，均单行省略，悬停可看全名。首行右侧只显示优先级最高的一项：琥珀待处理数、12px 蓝色旋转圆环（`Loader2`，`--running`，减少动态效果时静止）、8px 绿色实心未读点（`--ok`）或弱化相对时间（无记录留空）。次行优先显示琥珀审批／提问，其次是派工模式与标题（额外任务显示 `+N`）、Lead 回复中、本机文字或附件草稿、当前话题最近动态，最后显示 `No activity yet` 或 `New topic`。未读按浏览器记录非用户进展，首次加载以现状为已读，前台查看即清除。

桌面与手机共用 `/sessions` 二级页管理普通会话。桌面顶栏右侧提供 New session，列表列宽最多 760px、居中。Active / Inactive 分段页签使用 `--surface-2` 底，选中项用 `--surface` 和 1px 边。按工作区分组的会话列表（两个页签同一结构；分组按组内最近活动排；组头：折叠箭头 + 名称（11px 600、保留原始大小写便于识别、`--text-2`，不用 `--text-4`）+ 等宽计数，点击折叠，组间距 20，组内会话项左缩进 18 表示从属；折叠后仍露出 running / waiting_user / 未读完成 / 有草稿的项；项：标题 +`Draft` 标记（当前浏览器保存的非空白输入；清空或发送后消失，琥珀色描边芯片、600 字重）+ 时间 / Provider 名（等宽、`--text-4`、无底色，不与组头抢权重）+ 状态文字（Running 蓝 / Waiting for you 琥珀 / Error 红 / Done 绿 = 跑完后还没看过，按浏览器记在 localStorage，看过即消失；idle 已读不显示），hover 右上角出行操作：Active 是"移到 Inactive / 永久删除"，Inactive 是"移回 / 永久删除"；手机仅在 Inactive 页签常显行操作）。

首页 `/` 是 Inbox：顶栏标题 + 右侧筛选芯片（All / Blocking / Decide / Reports / Reminders / Done，选中项琥珀描边与底，数字等宽）；主区左列表 380px、右详情（内容列最大 760、居中）。列表按 Blocking → Decide → Reports → Reminders（到期待办）分段（All 时显示段标题），行：26px 图标块（审批 / 提问 / 提醒琥珀，汇报灰）+ 类型 · 来源会话标题 + 等宽相对时间，下一行标题（未处理前加 6px 琥珀圆点），再一行摘要。详情：来源会话标题 + Provider 芯片 + Open session，下接标题、Markdown 正文与原审批卡 / 提问卡（Decide 的提问卡不重复显示问题）；处理后自动选中下一条。到期待办的详情：标题、备注纯文本、项目与提醒日期、操作（Done 主按钮 / Tomorrow / Next week / Edit…）。

Todos（`/todos`）：版式同 Automations，内容列最大 760；顶栏标题 + Open / Done 芯片 + New todo。列表上方一个输入框（回车即加）。行：18px 圆形勾选框（完成后绿底白勾、标题划线变灰）+ 标题（14px 500）/ 备注首行（12px `--text-3`）/ 项目小标签 + 等宽提醒日期（到期琥珀）；桌面行尾是关联会话按钮。点行打开编辑弹窗（标题、备注、项目、提醒日期 + Tomorrow / In 3 days / Next week 快捷芯片）。

Automations（`/schedules`）：顶栏标题 + New task（描边按钮）；内容列最大 960 居中。Scheduled tasks 段：每个任务一张 `--surface` 卡片——名称（14px 600）+ 启停开关 + 独立操作组（Run now / 编辑 / 删除）；两行 12px `--text-3` 元信息（项目、等宽 Provider · 模型、周期、权限模式；等宽 Next / Last）；错误另起一行；底部分隔线下是 Recent runs 芯片（等宽 11px、`--surface-3` 底、6px 状态点）。Upcoming wake-ups 段：每行等宽琥珀时间 + note + 会话标题 + 取消。停用的任务名称与元信息 0.55 透明度。选中项底 `--surface-3`。

Room 桌面右栏沿用会话侧栏的拖拽把手，默认 380px，范围 280–720px。Room 单独记住宽度和显隐。项目 Room 的页签为 Changes、Files、Services，Services 用运行点。Global Room 以及宽度低于 1024px 的项目 Room 均隐藏右栏及开关。

Room 未结算任务固定在消息滚动区下方，与输入区左右齐平，最大宽度 880px，距下方输入区 6px。任务条使用 `--panel` 底色、1px `--border` 描边和 `--radius-card` 圆角，聊天列上方不画通栏分隔线。多行紧排，最高占聊天列的 30%，超出后内部滚动。每行依次显示 6px 蓝色运行点（等待用户时为琥珀色）、11px 等宽模式标签、12px 单行省略标题和右对齐的 11px 等宽耗时。整行可点，桌面行高 24px，手机点击区至少 44px。全部任务结算后整条移除，不留间距。

朗读入口放在普通会话的轮次落款和 Room 已完成回复的 Copy 旁。桌面悬停或键盘聚焦时显示，当前选中的消息保持可见。触屏常显，窄屏仅显示音量图标。Room 窄屏落款中，Copy 与朗读各保留 28×28px 热区，两个图标按钮之间不再加左外距。播放器与输入框左右对齐，位于消息滚动区外，Room 活跃任务条下方。底色 `--panel`、1px `--border` 描边、8px 圆角，距输入框 6px。宽度 >600px 时单行高 32px，依次为透明 28px 播放键、占余宽的单行省略标题、120–200px 进度条、11px 等宽已播 / 总长、倍速、关闭。进度轨道高 3px，拖动区高 22px，琥珀色仅用于已播段。摘要请求初始显示 Summarizing…，约 2.5 秒后显示 Generating audio…；原文直接显示 Generating audio…。加载文案占用时间位。宽度 ≤600px 时，标题与右侧时间同行，下一行是独立进度条；播放、倍速、关闭跨两行，热区至少 44×44px。关闭后收回整行。Settings → Features → Read aloud 的 Default mode 提供自动保存的 Summary / Full text，密钥沿用密钥行的 Save、显示和确认 Clear 交互。

会话顶栏的自动批准新会话按钮是持续模式开关（`aria-pressed`）。关闭时图标为 `--text-3`，开启时仅图标变为金色 `--accent`，无底色、无描边。支持悬停的设备可显示轻悬停底色，开启态图标保持金色，键盘聚焦时显示焦点环。桌面项目侧边面板展开时，面板按钮使用中性 `--selected` 底色和 1px `--border` 内描边。顶栏右侧操作组间距为桌面 6px、移动端（≤1023px）0px，移动端图标按钮各保留 44×44px 热区，相邻热区紧贴且不重叠。浏览器需要播放手势时，播放条保留就绪状态，可点击播放。

Room 输入框底栏在 Skill 与 Workflows 之间放置 Members 图标。Members 多选或展开时、Workflows 展开时，在共享视觉框内使用浅琥珀底色与内描边。成员多选面板在输入框上方 6px 弹出，沿用 Workflows 的边框、阴影与层级，手机与输入框同宽，高度按可见空间限制，内容可滚动。成员行显示 Lead 星标、运行中流光与额度风险色。手机 Room 底栏单行六列，依次为附件、Skill、Members、Workflows、New topic、发送或停止。第四列吸收余宽，按钮触控区均为 44×44px。

### 移动（< 1024，按 390 设计）

- 抽屉品牌栏和页面顶栏的内容区统一高 48px，含顶部安全区的总高为 `env(safe-area-inset-top) + 48px`，顶层页标题 16px。列表首次请求尚未完成时显示 `Loading sessions…`，后台刷新不替换已有列表；加载组件与详情共用。首次进入详情、尚无消息且连接未就绪时，显示旋转图标和 `Loading conversation…`，减少动态效果偏好下不旋转。
- 输入框状态栏使用模型显示名（如 `Opus-5`、`GPT-6 Astra`）和首字母大写的思考等级，保留原始模型 ID 用于 Provider 请求；手机已有会话隐藏独立的 Provider 名称，空会话保留 Agent / 模型切换入口。手机底部操作栏依次为上传、快捷指令、可收缩的模型信息、新开会话、发送 / 中断：上传和快捷指令按钮为 32×32px，图标保持 16px，上传图标左边缘与输入文字对齐；上传图标到快捷指令图标、快捷指令图标到模型文字的视觉间距均为 16px（含空会话切换入口）；右侧图标按钮保留 40px 点击区域，按钮间不额外留间距；中间文字过长时截尾，切换箭头保持可见，右侧按钮始终留在输入框内。上传、排队等状态提示独占下一行并允许换行。
- 顶层页左上角的菜单图标和当前页标题共用一个至少 44px 高的按钮，点击打开左侧抽屉。Inbox 或 Room 有待处理事项时，菜单图标右上角显示琥珀圆点。手机 Room 顶栏省略状态摘要，项目名或 `Global` 标题可使用右侧操作组前的全部剩余宽度，超长时截尾。
- 手机顶栏沿用无底部分隔线的样式。抽屉顶部显示与桌面共用的品牌 logo（28px）、MinDeck 和关闭按钮。主导航依次为 Inbox、Todos、Sessions、Automations 和 `ROOMS` 分组，高亮当前页。抽屉共用桌面的双行内容、状态优先级与排序；Inbox 显示待处理数；Todos 显示未完成数；Automations 显示下次运行时间。底部固定全局额度条，其下为 Projects 和 Settings。
- 手机冷启动直接打开 `/` 且当前历史条目没有 MinDeck 状态时，默认打开抽屉，背景为 Inbox。此时直接返回由系统处理；选择菜单或关闭抽屉后进入常规导航栈。深链接直接显示目标页，首次有效手势或导航交互建立移动历史栈。Inbox、Todos、Sessions、Automations、Global Room 和各项目 Room 都是顶层页。顶层页系统返回和点顶栏菜单都进入同一个抽屉位置，保留背景页面和 URL。点遮罩、关闭按钮或 Escape 回到背景页；在抽屉选另一个顶层页后，返回直接打开该页的抽屉。
- 从抽屉进 Projects 或 Settings 会保留原顶层页。详情下钻也保留每一级，例如从 Inbox 事项打开会话，两次返回依次回到事项和 Inbox。桌面和移动端的页内返回使用浏览器后退；深链没有应用内父页时用替换导航回退。
- 抽屉打开时再系统返回，抽屉保持打开，安全区上方短暂显示英文提示 `Back again to exit`。此时再返回交由浏览器或 PWA 系统处理。关闭抽屉或选择菜单可继续使用应用。
- 宽度 ≤600px 时，表单与管理弹窗自底部滑入并铺满可见视口。标题栏和操作栏分别预留顶部、底部安全区，关闭热区至少 44×44px，正文独立滚动。首次打开及键盘变化时按 `visualViewport` 同步高度与顶部偏移，输入控件字号至少 16px。减少动态效果时直接显示。平板与桌面采用居中弹窗。提示、确认和单行短输入在手机上也保持居中。
- 危险确认框默认聚焦安全操作，优先选择 `Cancel`，取消不可用或另有含义时聚焦关闭键。
- 模态表单、Changes、文件预览、嵌套图片和确认框均逐层返回；有未保存编辑时先确认。原生弹窗保留焦点隔离，支持关闭策略的浏览器将系统返回交给历史；旧浏览器的取消事件也只请求关闭栈顶。点按钮关闭后再跳转，返回仍落在原页面。底部输入区、列表和抽屉底部为系统安全区留白。
- Inbox 顶栏右侧保留新建会话，下面是横向滚动的筛选芯片和事项列表（每项最小高 64px）。详情页顶栏含返回、类型和 Open session，正文同桌面。
- Sessions 顶栏右侧是新建会话快捷按钮（图标 24px、触控区 44px），下方分组会话列表独立滚动。详情返回箭头 32px，向左偏移 7px 抵消 SVG 内部留白；删除等常规操作图标 18px，触控区 44px，会话标题 16px。
- 每次进入会话，在首次历史回放完成后定位到消息底部；后续流式输出和重连保留手动上翻时暂停跟随的行为。
- 会话页高度和顶部位置在首次布局及可见视口变化时按 `visualViewport` 同步，输入区不依赖消息加载或键盘弹出才能定位；手机输入框字号 16px，避免 iOS 聚焦自动缩放。
- 发送请求期间保留输入内容，发送按钮显示转圈并禁用重复点击，输入框暂时只读；成功回执后才清空。失败时恢复编辑，原文与当前页面的附件保留，输入框上方显示可换行的完整错误与重试提示。桌面同样处理。
- 会话页：顶栏返回（44px 触控区）+ 标题 + 状态行 + "中断"；消息流 16px 内边距；底栏：提示行 + [相机/相册 44px] [输入框 + 32px 发送]。
- 有未回答的提问时输入框禁用（`--text-4` 文案"回答上方问题，或输入新指令…"），底栏左侧提示"回答问题后 &lt;Provider&gt; 才会继续"，右侧等宽显示当前 seq。
- `ConnectionBanner` 悬浮在消息视口顶部居中，出现或收起时消息区和输入区保持原位。胶囊外仍可点击、滚动消息，抽屉与弹窗位于胶囊上方。窄屏保持单行，`Retry` 的触控区域至少 44×44px。

## 5. 实现约定

- 样式：CSS Modules（`*.module.css`）+ `tokens.css` 变量。不引 Tailwind、不引组件库。
- 组件按 §3 的名字建文件，一事件一组件；状态用 props（`state="running" | "collapsed" | ...`），不为每个状态建新组件。
- 所有可点击元素是真实 `<button>` / `<a>` / `<input>`，不在 `div` 上绑 onClick。
- 界面文案默认英文；回复与项目文档仍使用简体中文。等宽字段（路径、命令、ID）不翻译、不截断中间——过长时 `text-overflow: ellipsis` 截尾，审批卡片里的命令块例外，必须完整换行显示（`word-break: break-all`）。
- 与设计稿有出入需要改稿时，先改本文再改稿。

## 6. DeepSeek 设置与会话选择（2026-09-21）

- Claude、Codex、DeepSeek 是同级选项；设置页以轻量分组展示，内容最大宽度 800px；不使用外层卡片描边，仅在分组标题下使用分隔线，字段行上下内边距 6px、分组间距 20px。分组标题 16px / 600 / `--text-strong`，字段标题 13px / 500 / `--text`；桌面端左侧标题、右侧控件，600px 以下改为上下排列。DeepSeek 包含 API 地址、API Key、Flash / Pro 模型列表与默认权限。
- 项目页与设置页同样不套外层卡片，内容最大宽度 960px：标题行右侧放 Add project；列表为平铺分隔线行，桌面每个项目单行（别名固定 200px 列 + 等宽路径截尾 + 行操作图标），600px 以下路径换到别名下方。
- DeepSeek 的「验证连接」放在分组标题右侧，「清除密钥」作为密钥说明行的轻量文字按钮；验证结果放在分组底部，不在连接配置与模型设置之间插入独立操作行。
- API Key 默认密码形式；已保存时显示黑点占位，眼睛按钮可读取并显示原文，再点隐藏。普通设置查询不传密钥；隐藏已保存原文时从组件状态移除。支持行内保存替换与确认后立即清除，保存后恢复隐藏态。
- 验证连接使用已保存配置；保存进行中、API Key 有未保存输入或端点校验失败时禁用，尚未配置密钥时隐藏按钮。底部不显示验证费用及新会话默认值的常驻提示。
- 空会话的 Agent 切换改为三选一下拉，输入框底部菜单向上展开；已有图片草稿时先移除图片再切换。DeepSeek Pro 的图片按钮禁用并说明原因。
- 选择 Agent、模型或思考等级后，底部设置弹层保持打开，方便连续调整；保存期间仅禁用选择控件。点击弹层外、再次点击入口或按 Escape 关闭。

## 会话文件预览（2026-09-21）

- 界面新增文案使用英文。消息内本地文件链接打开原地预览弹层；图片链接显示限高缩略图。桌面宽弹层，手机适配视口；Escape / 关闭按钮 / 遮罩关闭。
- 图片支持 Fit image / Actual size；文本带行号；Markdown 与 HTML 支持 Source / Preview，HTML 默认在 iframe 中展示页面，带行号时默认源码，底部提供 Open in new tab；PDF 与音视频使用浏览器原生能力。文件预览标题栏下方显示 Mac Mini 上的完整路径，使用等宽字体，支持选中复制和长路径换行；聊天上传图片与待发送图片不展示路径。无法预览的文件展示名称、路径与操作。
- HTML 内嵌预览中的图片和图片文件链接打开上层图片弹窗；点遮罩、图片周围空白或按 Escape 返回报告并保留滚动位置。标题栏提供上一张 / 下一张、序号及原有缩放控件，左右方向键切换，首尾按钮禁用。
- 图片弹窗的视口高度和工具栏位置不随图片缩放变化，Fit / 百分比占用固定宽度。支持触控板双指缩放及放大后按住图片拖动，普通滚动平移图片，不带动底层报告。
- 操作为 Show in Finder / Download to this device，点击任一操作后立即关闭预览弹层，不等待外部应用或下载完成。Finder 按当前浏览器的目录映射交给 Mac 本地辅助应用，路径不存在时由辅助应用提示。Changes 面板点击文件即打开同一个预览弹窗。
- Settings 增加 Finder on this Mac，映射仍只存于当前浏览器，失焦或回车自动保存。详细使用说明见 `docs/file-preview.md`。
- 桌面 Composer 底部在 Start fresh 左侧紧邻放置 SquareTerminal 图标（符号自带外框），tooltip / aria-label 为 Open in iTerm2；手机不显示。点击使用当前会话 cwd 打开 SSH 终端，未配置主机时使用统一提示弹窗。Settings 的 iTerm2 on this Mac 同样失焦或回车自动保存 SSH host 到当前浏览器，不应用 Finder 路径映射。
- 终端图标左侧放置 FolderOpen 图标，aria-label 为 Open in Finder；同样仅桌面显示。点击将当前会话 cwd 按 Finder 映射交给辅助应用直接打开目录；无匹配映射时用统一弹窗提示配置 Settings → Finder on this Mac。

## Codex 模型与思考等级（2026-09-23）

- 设置页与新建会话页按所选模型展示 Reasoning effort：GPT-6 Astra / Sol 为 Low、Medium、High、Xhigh（`xhigh`）、Max、Ultra；GPT-6 Luna 无 Ultra。模型为 Default 时只提供这些模型共有的等级。
- 切换模型保留仍受支持的等级，不兼容时重置为 Default；服务端按同一份模型配置校验。
- 沿用手工维护的模型配置，依据本机 Codex 模型目录核对；Codex 的 Ultra 与底层 API effort 枚举不同。旧数据中的 `light` / `extra-high` 在 Hub 下次启动时分别迁移为 `low` / `xhigh`，其他等级不变。

## `#` 会话补全

- 复用输入框上方补全弹层，`#` 只列会话，`@` 只列文件；会话项显示 MessageSquare 图标、标题、项目、Provider、短 ID，Inactive 会话另标注状态。
- 当前项目优先，支持上下键 / Enter / Tab / Escape；引用沿用蓝色 `--ref` 配色。输入框保留 `#[标题](session:ID)` 可编辑文本，消息气泡显示可点击的 `#标题`。

## 内置工作流入口

- Workflows 使用 Workflow 图标，是整个会话的操作，不附在消息落款上。桌面放在 Composer 底部 Finder 左侧；手机放在 Commands 右侧，同时将上传图片收进 Commands 菜单，桌面保留独立上传图标。
- 空会话已连接且空闲时，消息区依次显示 Clarify an idea、Coordinate a task、Simplify project 三张起手卡。Clarify an idea 聚焦输入框并显示可取消的 Mode: Clarify 标签；Simplify project 打开只含可选 Focus 的配置。就地消息在用户气泡顶部显示模式，正文保留用户原话。
- 面板向上展开，手机与输入框同宽。SECOND OPINION 包含 Review plan、带改动文件数的 Review changes、Simplify project；THIS SESSION 包含 Clarify 和 Coordinate。空会话的 Simplify 归入 THIS SESSION，仅有改动时显示 SECOND OPINION 的 Review changes。桌面 Changes 的 Working tree 有改动时可直接进入 Review changes 配置。
- Coordinate a task 起手卡与菜单的 Coordinate 打开同一个单页表单。空会话自动聚焦必填的 Goal。已有会话默认选 Current discussion，选 New goal 才展开必填输入框。Stop at 默认 Execute & verify，可切换 Plan only。仅执行模式显示 Git changes，默认 Keep uncommitted，另可选 Local commits (no push)。
- Roles 默认 Auto (coordinator decides)，Customize 展开多选芯片 Implement、Verify、UI、Research、Review。自定义时至少选一项，零选中给出提示，可用 Use auto 切回。Constraints 是可选的两行输入框，最多 2000 字符。
- 权限区说明当前会话自动派生与结果回调的授权状态，并列出每个 Provider 的默认权限。有 approval 项时提示部分命令可能等待审批。首次用 Start & allow 直接授权，已开启时用 Start coordinating。成功后关闭面板并刷新顶栏授权图标。请求失败保留输入并显示原因。Coordinate 用户气泡顶部用琥珀色标出推进深度和适用的 Git 策略，正文只显示 Goal 或沿用讨论的短句，以及填写的约束。
- 独立任务配置显示 Reviewer 行内选择、可选 Focus 与场景快捷项、Auto-calibrate in this session；已有会话的 Simplify 额外提供 Include this conversation。支持返回列表、点击外部或 Escape 收起。连接就绪且没有后台任务的 idle / error 会话可发起工作流，其余状态在 tooltip 说明原因。
- 独立工作流在消息流的发起位置显示卡片。运行中显示蓝点、Reviewer、经过时间及 Open；待答时使用琥珀底与描边，直接展示 Inbox 问题。完成后显示绿点、摘要、可展开详情的发现清单，以及采纳、查看完整审核和收起操作。未提交清单时可展开最后回复。失败用红点，中断用灰点。自动校准开启时在卡片标明。

## 空闲更新通知

- 更新提示独立于右下角会话通知，固定在顶部栏下方居中，桌面最大宽 560px、手机两侧留 16px。使用 Application update 标签、36px 图标底座和加粗左边框；进行中为琥珀色、成功为绿色、失败为红色，复用现有语义颜色变量。包括 Update queued、Building update、Restarting MinDeck、MinDeck updated、MinDeck update failed，显示阶段时间和失败原因，不自动消失。
- 成功状态附 Refresh 按钮，由用户主动加载新界面；不自动刷新。关闭提示仅隐藏该任务的当前阶段，完成或失败仍提示；关闭状态按浏览器记住，刷新和重开页面不重复显示已关闭的结果。

## 桌面助手安装与验证

Settings → Finder & Terminal 提供独立助手安装命令和 Copy install command，命令完整换行显示，复制结果原地提示；明确在浏览器所在 Mac 的终端执行。页面只展示安装操作，不解释仓库配置、CI 或发布准备等内部原因；源码构建未配置有效仓库时提供源码安装步骤，不提供占位下载命令。

远程模式下，Finder / iTerm2 分组标题右侧分别放 Test Finder / Test SSH，使用现有次级按钮样式。测试使用已保存的本机配置，点击测试前自动校验并保存当前输入，必需字段为空或校验失败时禁用。Finder 打开映射根目录，SSH 进入 Hub folder（未填则 `/`）；界面提示在对应应用中确认结果，不声称网页检测到安装或连接成功。

Finder / Terminal 的常规打开与测试直接唤起助手，不弹出打开提示框；设置页 Nothing opens? 收纳安装、浏览器授权、挂载与 SSH 排查步骤。缺少目录映射或 SSH 主机时仍使用统一配置提示弹窗。

## 设置页改版：分类页签与自动保存

- 设置页固定顶栏下方增加 5 个横向分类页签：`Providers`（Claude / Codex / DeepSeek / Gemini）、`Features`（Session Instructions / Room Instructions / Read aloud / Reviewer / Room）、`Skills`、`This Mac`（Finder & Terminal / Finder on this Mac / iTerm2 on this Mac）、`Secrets`；沿用 Inbox / Todos 同款芯片样式，手机端单行横向滚动。通过 `/settings#desktop-helper` 跳转时自动切至 `This Mac` 并定位安装区。
- 移除页底全局 `Save changes` 按钮：下拉项选中即保存；`Permissions` 切至 `Bypass approval` 时立即弹危险确认框，确认后保存、取消则保持原值；文本输入在失焦、回车或停止输入防抖后校验保存；`DeepSeek API Key` 保留行内 `Save` 与确认后立即生效的 `Clear`。
- 顶栏右侧显示轻量保存状态（`Saving…` / 带绿勾的 `Saved`，2 秒后淡出）；各分组校验或请求错误直接在对应字段 / 分组原地显示，互不阻塞其它分组保存。
