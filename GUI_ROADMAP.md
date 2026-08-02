# GUI Coding Agent 路线图

## 定位与当前边界

GUI 不是“建立在 TUI 上”的下一层，也不调用或嵌入 TUI。GUI 与 CLI/TUI 是两个并列的前端适配器，共享同一个 Agent Core：

- AgentLoop、ModelAdapter、ToolRegistry、ApprovalProvider、Session/Event、Trajectory 等业务契约只在 Core 实现一次。
- CLI/TUI 负责终端输入输出；GUI 负责浏览器或桌面窗口中的输入输出。
- GUI renderer 不直接调用模型、不直接执行工具、不自行判断权限，也不复制 trajectory/replay 逻辑。
- GUI 发出的任务、审批回答、取消请求和设置变更必须先经过有类型、有版本的 Core API。

当前项目已经具备受控编辑工具、DeepSeek 默认与显式 MiniMax provider、trajectory/read-only replay、离线 Evaluation Harness、Action 8 编辑协议离线消融框架、Action 9 交互式离线 CLI，以及已完成的 G1–G6 本地 GUI/Electron foundation。Action 19 的持久 Thread Core 已通过严格 Host/renderer 投影接入 GUI；这不扩大 renderer、工具、网络或旧会话恢复权限。本文同时保留历史路线与仍未授权的后续能力，不能把路线图条目解释为开放权限。

## 建议架构

```mermaid
flowchart LR
    UserTTY["终端用户"] --> CLITUI["CLI / TUI Adapter"]
    UserGUI["GUI 用户"] --> Renderer["Web / Electron Renderer"]
    Renderer --> GUIAdapter["GUI Adapter / Typed Client"]

    CLITUI --> CoreAPI["Agent Core API"]
    GUIAdapter --> CoreAPI

    CoreAPI --> Sessions["Session + Context + Event Stream"]
    CoreAPI --> Approval["ApprovalProvider"]
    CoreAPI --> Loop["AgentLoop"]
    Loop --> Models["ModelAdapter"]
    Loop --> Registry["ToolRegistry"]
    Loop --> Trajectory["Trajectory / Replay Evidence"]

    Approval --> Registry
    Registry --> Tools["受控 Workspace / Edit / Command Tools"]

    MainBackend["本地主进程 / 后端"] --> CoreAPI
    MainBackend -. "仅此边界可读取环境中的模型凭据" .-> Models
    Renderer -. "不得持有模型凭据；不得直接执行工具" .-> MainBackend
```

关键约束：

1. **单一业务实现：** AgentLoop、ModelAdapter、ToolRegistry 和 Trajectory 不得在 GUI 工程中复制、分叉或重新解释。
2. **先 Web 原型，后 Electron：** 先用本地 Web UI 验证事件、审批、diff 和 session 交互；只有 Core/GUI 协议稳定后才引入 Electron 打包与 IPC。
3. **renderer 无密钥：** API key 仅允许存在于本地主进程或后端进程的环境中，不进入浏览器 bundle、renderer state、localStorage、IPC payload、日志或截图。
4. **GUI 不直接执行工具：** 所有 tool call 必须进入 Agent Core，并经过 ApprovalProvider、ToolRegistry、串行策略、工作区保护和结构化错误路径。
5. **renderer 视为低信任边界：** 所有来自 renderer 的 session id、路径、审批结果、设置和动作都要在 Core 侧重新校验。
6. **协议版本化：** 请求、事件、审批、错误和恢复消息应有 schema/version；未知版本 fail closed。
7. **工作目录先授权再使用：** renderer 只能提交由原生目录选择器或受信任 backend 生成的目录授权引用；不能把任意文本路径直接作为 `cwd`。

## 技术决策原则

- G1 使用本地 Web UI 原型：可选择轻量开发服务器与浏览器 renderer，但不应立即决定 Electron 主进程、自动更新或签名方案。
- GUI 通过 typed transport 连接本地 Core host。原型阶段可使用进程内测试 adapter 或 loopback HTTP/WebSocket；transport 不得暴露额外业务能力。
- UI 只消费 Core event stream；模型 token、tool observation、approval request、stop reason 都是有类型事件，不直接读取内部对象。
- IPC/transport 只传递最小数据。大文件内容、完整 trajectory 和敏感 tool output 默认不跨边界。
- 文件预览、diff、终端文本和 Markdown 都按不可信内容处理，必须转义 HTML、链接协议、控制字符与资源加载。
- UI 状态与持久 session 状态分层：窗口布局可以是 renderer 设置，任务事实、审批和恢复状态由 Core 持有。
- 开发与测试默认使用 FakeModel、fixture 和临时工作区。真实模型调用始终需要单独授权。

## 第一版 GUI MVP 布局

第一版参考 Codex App 的简洁工作区体验，但不追求复杂布局，只做两栏：

```text
┌────────────────────┬──────────────────────────────────────────┐
│ Projects           │ Chat                                     │
│                    │                                          │
│ 已授权项目 A       │ 用户输入                                 │
│ 已授权项目 B       │ Agent 事件                               │
│                    │ Agent 最终输出                           │
│ + 添加目录         │                                          │
│                    │ ┌──────────────────────────────────────┐ │
│                    │ │ 输入任务…                  发送 / 停止│ │
│                    │ └──────────────────────────────────────┘ │
└────────────────────┴──────────────────────────────────────────┘
```

- **左栏 Projects：**
  - 显示已经添加且仍获授权的工作目录；
  - 允许通过原生目录选择器或受信任 backend 流程添加一个目录；
  - 允许切换当前项目；
  - 默认显示项目名和“已授权目录”状态，避免在列表、通知或截图中暴露不必要的完整路径；
  - 需要排障时，完整路径只能在用户主动展开的受控详情中显示。
- **中间 Chat：**
  - 显示用户输入；
  - 显示有类型的 Agent 事件、内联工具活动摘要和最终输出；
  - 提供新建/重置会话、当前运行状态、清晰错误、保留证据提示和安全重试入口；
  - 底部只有输入框、发送与停止；
  - 发送任务时只传递 Core 分配的 project/workspace grant id，不传任意 `cwd` 字符串。
- **MVP 明确没有右栏：**
  - file inspector、diff、tool detail 和 trajectory 面板均不进入第一版；
  - 这些能力统一延后到 G3，在不扩大 renderer 权限的前提下实现。
- **MVP 也明确排除：**
  - 文件树；
  - diff、终端和 trajectory 右侧栏；
  - 复杂 tab/多面板系统；
  - Git 专用视图；
  - 插件市场。

### MVP 六项必备能力及阶段归属

| 能力 | MVP 表现 | Core 依赖 | 主要阶段 |
|---|---|---|---|
| 新建/重置会话 | 在当前项目创建空白 session；重置需确认并保留旧 run 证据 | Session protocol | G1 建壳，G2 完整验收 |
| 运行状态/停止当前任务 | 显示 idle/running/waiting approval/terminal；停止发送 cancel request | Event + Cancel protocol | G1 |
| 内联工具活动摘要 | 聊天流中显示工具名、状态和有界摘要，不展开 inspector | Event protocol | G2 |
| 写文件/Shell 审批卡片 | 对 Core 发出的 approval request 明确允许或拒绝 | Approval protocol | G4 |
| 清晰错误、证据与重试 | 错误保留原 run/stop reason/可用证据；重试创建新 run | Event + Session + Cancel/Retry contract | G2 |
| 已授权项目本地持久化 | 仅保存显示名和 backend 管理的授权目录引用 | Project/workspace grant contract | G1 |

GUI MVP 的完成线是 **G1 → G2 → G4**，其中真实 Shell/受控命令审批还必须等待 Action 13 的结构化命令协议稳定。G3 inspector 是 MVP 之后的扩展，不能为了实现写文件/Shell 审批而提前引入右侧面板。

目录授权不是路径校验的替代品。即使目录来自可信选择器，Core 在每次 session 创建、任务提交和 tool execution 时仍必须重新执行 workspace containment、protected path 和权限检查；授权已撤销、目录已移动或身份不一致时 fail closed。

---

## G1：Core Integration Contract 与本地 GUI Shell

**状态：** G1A fixture Web 原型已完成（2026-07-28）；G1B 本地
FakeModel Core Host 已实现（2026-07-29），等待后续 G2/G4 扩展

**目标：** 固定 GUI 与 Agent Core 的最小版本化契约，并用两栏本地 Web UI 原型完成“添加/切换项目—提交任务—接收事件—显示终态”的 MVP 基础闭环。

### G1A fixture prototype 证据与边界

- 已新增隔离的原生 Web 两栏原型：Projects + Chat、fixture project
  切换、六类 fixture event、输入/发送/停止/新建/重置视觉状态、空态、
  错误态、键盘焦点和窄屏单栏布局。
- renderer 仅消费版本化 `FixtureGuiTransport` view data；严格拒绝未知版本、
  未知 event 和额外字段，不接收路径、`cwd`、API key、provider state、工具
  原始参数或输出。该消费侧 contract 不是第二套 Core，Action 10 定稿后必须
  适配或替换。
- 所有不可信文本通过 DOM `textContent` 挂载，不解析 HTML/Markdown；静态
  CSP 禁止网络连接和远程资源。添加目录、发送、停止、新建/重置和审批均只
  显示“需要 Core host”，不会伪造成功。
- G1A 使用现有 TypeScript/Vitest，无新增运行时依赖；自动测试覆盖事件顺序、
  未知 event、字段 allowlist、文本转义、按钮/禁用状态、空态和项目切换视觉
  隔离。真实 session、目录授权/持久化、取消、审批和 Core event stream 属于
  G1B，继续等待 Action 10/12。

### G1B Core Host 证据与边界

- 共享 schema-v1 contract 覆盖 Project grant、Session create/reset、Task、
  Event poll 和 Cancel；request/response/event 对未知 version/type、缺失字段和
  extra field 均 fail closed。
- 受信任 Host 独占 macOS 原生目录 picker、canonical path、device/inode
  identity、FakeModel、AgentLoop、只读 ToolRegistry、AgentSession 和
  AbortController。renderer 只持有 opaque id 与最小显示信息，没有 `path` /
  `cwd` 请求字段。
- 最小 project list 与 mode-0600 backend grant vault 分离持久化；每次
  project/session/task/event/cancel 操作都重新校验 grant 与目录身份。伪造、
  过期、撤销、移动和损坏数据 fail closed。
- 持久 store 由 mode-0600 owner lock 保证单 Host；shutdown 先停止 HTTP，
  等待 mutation barrier，再释放匹配 token。崩溃遗留 lock 不自动接管，需人工
  核验清理，从而避免跨进程授权快照丢失。
- 两栏 renderer 已接通“添加/切换项目—创建 session—提交 task—消费共享
  AgentEvent 投影—显示 FakeModel 终态”闭环。重复事件忽略，gap 停止接收并
  显式报错；reset 创建新 session cursor，旧终态证据由 Host 保留。
- local HTTP Host 仅绑定 `127.0.0.1`，并校验 exact Host/Origin、JSON、
  bounded body 与随机 HttpOnly SameSite capability cookie。CSP 仅允许同源
  Core 请求和静态资源。
- G1B 不提供 allow 审批；Host 对意外 ask 默认 deny。renderer bundle 不含
  provider client、API key、ToolRegistry、Node filesystem 或 grant vault。
  默认未读取 `.env`、未调用 MiniMax。

### 前置依赖

- 必须等待 Action 10 的 Session/Event Core 接口稳定。
- 必须等待 Action 12 的 ApprovalProvider 接口稳定，即使 G1 原型暂不开放写工具。
- 可依赖现有 AgentLoop、FakeModel、ToolRegistry 和 Action 6 trajectory 契约。
- 不依赖 TUI renderer 或终端组件。

### 范围内任务

- 定义 GUI-facing Core API：
  - 列出已授权 project；
  - 请求添加目录并接收不可伪造的 project/workspace grant id；
  - 切换当前 project；
  - 创建、查看和重置 session；
  - 提交 user message；
  - 订阅版本化 event stream；
  - 请求取消；
  - 返回 stop reason 与结构化错误；
  - 接收 approval request，但 G1 可只展示并默认拒绝。
- 定义 event envelope：schema version、session id、run id、sequence、timestamp、event type 和有界 payload。
- 建立本地 Core host 与 Web renderer 的最小 transport。
- 创建两栏本地 Web shell：
  - 左栏 Projects 显示已授权目录、添加目录和切换当前项目；
  - 中间 Chat 显示用户输入、Agent 事件、最终输出，以及底部输入框、发送和停止。
- 目录添加必须调用原生目录选择器或受信任 backend 授权流程；renderer 只持有 grant id 和最小显示信息。
- 项目列表优先显示项目名，不默认展示完整路径；明确标识当前项目与授权状态。
- 由受信任 backend 在本地持久化已授权项目列表；持久记录只包含显示名和授权目录引用，不包含 API key、聊天内容或任意 renderer 提交的路径。
- 新建会话调用 Core Session protocol；重置必须确认，并由 Core 结束/保留旧 session 证据后创建新的空白 session，renderer 不自行清空业务状态。
- 运行状态完全由 Core Event protocol 驱动；停止按钮只发送带 session/run id 的 Cancel request。
- Core 根据 grant id 解析工作目录，并在创建 session、提交任务和执行工具时重新校验 workspace containment 与权限。
- 原型默认只注册安全只读工具或完全使用 FakeModel。
- 对断线、重复事件、乱序事件、未知版本和 Core 不可用给出明确状态。
- 将 Core contract 放在共享模块，CLI/TUI 与 GUI adapter 都只能引用该契约。

### 明确非目标与安全边界

- 不引入 Electron、自动更新、系统托盘或原生菜单。
- 除最小已授权项目列表外，不实现完整聊天历史/设置持久化；不实现文件树、diff/终端/trajectory 右侧栏、tool detail inspector、复杂 tab、Git 视图或插件市场。
- renderer 不导入 AgentLoop、ModelAdapter 或 ToolRegistry 实现。
- renderer 不读取环境变量、不持有 API key、不拼装模型请求。
- renderer 不接受手输路径并将其直接作为 `cwd`，也不自行判断目录是否仍获授权。
- 目录选择器授权不替代 Core 的 workspace containment、protected path 和工具权限检查。
- 项目列表不默认暴露完整绝对路径，避免日志、通知和截图泄漏不必要目录信息。
- Web 原型只绑定本机受控接口；不开放局域网或公网访问。
- 未建立 ApprovalProvider 前不得通过 GUI 开放写工具。
- live 模型默认关闭；G1 验收只使用 FakeModel。

### 验收标准

- [x] 可通过受信任目录选择流程添加一个目录，并在 Projects 左栏看到项目名和授权状态。
- [x] 可添加多个已授权目录并切换当前项目，session/task 不会串到其他项目。
- [x] 重启本地 GUI host 后可恢复已授权项目列表；持久数据只有显示名和 backend 授权目录引用，不含 API key。
- [x] 可在当前项目新建会话；重置会话需确认、保留旧 run 证据并由 Core 创建新 session。
- [x] FakeModel 下可在当前项目提交一条 Agent task，按 sequence 显示用户输入、Agent 事件和最终输出。
- [x] 运行状态来自 Core event；运行中可使用停止按钮请求 Core 取消并显示真实 stop reason。
- [x] 两栏之外不存在文件树、diff/终端/trajectory 右侧栏、复杂 tab、Git 视图或插件市场。
- [x] renderer 提交任意路径、伪造/过期 grant id 或已撤销目录时，Core fail closed。
- [x] Core 在有效 grant 下仍重新执行 workspace containment 与权限检查。
- [x] CLI/TUI 与 GUI 使用同一 Core event 类型，没有复制业务模型。
- [x] renderer bundle 中不存在模型凭据、provider client 或 ToolRegistry 实现。
- [x] 未知 schema、重复/乱序事件和断线均有确定性行为。
- [x] GUI 关闭或刷新不会让 Core 自动批准工具。
- [x] 本地 host 初始化失败时不调用模型或工具。
- [x] live model 没有被静默启用。

### 建议测试

- Core contract 编解码与 schema 兼容性单元测试。
- FakeModel + 内存 transport 的集成测试。
- 两栏布局、Projects 列表、当前项目、Chat、发送和停止的 Web component/render snapshot 测试。
- 受信任目录选择、授权撤销、过期/伪造 grant、项目切换和跨项目隔离测试。
- 已授权项目本地持久化、损坏恢复和 secret canary 测试。
- 新建/重置 session、旧证据保留、状态转换与 Cancel protocol 测试。
- 任意路径输入、`cwd` 篡改、workspace containment 与 protected path 的安全测试。
- 项目名/路径最小披露测试，确认默认 UI、日志和通知不暴露完整路径。
- 断线、重连、乱序、重复和未知事件 fuzz/表驱动测试。
- bundle 内容检查与 secret canary 测试。
- 本地接口 origin、host binding 和未授权访问安全测试。

### 并行与等待边界

- **可并行：** 用静态 fixture 开发两栏布局、Projects 列表、Chat、事件列表和错误状态。
- **必须等待：** 真实目录 grant、project 切换、session 提交、事件订阅、取消和审批接入必须等 Action 10/12 的 Core contract 稳定。
- **禁止临时复制：** 不得为了抢跑而在 GUI 内另写一套 session、event 或 approval 业务逻辑。

---

## G2：Session、Chat 与 Event Timeline

**状态：** G2 本地实现、独立安全复核与确定性离线门禁已完成（2026-07-30）

**目标：** 基于共享 Session/Event Core，完成 MVP 的会话新建/重置、聊天流、内联工具活动、清晰错误、证据保留和安全重试。

> 2026-08-01：Action 19 的长期 Thread/短期 AgentSession-Run 分层、
> Host-owned file store 与语义压缩 Core 已接入 GUI。renderer 只收到严格、固定、
> 限长的项目内 Thread 目录和脱敏 user/assistant 历史；不含 storage path、
> checkpoint/trajectory、provider state、原始工具 I/O、approval/grant、旧事件/
> Run/Session 身份或恢复执行权限。每次 continue 都接受新指令、创建新的 Session/
> Run，并重新校验当前 workspace/grant 与 fresh approval；打开历史不会续跑旧动作。
> Desktop 布局中，Thread 目录及 create/open 管理入口只位于左侧选中 Project
> 下；中间仅显示所选 Thread 的安全限长历史、该 Thread 当前进程内 Run 事件和
> 固定 composer。旧 session strip、新建/重置 session 入口不与 Thread 并存，
> 右侧 Inspector 保持独立且不变。

### 前置依赖

- G1 的版本化 Core transport。
- Action 10 的进程内 AgentSession/AgentEvent、context budget 和生命周期。
- Action 6 的 run/step/stop reason 语义。
- schema-v1 Context/Resume Core 的只读恢复候选与明确授权边界；Action 8 只提供离线消融方法。

### 范围内任务

- 展示 session 列表、当前 session、运行状态、最近活动与终态。
- 提供新建会话；重置当前会话需二次确认，并调用 Core 创建新 session，不在 renderer 内删除历史。
- 聊天区区分 user、assistant、tool observation、error 和 system notice。
- 在聊天流内显示轻量工具活动摘要：工具名、pending/running/completed/failed/denied 状态、耗时和经 Core 脱敏/限界的摘要。
- approval request 可先显示为内联等待卡片，但真实 allow/deny 行为在 G4 完成。
- event timeline 展示 run_started、模型步骤、工具请求、审批、工具结果、取消和 run_finished。
- 以 sequence 为准处理实时事件，并对 gap、重复和重连补发做显式标记。
- 支持长列表虚拟化、分页/按需加载和有界内存。
- 展示 context 使用量、压缩提示、截断说明与证据引用。
- 恢复只展示 Core 提供的恢复候选；用户确认后由 Core 创建新 run。
- 错误卡片显示结构化 error code、stop reason、保留的 run/trajectory/diff summary 引用和“证据可能不完整”状态。
- “重试当前任务”只把原始用户任务作为候选交给 Core；Core 必须创建新 run、重新读取工作区、重新评估权限，并保留失败 run 的证据关联。
- 将“当前 UI 草稿”与“已提交给 Core 的消息”区分。

### 明确非目标与安全边界

- 不从 trajectory 自行推导可执行 resume。
- 不把 assistant 文本中的伪造标签当作真实 tool/approval event。
- 不展示未脱敏 providerState、请求头或完整敏感轨迹。
- 不在浏览器存储完整 session、tool output 或恢复授权。
- 不允许编辑历史事件或改写既有 trajectory。
- timeline 完整不代表任务正确；必须与 diff、测试或 grader 证据分开显示。
- 内联工具摘要不是右侧 inspector，不展示完整文件、完整 diff、终端流或完整 trajectory。
- renderer 不得把“重试”实现为重放旧 tool call；尤其不能盲目重放写文件或 Shell。

### 验收标准

- [x] 多 session 切换不会串线或把事件归到错误 run。
- [x] 新建/重置会话都经过 Core Session protocol；重置保留旧 run 证据且产生新 session id。
- [x] gap、重复、乱序、断线重连和部分历史均有清晰 UI 状态。
- [x] cancelled、failed、max_steps 与 completed 不会显示成同一种成功状态。
- [x] 每个工具活动在聊天流中有有界内联摘要，状态由 Core Event protocol 驱动。
- [x] 错误卡片显示结构化错误、stop reason、保留证据和 evidence incomplete 状态。
- [x] 重试创建新 run 并重新走 Core 的 workspace/permission 检查，不重放旧 tool call。
- [x] context 截断/压缩和恢复候选可见且不会自动执行。
- [x] 超长 timeline 保持有界内存和可操作性。
- [x] renderer 刷新后从 Core 重新同步，不以本地缓存冒充真相。

### 建议测试

- event reducer/state machine 单元测试。
- 多 session、多 run、乱序与 gap 的 property-based 测试。
- 新建/重置会话、旧证据关联和 renderer 不可改写 session 的集成测试。
- tool activity 摘要的脱敏、大小边界、状态顺序和仿冒事件测试。
- structured error、evidence incomplete 与 retry-new-run 故障注入测试。
- 写工具/Shell 旧调用不会因 retry 被自动重放的安全测试。
- 长列表性能与虚拟化测试。
- Action 6 replay fixture 到只读 timeline 的集成测试。
- 恢复确认、取消和错误状态的 UI 测试。
- XSS、Markdown、危险链接与控制字符安全测试。

### 并行与等待边界

- **可并行：** timeline 组件、虚拟列表和各种终态可用固定 event fixture 开发。
- **必须等待：** session 生命周期、context usage 和重连补发以 Action 10 为准；恢复语义使用已完成的 schema-v1 Context/Resume Core，产品接入仍需单独 wiring Action。
- **与 TUI 并列：** TUI 和 GUI 可同时实现各自 renderer，但共享 reducer 输入契约应先由 Core 固定。

---

## G3：Workspace、File、Diff 与 Tool Inspector

**状态：** 已完成 Workspace/File/Diff 只读 Inspector（2026-07-30）；
tool/trajectory inspector、写后 Core invalidation 事件仍属后续阶段

**里程碑：** GUI MVP 完成后的扩展，不属于第一版两栏 MVP。

**目标：** 在 MVP 两栏之外首次引入后续 inspector 区域，安全展示工作区结构、文件预览、变更 diff、tool detail 和 trajectory 证据，同时让所有读取和写入继续经过 Agent Core。

### 前置依赖

- G1/G2 的 Core transport 与 session timeline。
- 现有受控 list/read/search 与 Action 4A/4B 编辑工具。
- Action 13 未来扩展的安全 Coding workflow tools；未稳定部分不可提前仿制。

### 范围内任务

- 文件树通过 Core 的有界 list API 加载，支持懒加载、ignore 状态和明确截断。
- 文件预览通过 Core read API 获取，显示路径、编码、大小和截断元数据。
- diff inspector 支持统一 diff 和 content-free workspace summary 的不同证据层级。
- tool inspector 展示工具名、经脱敏/限界的参数摘要、状态、结构化错误、耗时和结果摘要。
- trajectory inspector 只读展示 Core/Action 6 提供的有界记录或摘要，不赋予 resume 权限。
- G3 再决定 inspector 是右栏、抽屉还是独立视图；不得反向扩大 G1 renderer 权限。
- 将 apply_patch、search_replace、write_file 的不同契约和失败语义分别呈现。
- 对 `committed`、recovery details、stale target、protected path 和 symlink 拒绝使用明确状态。
- 大文本、二进制、非法 UTF-8 和超限内容只显示安全占位与元数据。
- 写入完成后由 Core 触发文件树、预览和 Repo Map 缓存失效事件。

### 明确非目标与安全边界

- renderer 不使用浏览器文件 API 绕过 Core 直接读写工作区。
- 不提供任意路径输入后直接访问本机文件。
- 不把 content-free diff 当作完整内容 diff 或正确性证明。
- 不在 GUI 内重新实现 patch/search-replace/write-file。
- 不自动展开或渲染超大、二进制、ignored、protected 或敏感文件。
- Markdown/HTML/SVG 预览不得执行脚本、远程资源或危险链接。

### 验收标准

- [ ] 所有文件与 diff 数据都有 Core 请求/事件证据，renderer 无直接文件系统能力。
- [ ] 路径逃逸、symlink、protected path 和超限错误被准确显示，不被 UI 吞掉。
- [ ] 三种编辑协议和 `committed`/recovery 语义可区分。
- [ ] 文件变化后旧预览明确失效，不显示为最新内容。
- [ ] 大仓库/大 diff 下 UI 有界、可取消并报告截断。
- [ ] 恶意文件名、文件内容和 diff 不能触发 XSS 或外部资源加载。

### 建议测试

- 文件树、diff 和 tool inspector 组件测试。
- 临时工作区 + Core API 的离线集成测试。
- protected path、symlink、UTF-8、大小和结构化错误回归测试。
- 大列表、大 diff 与取消的性能测试。
- HTML/Markdown/SVG/路径显示安全 fuzz 测试。
- Action 4A/4B 失败与恢复状态的 golden UI 测试。

### 并行与等待边界

- **可并行：** 用 Action 4A/4B 的固定成功/失败 fixture 开发 inspector。
- **必须等待：** Action 13 新工具与 Action 14 Repo Map 的真实展示必须等对应 Core contract 稳定。
- **共享原则：** GUI 只增加 view model，不改变工具输入、执行顺序或错误码。

### G3 已实现证据与保留边界

- 新增独立 schema-v1 只读 Inspector transport。renderer 请求只含
  `projectId` / `grantId` 及 Host 生成的 `inspectionId` / `entryId` /
  `previewId`；协议不存在 `path`、`cwd` 或绝对路径输入字段。
- Host 每次请求重新校验 G1B project grant，并在 Host 内解析、realpath
  containment、设备/inode 与 symlink 身份。打开新的 inspection 会使旧
  inspection fail closed；伪造/跨 project/grant opaque ID 均不可用。
- 目录按需加载，每页最多 100 项、每目录最多访问 1,000 项、每 inspection
  最多登记 1,000 个 entry。ignored、protected、symlink 和其他特殊节点仅显示
  锁定元数据，不自动展开或返回内容。
- 文件预览仅返回不超过 64 KiB 的常规 UTF-8 文本、相对显示路径、大小与
  SHA-256；二进制、非法 UTF-8 和超限文件只返回 unavailable 原因与大小。
- diff 绑定一次 Host 预览基线。文本变化返回最多 64 KiB 的统一 diff，并将旧
  预览显式标为 stale；未变化或当前内容不可安全读取时返回 content-free
  证据，明确不把摘要当成完整 diff 或正确性证明。
- renderer 只以 `textContent` 挂载文件名、内容和 diff，CSP 继续禁止远程
  资源。界面没有 edit、approval、Shell、Git、resume、Electron 或 live
  provider 控件。
- 本阶段不实现 tool/trajectory inspector，不接入 G2/G4，也没有写能力，因此
  “写后文件树/预览/Repo Map invalidation event”保留到未来写能力 Host。
- `.gitignore` 仅支持有界保守子集，复杂语法 fail closed；每个请求已有硬
  上限，但本阶段没有单独的 Inspector 用户取消控件。
- 独立只读安全审查在修复分层 ignore、diff path 控制字符、异步 project
  归属和 opaque response correlation 后未发现剩余 P0/P1/P2/P3；独立
  7 文件 / 163 测试与直接安全 probe 通过。

---

## G4：Approval 与 Command Safety UX

**状态：** 已完成（Host/Core v2、安全投影、renderer cards 与受限响应命令
已在本地离线 Host 中端到端接通；生产 GUI 仍保持默认只读工具集）

**目标：** 把 Core 的权限决策准确呈现为不可伪造、可取消、参数绑定的审批体验，而不是在 GUI 中另建权限系统。

### 前置依赖

- Action 12 ApprovalProvider、权限优先级和 session grant 契约稳定。
- G1 的 typed transport。
- G2 的内联 tool activity 与错误/证据事件。
- Action 13 的命令参数 schema 稳定后才能展示命令审批。

### 范围内任务

- 展示安全工具名/分类、精确输入与 policy digest、有效期、规则归属和
  grant scope；renderer 不接收结构化原始参数、目标路径、argv 或 cwd。
- 在两栏 Chat 内展示两类内联审批卡片：
  - 写文件：显示受控写入类别、工具名和 Core-owned exact-input binding，
    路径与原始参数留在 Host/Core；
  - Shell/受控命令：显示受控命令类别、工具名和 policy binding，
    executable/argv/cwd 留在 Host/Core，不接受 renderer 自造命令。
- 支持 Core 明确定义的 allow once、有限 session grant、deny 和 cancel。
- approval response 绑定 approval id、tool call id、参数 digest、session/run 和有效期。
- 参数或策略变化时让旧审批失效，并请求 Core 重新评估。
- protected path/命令的不可绕过拒绝显示为 policy denial，不提供“仍然允许”按钮。
- 非交互、断线、窗口关闭、超时和 session 关闭时默认拒绝或取消。
- 防止模型文本、Markdown、tool output 模仿系统审批界面。
- 允许/拒绝后将 Core 返回的真实执行状态继续显示在同一聊天流；GUI 不自行把“允许”标成“已执行”。
- 审批历史只显示 Core 审计摘要；可查看并撤销 session grant。

### 明确非目标与安全边界

- GUI 不决定 allow/ask/deny，只回传用户选择；最终授权由 Core 校验。
- 不提供全局“全部允许”或无限范围永久授权。
- 不允许 approval 跨 session、跨工作区、跨参数或过期后复用。
- 不因用户点击允许而绕过工具内部路径、编码、大小、原子写或命令策略。
- 不在 renderer 保存可复用授权 token。
- 不把自然语言风险说明作为唯一安全检查。
- 不提供终端面板、命令行模拟器、文件树、diff 右栏或 Git 视图；审批卡片只展示 Core 提供的最小必要摘要。
- 不把 Shell 审批扩张为任意 shell；只有 Action 13/Core 明确注册且通过策略的结构化命令才可进入审批。

### 验收标准

- [x] approval 与精确参数 digest 绑定，篡改或重放必定被 Core 拒绝。
- [x] 写文件和 Shell/受控命令分别使用清晰的允许/拒绝审批卡片。
- [x] 点击允许或拒绝只向 ApprovalProvider 回传选择；执行与结果完全由 Core 决定并通过 Event protocol 返回。
- [x] protected rule 无可点击绕过路径。
- [x] 断线、关闭、超时和取消不会留下可执行的悬空审批。
- [x] 模型文本和工具输出无法伪造系统级审批组件。
- [x] session grant 的范围、期限和撤销状态可见且由 Core 管理。
- [x] 批次包含写工具时仍遵守现有串行执行策略。

### 建议测试

- approval reducer 与状态机单元测试。
- 写文件/Shell 两类审批卡片的组件、键盘操作和 golden 测试。
- allow/deny 后 Core 执行/不执行的 FakeModel + ToolRegistry 集成测试。
- 参数篡改、重放、过期和跨 session 安全测试。
- 窗口关闭、断线、超时和竞态集成测试。
- 模型输出仿冒审批、视觉混淆和 XSS 测试。
- protected path/command 与规则冲突的端到端测试。
- 可访问性测试：键盘确认、焦点、危险动作不可误触。

### 并行与等待边界

- **可并行：** 使用静态 approval fixture 设计卡片、风险层级和可访问性。
- **必须等待：** 任何真实 allow/deny、session grant 或 command approval 必须等待 Action 12/13 Core contract 稳定。
- **禁止 GUI 自治：** 若 Core 不支持某种 grant，GUI 不得自行实现或缓存。

### G4 Host/Core 已实现证据与保留边界

- Approval Core 使用独立 schema version `2` 和 `/api/approval` Host endpoint；
  现有 renderer/Core schema-v1、renderer TypeScript 和生成 GUI assets 均未修改。
- pending approval 严格绑定 approval/session/run/safe tool-call/精确参数 digest/
  tool-policy digest/request expiry；permission/reason/schema/read-only/执行模式变化会使
  pending response 或已有 grant 失效，未知、额外、跨 session/run、过期和重放响应
  fail closed。
- process-local session grant 只覆盖同 session、同 tool、同 workspace-bound
  exact-input digest，期限只允许 5/15/30 分钟；每 session 最多 8 个 pending 和
  64 个 grant records。
- grant 状态可检查，撤销、过期和 session close 会在异步 tool preflight 后由
  同步 Core validator 再校验，并与 handler 进入形成同一 JS turn 的线性化点；
  普通 run 每次重新查询当前 grant，retry/recovery 强制 `fresh_only`，不把旧
  grant 当成 fresh approval。
- session reset/close/eviction 和 Host close 会拒绝 pending、撤销 active grants，
  并对 active run 发出取消；static deny、project grant revalidation 和工具内部
  protected-path/command/schema/atomic-write 检查仍在审批后执行。Host 在异步授权/
  grant revalidation 后、handler 进入前再次检查 lifecycle 与 abort；Host close
  赢得新 project-grant commit 竞态时会回滚新记录，关闭竞态默认拒绝。
- 该基础分支当时未接 renderer；下节记录的是历史 renderer-only 预工作。
  当前端到端接线证据见其后的完成记录。分层规则优先级、permanent deny、
  持久 grant、Electron 和 live provider 仍继续延后。

### G4 renderer-only 预工作证据与保留边界

- `src/gui-approval` 独立定义安全卡片 model、单调状态 reducer、UiNode
  renderer 与确定性 FakeModel fixture，覆盖 pending / approved / denied /
  expired / revoked。该目录故意不进入当前 `src/gui-prototype` build root，
  因而没有改动或伪装生成 GUI assets。
- 当前 schema-v1 适配器只使用 opaque approval/tool-call/session/run ID、
  Core tool label 与 lifecycle decision。v1 缺少 digest、expiry、grant
  scope、结构化风险和 GUI response command，因此均显示为 Approval Core
  v2 unavailable；旧 free-form summary 不进入 G4 卡片。
- 状态更新按完整 opaque identity 关联。已有 digest 可由 v1 placeholder
  升级，但不能降级或换值；terminal rollback、identity/category/tool
  冲突均保留原卡并记录有界 issue。
- pending fixture 仅渲染 disabled、无 `data-action` 的 allow-once/deny
  控件；policy denial、approved、denied、expired、revoked 都没有绕过入口。
  approved 只表示 Core 审批事实，不声称工具已执行。
- 卡片继续走现有 `UiNode` / `textContent` 路径，并对控制/bidi/Unicode
  separator、凭据模式和 UTF-8 字节长度做二次安全处理。模块无 transport、
  persistence、Node/Electron、filesystem、provider、network 或 write
  capability。
- 这是历史预工作边界；真实按钮接线现已由后续独立 G4 wiring 变更完成，
  且未把路径、原始参数、内部 grant ID 或执行权限交给 renderer。
- 独立只读审查发现并验证修复 expiry/grant/policy/source/gate 投影可变、
  U+061C/U+200E/U+200F 未可视化、orphan/conflicting v1 resolution 静默
  丢弃三类问题；复核后无剩余 P0/P1/P2/P3。

### G4 端到端接线证据与保留边界

- `/api/approval` 只接受五种 renderer-safe `gui_*` 命令：检查安全投影、
  allow-once、固定五分钟 exact-input session allow、deny/cancel 和
  revocation-only 撤销；通用 Core 决策、session close 与内部 grant ID
  从 HTTP renderer 边界拒绝。
- Host 安全投影剥离 path、summary/reason、原始 tool input/output、provider
  state 与内部授权 ID。pending 与 grant 的 tool/category、call/policy digest、
  时序和状态经过严格 schema/语义解码；同工具 grant 以安全 digest 前缀区分。
- renderer 每次动作从当前内存卡片恢复完整 approval/session/run/tool-call/
  call-policy digest/expiry binding，不信任 DOM 中的 digest。Host 在决策前
  再校验 project grant、pending、session/run/Host liveness；ToolRegistry 在
  handler 前继续执行 current policy、trusted preflight、authorization、
  cancellation、protected-path/tool checks。
- 最新权威快照遗漏或绑定冲突会立即把旧 pending 标为 withdrawn；过期、
  revoked、传输/schema 错误均没有可点击授权或撤销入口。cancel 只显示为
  审批拒绝与 run 取消请求，run 终态仍等待 Core event；approved 也不表示
  handler 已完成。
- 确定性 FakeModel/offline tests 覆盖 stale/mismatched/replayed/expired/
  revoked/policy-denied/project-grant 与 Host/session close races、cancel、
  retry/recovery fresh approval、用户可见终态和同工具多 grant 区分。
- 默认 GUI Host 仍只注册 read-only tools；写入/受控命令 ask 场景只在离线
  注入测试工具中验证。未加入 persistent grants、permanent deny、Electron、
  live provider/network、G5 wiring 或 G3 broad tool/trajectory inspector。

---

## G5：Persistence、Replay 与 Settings

**状态：** G5 的 Context/Resume、Replay、Settings 与 secure local export
桌面接线均已完成；独立 Context/Resume checkpoint 数据契约预研
已于 2026-07-30 完成，Host-owned file-backed checkpoint store 里程碑已于
2026-07-31 完成并通过当前 G4/QA `main` 上的隔离集成验证；fixture/source-only
只读 replay presentation 与 renderer-only display preference contract 同日
完成，Host-only checkpoint list/open catalog 与 browser-safe strict replay
contract、constrained same-origin transport source、optional Host-owned local
Core endpoint、read-only browser list/open wiring 与 renderer-memory-only
display preference browser wiring 也已完成；default local Host runtime 现已
注入固定私有目录的 read-only catalog，renderer-memory replay session filter
也已完成。共享 schema-v1 Context/Resume Core foundation 于 2026-07-31
完成，覆盖 trusted Session checkpoint capture、shared settings、Core delete
与 fresh-run executable recovery。其 local Host、browser、TUI、HTTP 与
Electron 第五路 IPC 产品接线已于 2026-07-31 完成；secure local export
随后以第六路专用 IPC、原生 save picker 与显式敏感内容确认完成。live
provider 仍未接入，G7 的发布授权边界见下文。

**目标：** 为 GUI 提供可恢复的本地窗口/session 体验、只读 replay 和分层设置，同时保持 Core 为任务事实与敏感配置的唯一权威。

### Context/Resume persistence prework 证据与边界

- 新增 schema-v1 checkpoint 数据模型、严格解码、规范化 SHA-256 损坏检测、
  有界 retention、只读 replay 投影和 crash-recovery candidate 表示。
- replay 的模型、工具和工作区写能力固定为 false；模块没有
  resume/restore/execute 或文件写入 API。
- crash candidate 固定为 blocked，要求新 run、明确确认、新指令、新审批、
  workspace/grant 重校验；不恢复 provider state、approval、grant，也不重放旧
  tool call。
- 最终门禁通过 Node 20.19.5 typecheck、1 file / 20 focused tests、
  `./init.sh` 25 files / 349 deterministic offline tests、FakeModel demo、GUI
  build 和 diff hygiene。独立只读复核无剩余 P0/P1/P2/P3。
- 该预研不包含 file-backed store、原子写/锁/持久 durability、settings、
  migration、delete/export、真实 cross-process resume、GUI 接入、Electron、
  网络或 MiniMax。下方完整 G5 验收项仍保持未完成。

### File-backed checkpoint store 证据与边界

- 在现有 schema-v1 contract 下新增独立本地 store：只接受已 seal 的
  checkpoint，并提供确定性的 write/list/read/delete/retention；列表只返回
  opaque ID 与有界 metadata，不返回 storage path。
- storage/checkpoint/quarantine 目录固定 mode-0700，metadata/owner-lock/data/
  temp/tombstone/quarantine 文件固定 mode-0600。跨进程单 owner lock 对 live
  owner 和 stale lock 都 fail closed；进程内所有操作通过同一 barrier 串行化。
- checkpoint 写入使用同目录 exclusive temp + file fsync + 原子 no-clobber
  commit + directory fsync；删除先原子改名为 tombstone。启动时丢弃未提交 temp、
  完成 tombstone 清理，commit 后清理失败显式标记 `committed: true`。
- 每次 scan/read 都重新验证文件类型、权限、UTF-8、大小、strict schema、
  cross-reference 和 SHA-256 integrity；损坏 checkpoint 与异常 regular entry
  在返回前移入最多 200 files/16 MiB 的私有 quarantine。retention 复用既有
  hard caps 和 newest-first 排序，不扩大 checkpoint 上限。
- store metadata 单独版本化：malformed metadata 隔离后只重建已知 v1 envelope；
  未知正整数版本默认 `MIGRATION_REQUIRED`，只有显式 migrator 返回严格当前
  metadata 才能继续；version/migration 检查先于 v1 temp/tombstone/quarantine
  与权限修复。
- Node 20.19.5 focused gate 通过 2 files / 38 tests；最终 `./init.sh` 通过
  typecheck、28 files / 395 deterministic offline tests 与 FakeModel demo。
  GUI build、diff/JSON/Harness/scope gates 通过；独立只读复核最终无剩余
  P0/P1/P2/P3。
- 该 store 仍未被 `agent-session.ts`、`events.ts`、GUI transport/state/renderer、
  `local-core-host.ts`、trajectory 或 live runtime 导入；没有 resume executor、
  settings、export、Electron、provider/network 或 persistent grants。

### Read-only replay presentation 证据与边界

- 新增独立 `src/gui-replay` source-only 视图，只消费既有严格验证后的
  `SessionCheckpointReplayResult`。它显示 recovered message、context boundary、
  run stop/evidence availability、replay issue 和 blocked recovery candidate。
- complete、partial、corrupt/unknown-version 都有诚实状态；无效输入只显示 decoder
  issue，不显示原始 payload。消息通过 `UiNode.text` 挂载并标注可能敏感。
- 每个根视图固定声明不执行 model/tool、不修改 workspace；没有 button、
  `data-action`、path、store/trajectory/approval/export/provider API 或 resume
  function。checkpoint 没有 diff 字段时明确说明需未来 Host read-only inspector，
  不伪造 diff summary。
- Node 20.19.5 focused gate 通过 2 files / 24 tests；`./init.sh` 通过 typecheck、
  31 files / 416 deterministic offline tests 与 FakeModel demo；GUI build 无
  asset diff；独立 checkpoint/store/view gate 通过 4 files / 54 tests。静态
  capability/shared-contract/Harness gates 通过，复核无剩余 P0/P1/P2/P3。
- 该视图尚未接入 browser app、Host、transport、Session/Event、file store 或
  trajectory reader，也不提供 controlled list/open、settings、delete/export
  或 executable resume。

### Renderer-only display preference 证据与边界

- 新增独立 `src/gui-preferences` schema-v1，只包含闭合枚举的 theme、font scale
  与 panel layout，JSON 上限 4 KiB。它不是共享 Core/provider/tool settings。
- malformed、oversized、unknown-version/field、missing、invalid 都整份回退到
  fresh safe default；不保留部分有效值。unknown version 先于当前 v1 字段处理，
  issue 不回显不受信字段名/值。
- projection 只生成固定 `data-*` enum attribute；reset 只返回新的显示默认值，
  不删除或修改 Core session/checkpoint。实现无 `Buffer`/Node、任意 CSS/HTML、
  path/key、storage、IPC/HTTP、Host 或 capability API。
- Node 20.19.5 focused gate 通过 1 file / 9 tests；`./init.sh` 通过 typecheck、
  32 files / 425 deterministic offline tests 与 FakeModel demo；GUI build 无
  asset diff；独立 presentation gate 通过 4 files / 39 tests。复核发现并修复
  browser byte counter 与诊断/version-order 问题，最终无剩余 P0/P1/P2/P3。
- persistence/migration/atomic write/concurrent window merge、settings 页面与共享
  business schema 仍等待未来独立 Core/Host review。

### In-memory display preference browser wiring 证据与边界

- browser prototype 只在 renderer 内存保存一份 display projection，并提供固定
  theme、font scale、panel layout 枚举按钮与 display-only reset；页面重载后按
  设计回到 safe default。
- 所有 DOM-originated change 必须是 exact `key`/`value` 两字段且命中闭合枚举。
  forged key/value、extra field、getter 或无效 current state 都整份替换为 fresh
  safe default；不保留 partial value，也不修改 Core state。
- view 只发出固定 `data-gui-theme`、`data-gui-font-scale` 与
  `data-gui-panel-layout`；CSS 仅实现 deterministic light/dark/system theme、
  font scale、balanced/focused layout 与 mobile single-column override，不接受
  任意 CSS/HTML。
- GUI build 显式编译 Node-free preference source。focused gate 通过 3 files /
  27 tests；`./init.sh` 通过 typecheck、38 files / 471 deterministic offline
  tests 与 FakeModel demo；独立 preference/replay/G4/Host safety gate 通过
  8 files / 98 tests。build/manifest/diff/shared-hotspot/capability/Harness gates
  通过，复核无剩余 P0/P1/P2/P3。
- 本里程碑没有 local/browser/file storage、shared settings persistence、
  migration、Host/Core/session/checkpoint/approval/grant/provider/tool mutation、
  Electron、外部网络或 live provider。

### Host-only checkpoint replay catalog 证据与边界

- 新增独立 `HostCheckpointReplayCatalog`，受信 Host 传入私有 store root；list
  按 newest-first 汇总为每个 session 一个最新 project/session/checkpoint/digest
  binding，不返回 message 或 path。
- open 只接受精确闭合 request，store 重新验证文件/权限/上限/schema/reference/
  integrity 后再比对完整 binding。digest 仅防 stale selection，不是 MAC、grant
  或 authorization；未来 runtime 必须先重校验 current project grant。
- GUI-safe projection 保留有界 sensitive-possible message/context/issue 与 run
  stop/evidence availability，但移除 trajectory handle、recovery candidate/source
  handle、raw integrity 和 storage path。recovery 只返回 count 与 fixed blocked/
  fresh-only 要求；model/tool/workspace/resume/delete/export 固定 false。
- public API 只有 `listSessions`、`openReplay`、`close`，没有 write/delete/
  export/resume/approval/grant/trajectory 操作。当前未被 `local-core-host`、HTTP、
  transport、browser、Session/Event、approval 或 trajectory 导入。
- Node 20.19.5 focused gate 通过 3 files / 47 tests；`./init.sh` 通过 typecheck、
  33 files / 434 deterministic offline tests 与 FakeModel demo；GUI build 无
  asset diff；独立 store/catalog/Approval Core gate 通过 4 files / 68 tests。
  复核最终无剩余 P0/P1/P2/P3。

### Browser-safe replay contract 证据与边界

- 将 catalog/list 与 replay/open projection 抽到 Node-free schema-v1 contract；
  JSON 分别有 64 KiB/512 KiB cap，所有对象 exact-field，字符串/数组/计数沿用
  checkpoint hard limits，timestamp 要求 canonical。
- list 必须匹配 current expected project，session 最新项必须 newest-first 且不
  重复；open 必须匹配完整 project/session/checkpoint/digest。未知 version 在
  current-v1 字段解释前失败，未知 authority 字段与 raw value 不进入 error。
- renderer 侧重新校验 history/issues、blocked recovery equivalence、run/context
  chronology、所有 capability=false；Host catalog 真实输出必须通过该 decoder。
- 该 contract 无 Node/Buffer、fetch、endpoint、storage 或 browser state/view；
  digest 仍只是 stale response binding，未来 Host current project grant 不能省略。
- Node 20.19.5 focused gate 通过 3 files / 40 tests；`./init.sh` 通过 typecheck、
  34 files / 445 deterministic offline tests 与 FakeModel demo；GUI build 无
  asset diff；独立五文件 safety gate 通过 62 tests。复核最终无剩余
  P0/P1/P2/P3。

### Constrained replay transport 证据与边界

- 新增 exact schema-v1 command/response envelope：list/open 都绑定 unique
  requestId 与 current project/grant，open 再绑定 session/checkpoint/digest；
  response 必须匹配 kind 和完整 current request。
- renderer transport 只有 `listSessions`/`openReplay`，固定 POST
  `/api/checkpoint-replay`，`mode`/credentials same-origin、redirect error、
  cache no-store；JSON body 以 fatal UTF-8 streaming reader 限制在 520 KiB。
- Host error 只有 closed code，显示文案由 renderer 本地生成。响应仍经过 strict
  catalog/replay decoder；AbortSignal 贯穿，且不存在备用/external endpoint。
- 所有 `fetch` 测试均为 mock；当前没有 Host endpoint、browser app import 或
  socket。Node 20.19.5 focused gate 通过 2 files / 18 tests；`./init.sh` 通过
  typecheck、35 files / 452 offline tests 与 FakeModel demo；独立五文件
  transport safety gate 通过 34 tests。复核最终无剩余 P0/P1/P2/P3。

### Host-owned replay endpoint 证据与边界

- `LocalGuiCoreHost` 只严格解码 list/open replay command；catalog 通过可选
  Host-only dependency 注入，默认 runtime 不构造 store、不接受 renderer path。
  未注入时固定返回 `STORE_UNAVAILABLE`。
- 每次 list/open 在 catalog read 前后都重校验完全相同的 project/grant。
  forged、revoked、invalid 或 grant store close 都只映射为
  `PROJECT_GRANT_REQUIRED`；read 中 revoke/Host close 赢得竞态时不返回敏感
  replay projection。
- catalog 生命周期归 Host；幂等 async close 释放 owner lock，HTTP shutdown
  同时等待 Host/catalog 与 server close。catalog/store 内部错误只出 closed
  code，不泄露 path、原始错误或未验证内容。
- 固定 `/api/checkpoint-replay` 复用现有 loopback-only exact Host/Origin、
  JSON content type、HttpOnly SameSite capability cookie、64 KiB request body
  与 no-store response gate。没有备用 endpoint 或 external URL。
- focused 4 files / 32 tests、`./init.sh` 36 files / 457 deterministic offline
  tests 与 FakeModel demo、GUI build zero asset diff、independent Host/
  Approval/store/replay 7 files / 92 tests 均通过。受限 sandbox 首次因本地
  loopback listen `EPERM` 失败，同一纯本地门禁解除限制后通过；最终无剩余
  P0/P1/P2/P3。
- 该 endpoint 里程碑完成时 browser app 尚未 import replay transport；后续接线
  见下一节。Session/Event Core 未写 checkpoint，executable resume、delete/
  export、Electron、外网与 live provider 继续缺席。

### Read-only replay browser wiring 证据与边界

- replay state 与 `CoreGuiState` 分离，只在 renderer 内存保留当前选中 project
  的一份 replay evidence；project/grant 切换与 catalog refresh 立即丢弃已打开
  的敏感内容，不为每个项目建立第二份 session 数据库。
- list/open completion 必须匹配 exact project/grant/generation。DOM 只携带一个
  opaque checkpoint ID；完整 project/session/checkpoint/digest binding 从当前
  strict-decoded catalog 内存重建，伪造/过期 DOM 值不能提供 digest、grant、path
  或 endpoint。
- renderer 默认不读取。list 由用户明确触发；open 前明确提示可能包含敏感任务
  文本。内容走 `UiNode.text`/`textContent`，按钮 focus 可恢复；opened view 没有
  resume/delete/export/approval/send/model/tool/workspace action，recovery 固定显示
  blocked/fresh-only。
- GUI build 只 allowlist browser-safe replay contract、transport、state 与 view；
  旧 Node/persistence checkpoint view 不进入 bundle。生成 assets 无 Node、
  persistence、provider、browser storage、Electron 或外部 URL capability。
- focused browser/prototype 2 files / 20、combined replay 5 files / 41、
  `./init.sh` 37 files / 465 deterministic offline tests 与 FakeModel demo、
  independent replay/Host/Approval 10 files / 105 tests 均通过。GUI build/
  manifest、固定 endpoint、scope/capability/diff 与 harness 100/100 通过；最终
  无剩余 P0/P1/P2/P3。
- browser 接线完成时 default `main.ts` 尚未注入 catalog；后续 default Host
  composition 见下一节。Session/Event Core 仍未写 checkpoint；executable
  resume、delete/export、settings persistence、Electron、外网与 live provider
  继续缺席。

### Default Host-owned read-only replay runtime 证据与边界

- 新增不打开 socket 的 Host resource composer：沿用现有 project grant store，
  并从受信 Host storage root 下固定私有 `session-checkpoints` 子目录打开
  `HostCheckpointReplayCatalog`。renderer request 无法选择或获得该 path。
- default `main.ts` 只接收 composer 返回的 Host 与 inspector。startup failure
  清理已获取资源；shutdown 先关闭 Host/catalog 再关闭 grant store；close 幂等，
  cleanup failure 不会被成功退出码掩盖，signal 只输出 generic local diagnostic。
- 真实 sealed checkpoint 经 default composition 的 exact project/grant-bound
  list/open 成功往返，response 不含 storage root 且 model/tool/workspace/
  resume/delete/export capability 固定 false。catalog lock contention 会释放 grant
  lock；owner-lock close failure 仍先释放 replay lock 并显式失败。
- focused gate 通过 3 files / 31 tests，继承 loopback endpoint 通过 1 / 5；
  `./init.sh` 通过 typecheck、39 files / 475 deterministic offline tests 与
  FakeModel demo；独立 runtime/endpoint/catalog/store/Core/Approval/renderer
  safety gate 通过 8 files / 98。GUI build zero asset diff，shared-hotspot/
  capability/Harness gates 通过，复核无剩余 P0/P1/P2/P3。
- 默认 catalog 只读取已 seal evidence；Session/Event Core 仍无 checkpoint
  writer，因此 fresh install 为空。没有 executable resume、delete/export、
  settings persistence、Electron、外网或 live provider。

### Renderer-memory replay session filter 证据与边界

- 在当前 project 严格 decode 后的 catalog 上新增固定 filter：
  `all`、complete history、partial history、interrupted lifecycle。筛选只发生在
  renderer memory，不调用 Host、不修改 Core state 或 operation generation。
- 同一 exact project/grant refresh 保留 filter；project/grant 切换重置为 all。
  forged 或 runtime-unknown value 回退 all 且不保留；open binding 只能从当前
  filter 实际代表的列表重建。
- DOM 按钮只带 closed filter enum，不带 path、grant、digest、session authority
  或 message content，也不新增 resume/delete/export/approval/send/model/tool/
  workspace action。
- focused gate 通过 3 files / 25 tests；`./init.sh` 通过 typecheck、40 files /
  480 deterministic offline tests 与 FakeModel demo；独立 filter/browser/
  contract/transport/Host/runtime/Approval/prototype safety gate 通过 8 files /
  73。GUI build/manifest、authority-hotspot zero-diff、capability/Harness gates
  通过，复核无剩余 P0/P1/P2/P3。
- 本项只是 presentation filter；没有 Session checkpoint writer、server-side
  search、executable resume、delete/export、settings persistence、Electron、
  外网或 live provider。

### Context/Resume Core foundation（2026-07-31）

- 未来依赖已由共享 schema-v1 `ContextResumeCore` foundation 固定：sealed
  checkpoint 只能从 Core 持有的完整 committed `AgentSession` 状态、context
  boundary 与 Core-observed run reference 生成；renderer 不能提交 checkpoint
  JSON、消息、路径、tool call、approval、grant 或 provider state。
- crash-boundary checkpoint 对 in-flight 指令/tool call 不伪造记录，明确标记
  `unclean_shutdown` 与 `evidence_unavailable`，并只生成 blocked candidate。
- executable resume 与 read-only replay 是两个独立 API。resume 需要完整 opaque
  binding、明确确认、新指令，重新校验 current workspace/grant，预分配新 run，
  新建 approval session，并只恢复 bounded user/assistant 文本；不恢复 provider
  state、旧 approval/grant/tool call 或进程内 recovery authority。
- 单一 shared settings schema 只含 context hard-bound narrowing 与 terminal
  checkpoint 开关；v0 migration、unknown-version non-writable safe default、
  malformed safe default、revision CAS、mode-0600 atomic write 与 post-commit
  failure 语义已定义。它不包含 renderer display preference 或权限配置。
- Core-owned session delete 需要确认、idle session、两阶段 grant revalidation，
  与 capture/resume 串行，并删除 exact-session checkpoints；partial delete
  返回 committed count。
- Foundation 当时未接入 browser/HTTP/IPC/Electron；后续独立 product-wiring
  Action 已完成这些接线，仍不包含 export/download、外网或 live provider。

### Context/Resume product wiring（2026-07-31）

- default local Host 只打开一份固定私有 checkpoint store，由 Core writer 与
  non-owning read-only replay catalog 共享；shared settings 位于另一个固定私有
  child。renderer 不提交或接收任何 storage path。
- 新 Host Session 在对外可见前 attach；普通终态 capture 遵循当前 Core 设置，
  shutdown 对 active run 先写 crash-boundary 再 abort。恢复 Session、fresh
  approval 与 controller 由 Core 创建，并在执行前通过 trusted object hook
  接入现有 safe GUI event/approval runtime。
- browser 提供严格 settings、blocked candidate、fresh instruction、二次确认与
  session delete 控件；保存的普通 session 只能从用户显式加载的 read-only
  replay metadata 重建 opaque 删除选择。renderer DOM 不能提交 checkpoint
  JSON、path、run/tool/provider/approval/grant authority。
- fixed `/api/context-resume` 复用 loopback capability gate；Electron preload
  增加唯一第五个 sender-bound bounded invoke route。TUI adapter 使用同一
  schema-v1 Core contract，并要求候选选择、新指令和精确 `RESUME` token；不会
  静默启用 live MiniMax。
- real disposable ad-hoc-signed Electron package smoke 已验证五路 bridge、
  settings/candidate projection、FakeModel terminal、no renderer Node、
  no-network CSP、navigation deny、forged path reject 与 approval allowlist。

### 剩余 Roadmap 的依赖与授权边界

- 本次 audit 记录加入前，`feature_list.json` 的 43 个已命名 delivery 条目均为
  `done`，但这只表示已定义的 local milestone 已完成，不表示未来 G5–G7 产品
  范围自动完成或获得授权。
- Session checkpoint writer、shared settings business schema、Core-owned
  delete 与 executable resume 的共享 Core foundation 及其 product wiring
  已完成；GUI 没有自行发明第二份 authority，也没有把 read-only replay 直接
  升级为 resume。
- 后续独立授权已补齐 export 的 Core-owned allowed fields、显式 pattern
  redaction、size/count bound、canonical Markdown/JSON 和 Host-only local file
  side-effect foundation；它仍未接 renderer/native adapter/IPC，也不能以
  renderer serializer 或 download 按钮替代 Host/Core authority。
- Context/Resume product wiring 已复用 fresh-run/fresh-approval/current-grant
  约束完成；export 仍需要 sender-bound transport、native picker、敏感内容确认
  UX 与 E2E。checkpoint replay 保持只读，display preference 仅 renderer
  memory；Electron 只新增一个专用 Context/Resume route，没有 generic mutation
  authority。

### Secure local export foundation 证据与保留边界

- Core schema-v1 只允许 canonical timestamp、opaque project/session/run、
  closed status、bounded title/summary 和 request/response messages；不存在
  path/template/raw checkpoint/tool/provider/approval/environment/execution 字段。
  只生成 canonical sanitized Markdown/JSON，并固定 extension/media/suggested
  name、512 KiB output cap、format-bound SHA-256 与 redaction counts。
- Host prepare/confirm 是独立 exact schema-v1：trusted abortable picker 私下选择
  matching `.md`/`.json`，每次 export 都要求 fresh five-minute exact project/
  grant/session/run/digest confirmation，existing file 再要求 explicit overwrite。
  renderer-safe audit 无 path/content/grant/raw authority。
- mode-0600 same-directory temp 经 fsync 后，对新文件 no-clobber link，对明确覆盖
  rename；commit 前复核 parent/destination，commit 后复核 temp inode/size/content
  digest 并 fsync directory。commit uncertainty 使用独立错误且不自动重试。
- 独立只读安全复核最终无 P0/P1/P2/P3；Node 20.19.5 focused 2 files / 16、
  `./init.sh` 43 files / 507 tests + FakeModel demo、GUI/Electron-foundation
  source-only builds 与 renderer/IPC/runtime zero-diff gates 通过。
- Pattern redaction 仍不能证明所有自然语言 secret，Node pathname API 仍保留
  hostile same-account final-syscall TOCTOU；桌面接线不能消除这两个边界。

### Secure local export desktop wiring（2026-07-31）

- Host 只从 exact current terminal run record 与该 run 的 bounded user/
  assistant events 构建 schema-v1 document；renderer 不能提供正文、path、
  template、checkpoint、tool/provider/approval/grant 或任意 metadata。
- Electron main 的 native save adapter 只把绝对路径交给
  `LocalSecureExportHost`，并用 `AbortSignal` 与 dialog 结果竞速；第六个 fixed
  sender-bound IPC route 限制响应为 128 KiB，只返回 opaque binding/digest、
  redaction/count、destination state、expiry 与 status。
- Renderer 只能选 Markdown/JSON；prepare 后显示脱敏计数与 destination state，
  必须勾选“自然语言敏感信息无法完全证明已移除”才可确认。existing file 使用
  明确的覆盖按钮；path/content/grant/file name 不进入 renderer。
- Fresh five-minute one-shot binding、current grant/run revalidation、显式
  overwrite、0600 temp、fsync 与 atomic commit 均复用 foundation。
- Full `./init.sh` 通过 51 files / 544 deterministic tests + FakeModel demo；
  independent cross-boundary 14 / 106、GUI/Electron build、diff/JSON/capability
  与 harness 100/100 通过。真实 disposable ad-hoc-signed Electron 43.2.0 /
  Chromium 150 package E2E 通过六路 bridge 与 Host atomic 0600 export。

### 前置依赖

- G2 的 session/timeline。
- G4 的审批生命周期。
- Action 10 的进程内 session/event/context，以及 schema-v1 Context/Resume Core。
- Action 6 的只读 replay。

### 范围内任务

- 区分三类持久状态：
  - renderer 偏好：主题、字体、面板布局；
  - Core session：消息、run 引用、context 摘要、终态；
  - 敏感 provider 配置：仅主进程/后端环境持有。
- GUI 可列出、筛选和打开 Core 管理的 session。
- replay 页面只读展示 recovered timeline、issues、stop reason 和 diff summary。
- executable resume 使用 Context/Resume Core 的候选与确认流程，并创建新 run。
- 设置页只操作已声明 schema；未知字段、未知版本和越权配置 fail closed。
- 设置写入采用原子/可恢复语义，并提供默认值、迁移和损坏恢复。
- 清理本地 UI 偏好不删除 Core session；删除 session 必须单独确认并由 Core 执行。
- 导出前显示敏感性警告，只导出 Core 明确允许且经过脱敏/限界的数据。

### 明确非目标与安全边界

- API key 不进入 renderer、浏览器存储、IPC payload、导出文件或 session schema。
- replay 不执行模型或工具，不自动恢复。
- 设置不能扩张 ToolRegistry、protected path 或 ApprovalProvider 权限。
- 不在 renderer 数据库复制完整 Core session 作为第二事实源。
- 不默认同步云端，不上传 trajectory 或工作区内容。
- 不声称字段名脱敏能发现自然语言中的所有敏感信息。

### 验收标准

- [x] renderer 偏好与 Core session 可独立重置，不互相误删。
- [x] replay 完全只读，损坏/未知版本返回 issues 而非执行。
- [x] resume 必须确认、重新授权并创建新 run；GUI/TUI/HTTP/IPC 已复用同一 Core 合约接入。
- [x] renderer 存储和 IPC 中不存在 key 或 provider secret。
- [x] shared Core settings 损坏/迁移失败时回退安全默认值，不启用额外权限；GUI 设置页已接入 exact schema/CAS。
- [x] 导出数据有界、可审查，并明确可能包含敏感任务文本。

### 建议测试

- 设置 schema、迁移与故障注入单元测试。
- 浏览器存储/IPC secret canary 测试。
- Action 6 损坏、部分和未知版本 replay fixture 测试。
- Context/Resume Core 的 resume 确认与新 run 集成测试。
- 原子设置写入和并发窗口修改测试。
- 导出内容、大小限制与脱敏边界测试。

### 并行与等待边界

- **可并行：** 主题、布局和只读 replay UI 可用 fixture 开发。
- **已串行完成：** Host/GUI settings、delete 与 executable resume 产品 wiring
  已通过独立接入门禁；后续不得绕过共享 Core。
- **与 TUI 共享：** session 与 settings 业务 schema 只能有一份；不同前端可有独立显示偏好。

---

## G6：Electron Desktop Packaging

**状态：** 最小安全 foundation、Context/Resume 与 secure export 六路 IPC、
macOS arm64 本地 runtime/package smoke 已完成；
分发签名、公证、安装器发布与其他平台认证仍未授权

**目标：** 在 Web 原型和 Core contract 稳定后，将 GUI 封装为最小权限的 Electron 桌面应用，而不改变 Agent Core 业务行为。

### 前置依赖

- G1–G5 的 Web 原型通过验收。
- Session/Event、ApprovalProvider、tool 与 settings 协议已版本化并稳定。
- Action 15 的取消/关闭/恢复语义稳定后再处理长期运行任务。

### 范围内任务

- 明确 main、preload、renderer 和 Agent Core host 的进程边界。
- renderer 启用隔离：关闭 Node integration，启用 context isolation，使用窄 preload API。
- IPC 使用 allowlisted channel、typed schema、请求 id、大小限制和超时。
- API key 只由 main/Core host 从进程环境读取，不通过 IPC 发送给 renderer。
- GUI tool request 通过 IPC 到 Core，再进入 ApprovalProvider 和 ToolRegistry。
- 定义单实例、多窗口、窗口关闭、任务仍运行、取消和退出策略。
- 打包仅包含必需文件；检查 source map、日志、环境样例和生成物不含密钥。
- 建立开发包与发布候选包；代码签名、notarization 和自动更新作为独立发布授权步骤。

### 明确非目标与安全边界

- 不在 G1 就引入 Electron，以免过早固化 IPC 和打包。
- renderer 不获得 Node `fs`、`child_process`、环境变量或任意 IPC。
- 不加载远程 renderer、不允许任意导航或新窗口打开外部内容。
- 不在 renderer 内启动模型 SDK、工具进程或文件系统访问。
- 不自动更新、签名、notarize 或发布安装包。
- Electron sandbox 不是 Core 权限检查的替代品。

### 验收标准

- [ ] renderer 无 Node integration，preload API 最小且有 schema 校验。
- [ ] IPC 越权 channel、超大 payload、未知消息和参数篡改均 fail closed。
- [ ] key/环境变量不会出现在 renderer、DevTools、IPC、日志或打包资源中。
- [ ] 窗口关闭与应用退出对运行任务有明确取消/保留策略。
- [ ] 打包应用与 Web 原型使用同一 Core contract 和业务测试。
- [ ] 安装包在干净环境完成 FakeModel smoke test。

### 建议测试

- main/preload/renderer 边界单元测试。
- IPC schema、权限、超限、重放和 fuzz 测试。
- Electron Playwright 端到端测试。
- 打包内容清单与 secret scan。
- 窗口生命周期、崩溃、重启、单实例和取消测试。
- 不同支持平台的最小 smoke matrix。

### 并行与等待边界

- **可并行：** 打包调研和最小空壳 spike 可在 Web 原型后期进行，但不得承载真实业务。
- **必须等待：** 正式 IPC、session、approval、tool 和 resume 集成必须等共享 Core contract 稳定。
- **不依赖 TUI 完成：** Electron 不需要 TUI renderer，但依赖与 TUI 相同的 Core 稳定度。

### G6 最小安全 foundation 证据与保留边界

- 当前隔离实现建立了 Electron runtime entry、secure BrowserWindow 配置、
  sandboxed CommonJS preload、文件 renderer CSP，以及 Core、只读 Inspector、
  renderer-safe Approval、只读 checkpoint replay 四个固定 IPC channel。renderer
  继续使用已有严格 versioned transport/decoder；不存在 generic channel、事件订阅、
  Node、filesystem、environment、shell、download 或 navigation API。
- main 从 Electron `userData` 派生固定私有 Host storage root，并只通过 native
  directory dialog 把绝对路径交给 Host grant store。renderer payload 不能选择或
  获得 renderer/preload/storage/project path。IPC 绑定唯一 webContents sender，
  对 JSON shape、getter/symbol/sparse/cycle、深度/节点、64 KiB request 和各通道
  response bytes 做额外限界，再进入现有 Core decoder。
- 窗口关闭、app quit、renderer crash/load failure/unresponsive 都先移除 IPC 并
  close Host；活动工作由 Host abort，审批/grant 继续按 Core fail-closed 关闭。
  第二实例只聚焦现有窗口；renderer failure 不自动 replay/resume。
- Node 20.19.5 的针对性门禁使用 structural Electron fakes 与真实本地
  FakeModel Host，验证 project → session → task → terminal 的 IPC 闭环、路径
  不跨 renderer、安全 window/CSP、navigation/permission deny、异常 payload、
  response cap、GUI-only approval allowlist 和关闭/崩溃语义。foundation build
  编译本地 main/Core graph 并扫描 source map、外部 URL、provider、environment
  与 child-process 内容。
- 隔离 runtime 验证分支使用独立 private manifest/lock 精确锁定 Electron
  `43.2.0`；13 个 npm 包均来自官方 registry 且有 SHA-512 integrity，macOS
  arm64 ZIP 的 SHA-256 与包内校验值一致，Node 26 的 clean offline `npm ci`
  通过，Core 仍使用 Node 20.19.5。
- 原始开发 ZIP 不含 `_CodeSignature` sealed resources，因此保持完全不变；测试
  runner 只把 runtime 与最小 allowlisted build 复制到唯一 system-temp `.app`，
  保持 framework 相对 symlink，修改该副本 bundle ID，随后仅对副本做 ad-hoc
  sign/strict verify。LaunchServices 启动使用隔离 HOME/TMPDIR/userData/project，
  完成或失败后均删除副本。
- macOS arm64 的真实 package E2E 已通过：Electron `43.2.0`、Chromium
  `150.0.7871.129`、四个 bridge method、FakeModel terminal、renderer 无
  `process`/`require`、CSP 无网络、navigation deny、forged path reject 与
  approval allowlist 均有运行时证据。Node 26 clean offline install、Node 20
  full 45 files / 529 tests、independent 8 / 109 与 source build 也通过。
- Context/Resume product wiring 后的 real package E2E 已再次通过：bridge 扩展为
  五个固定 method，并额外验证 Core settings/candidate 安全投影；原四路安全
  断言、FakeModel terminal、renderer isolation、CSP 与 navigation deny 全部保留。
- Secure local export desktop wiring 后的 real package E2E 再次通过：bridge
  扩展为六个固定 method，renderer 通过 strict prepare/confirm 触发 Host-owned
  atomic mode-0600 write，但投影不包含 path/content/grant；所有既有隔离、CSP、
  navigation 与 FakeModel 断言继续通过。
- 该证据不是分发签名或发布候选：notarization、installer、auto-update、
  publish、其他平台 smoke 与 live provider 仍未授权。

---

## G7：GUI E2E、Evaluation 与 Release

**状态：** 计划中

**目标：** 用离线、可复现的端到端测试和评测证明 GUI 的任务、审批、文件审查、取消、恢复与打包行为，再形成等待授权的发布候选。

### 前置依赖

- G1–G6 全部通过各自门禁。
- Action 7 Evaluation Harness。
- Action 16 的跨前端评测、消融和发布口径。
- Action 15 的任务取消/恢复状态机。

### 范围内任务

- 建立浏览器 Web 原型和 Electron 包的端到端场景：
  - 创建/切换 session；
  - 提交 FakeModel 任务；
  - 查看 timeline/tool/diff；
  - 审批允许与拒绝；
  - 取消、崩溃、重启和恢复；
  - 导出只读证据。
- 为 GUI adapter 接入 Action 7 fixture，不把 hidden grader 发送给 renderer 或 agent。
- 记录 UI 操作步骤、Core run/trajectory 引用、预算、grader 和截图证据边界。
- 对 CLI/TUI 与 GUI 使用同一任务、Core 版本、FakeModel/模型条件和预算做对照。
- 建立 accessibility、键盘操作、焦点管理、窄窗口和高缩放测试。
- 在干净环境验证安装、启动、离线 smoke、卸载和数据保留策略。
- 生成版本化评测报告、已知限制、隐私说明、安全边界和回滚说明。
- 发布动作、签名、notarization、tag、commit 和 push 保持为单独授权步骤。

### 明确非目标与安全边界

- UI 自动化通过不代表 Agent correctness；最终结果仍由 Action 7 grader 判断。
- hidden grader 不进入 UI、agent input、trajectory prompt 或导出证据。
- 不公平/不适用任务应单独标记，不能计作模型失败。
- 未获授权不调用真实 MiniMax，不执行真实费用、网络或发布操作。
- 离线 FakeModel 成绩不外推为真实模型质量。
- 不把截图当作唯一安全证据；底层 Core 和 IPC 测试必须同时通过。

### 验收标准

- [ ] Web 与 Electron E2E 覆盖成功、失败、拒绝、取消、恢复和 evidence incomplete。
- [ ] 相同任务在 CLI/TUI 与 GUI 中进入同一 Core，并得到等价的工具/评分语义。
- [ ] renderer/IPC/key/tool 安全边界有独立自动化证据。
- [ ] Action 7 report 稳定，hidden grader 未泄漏，预算与 stop reason 清晰。
- [ ] 打包产物在干净环境通过 FakeModel smoke 和核心 E2E。
- [ ] 真实模型与真实发布均记录为未授权、未执行。

### 建议测试

- Playwright Web E2E 与 Electron E2E。
- Action 7 fixture-based agent correctness 评测。
- Core contract compatibility 和跨前端 parity 测试。
- accessibility、视觉回归和键盘导航测试。
- IPC/XSS/路径/审批重放/secret leakage 安全测试。
- 安装包、升级、回滚和干净环境 smoke test。

### 并行与等待边界

- **可并行：** Web 与 Electron 的 UI 自动化框架、accessibility fixture 可在 G6 后期并行。
- **必须等待：** 跨前端 parity、Action 16 消融和发布候选必须等共享 Core 与 Action 15/16 语义稳定。
- **评测职责：** GUI E2E 证明交互链路；Action 7 grader 证明任务结果；两者不可相互替代。

---

## 与 TUI 的并行策略

| 工作项 | 可与 TUI 并行 | 必须等待共享 Core 稳定 |
|---|---|---|
| 页面布局、组件、主题、虚拟列表 | 是，可使用静态 fixture | 否 |
| plain event fixture 与 renderer reducer | 是 | event envelope 定稿前只能作为原型 |
| 真实 session 创建/恢复 | 否 | Action 10 session contract、schema-v1 Context/Resume Core 与单独产品 wiring |
| 真实审批与 session grant | 否 | Action 12 ApprovalProvider |
| MVP 内联 tool summary/approval card | 是，可使用静态 fixture | 真实事件与审批等待 Action 10/12/13 |
| 文件/diff/tool/trajectory inspector | 部分，可用现有 Action 4 fixture | G3 在 MVP 后实施；新工具等待 Action 13 |
| Repo Map 展示 | 仅可做空态/fixture | Action 14 map contract |
| 取消、崩溃与恢复 | 仅可做视觉状态 | Action 15 task state machine |
| Electron 正式 IPC | 不应抢跑 | G1–G5 与共享 Core API 稳定 |
| 跨前端评测与发布 | 测试框架可并行 | Action 16 统一口径 |

原则是：**前端视图可以基于 fixture 并行，任何会改变 Core 状态、权限、工具执行或恢复语义的真实集成都必须等待共享接口稳定。**

## 推荐实施顺序与检查点

推荐顺序：

```text
共享 Core：Action 10 → Action 12 → schema-v1 Context/Resume Core
GUI：G1 → G2 → G4（MVP）→ G3 → G5 → G6 → G7
联合收口：Action 15 → Action 16 / G7
```

G3 与 G4 的纯组件工作可以交错，但产品 MVP 必须先完成 G4 的内联写文件/Shell 审批，不以 G3 右侧面板为依赖。G3 是 MVP 后扩展；G6 必须晚于 Web 原型，不能为了桌面外壳跳过 G1–G5。

### G1 检查点：契约先于框架

- Core API/event schema 已版本化。
- Web 原型是简单两栏：左侧 Projects，中间 Chat；没有右侧 inspector。
- 可经受信任选择流程添加目录、切换当前项目，并用 FakeModel 发送一条任务、显示事件/结果和停止。
- 可新建/重置会话；运行状态与停止完全通过 Core Session/Event/Cancel protocol。
- 已授权项目列表在受信任 backend 本地持久化，且只保存显示名和授权目录引用。
- renderer 只持有目录 grant id 与最小显示信息；Core 重新校验 workspace containment 与权限。
- 项目列表默认显示项目名和授权状态，不泄漏不必要的完整路径。
- renderer 不含 Core 业务实现、模型凭据或工具能力。
- live 模型默认关闭。
- 未知消息、断线与关闭 fail closed。

### G2 检查点：session 与 timeline 诚实

- 多 session/run 不串线。
- 聊天流能显示内联工具活动、清晰错误、保留证据和安全重试。
- 重试创建新 run，绝不自动重放写文件或 Shell。
- stop reason、gap、压缩和恢复候选显示准确。
- replay 仍只读，恢复仍需确认。
- 长 timeline 有界。

### G3 检查点：工作区证据不越权

- 所有文件与 diff 都经 Core 获取。
- protected path、symlink、编码和大小错误准确呈现。
- Action 4A/4B 的失败/恢复语义未被 UI 简化或混淆。
- 不可信内容渲染安全。

### G4 检查点：审批不能被伪造或重放

- 两栏 Chat 内可对写文件和 Shell/受控命令明确允许或拒绝。
- approval 与精确参数和 session/run 绑定。
- protected denial 不可绕过。
- 断线、关闭、超时默认拒绝。
- renderer 只传用户选择，最终决策仍在 Core。
- 至此达到 GUI MVP 完成线；文件树、diff/终端/trajectory 右侧栏、复杂 tab、Git 视图和插件市场仍未进入范围。

### G5 检查点：持久化分层

- renderer 偏好、Core session 和敏感 provider 配置严格分离。
- replay/恢复、设置迁移和删除都有明确失败语义。
- key 不进入 renderer、IPC、存储和导出。
- 恢复创建新 run 并重新授权。

### G6 检查点：桌面壳最小权限

- Web 原型已证明交互后才引入 Electron。
- context isolation、窄 preload、typed IPC 和本地 Core host 边界通过测试。
- renderer 无 Node、环境变量、文件系统和工具直连。
- 打包内容和干净环境 smoke 通过。

### G7 检查点：交互证据与正确性证据分离

- GUI E2E、Action 7 grader、Core parity 和安全测试分别通过。
- CLI/TUI 与 GUI 共用 Core，不出现第二套业务逻辑。
- 真实 MiniMax 与发布动作仍为未授权、未执行。
- 形成可审查发布候选，不自动 commit、push、tag、签名或发布。

## 与 Action 8、Context/Resume Core、Action 16 的关系

### Action 8

- Action 8 是已完成的编辑协议离线消融框架，不实现 session、context 或 resume。
- GUI 可复用其公平矩阵、not-applicable 和稳定报告方法做未来交互消融，但不能把实验框架解释为恢复授权。

### Context/Resume Core

- GUI 的 G2/G5 只呈现 Core 提供的恢复候选和确认流程，不自行把 replay 升级为 resume。
- schema-v1 foundation 已稳定；timeline/replay 可继续只读复用，但真实恢复按钮仍须经过单独 Host/GUI wiring 评审。

### Action 16

- Action 16 应提供 CLI/TUI 与 GUI 共用的任务集、预算、grader、消融变量和发布门禁。
- G7 负责 GUI/Web/Electron 的交互 E2E、IPC 和可用性证据；Action 16 负责跨前端 Agent correctness 与统一发布口径。
- 二者可以共享 fixture 和报告引用，但 GUI 截图、trajectory 与 grader 各自只证明自己的证据层。

## 未来真实模型授权边界

## 未排期 / 待决策：产品级会话与工具能力补齐

以下仅记录后续评审方向，不授权立即实现、开放真实模型、放宽工具权限或执行联网请求。

### 1. 持久 Thread 与上下文压缩（Core 与 GUI 基础接线已完成）

- 已将长期的 `Thread`（标题、项目绑定、安全聊天历史、事件索引与归档状态）与进程内 `AgentSession`、单次 `Run` 分离；退出或重启后可按项目重新列出、打开和继续。fork/archive 产品操作仍需独立设计与评审。
- 完整历史用于用户回看；模型上下文采用“受控摘要 + 近期原文”的压缩链，达到上下文预算时生成新的可审查摘要，而不是删除历史。
- checkpoint、原始 trajectory、provider state、工具输入/输出、审批/授权与凭据不得混入 Thread 存储或 renderer 投影。继续执行始终是新 Session/Run，并重新校验项目、当前 grant/workspace 与审批。

### 2. 工具能力对齐与 GUI 受控接入

- GUI 当前只注册 `list_files`、`read_file`、`search_code`。后续可在同一 Host/Core 与 Approval/ToolRegistry 边界下，逐项接入已有 `apply_patch`、`search_replace`、`write_file`、受控 `run_command`；不得在 renderer 直接实现或执行工具。
- 后续能力按独立设计、测试和安全评审逐项引入：受限 test/lint/build recipe、只读 Git 观察、代码智能/LSP、受控 Web search/fetch、MCP、skills/plugins、完整文件操作、子 agent。不得以“对齐主流产品”为由一次开放任意 shell、任意网络或通用写入。
- Web research 第一版仅限只读 search/fetch、来源链接和内容/长度限制；默认不发送 workspace 内容、任务原文、密钥或登录态，并将网页内容视为不可信输入。
- 每个新工具须声明最小权限、输入/输出与资源上限、审批方式、审计/事件投影、取消/超时、workspace/network 边界及 GUI 是否可见；高风险能力在具备独立执行器、最小环境变量、默认断网和资源限制前不得开放。

### 3. DeepSeek V4 Flash Responses API（未排期）

- 新增独立 `DeepSeekResponsesModel` adapter；不得把 DeepSeek 的 Responses item/stream 语义硬塞进现有 Anthropic-compatible adapter，也不得改写 AgentLoop 的工具执行、审批或取消控制流。
- 第一阶段仅支持非流式请求与自有 function tools：把内部 `Message[]` 映射为 `input` items，并把 `message`、`reasoning`、`function_call`、`function_call_output` 映射回通用 ModelResponse/ToolCall。DeepSeek Responses 为无状态接口，完整必要历史仍由本地 Harness 维护和发送。
- 仅在运行内存中保留 DeepSeek 要求回放的 reasoning/function items；不得写入 live checkpoint、普通 Thread、renderer、trajectory 或日志。provider 切换、恢复或状态失效必须从本地安全历史全量重建。
- 第二阶段才评审 Responses SSE 到 AgentEvent 的安全投影；DeepSeek server-side `web_search` 是单独的网络/数据授权项，不随 adapter 自动开放。
- 验收至少覆盖：多轮 function-call/result 配对、reasoning 回放、取消、结构化错误、工具并发/串行语义、provider 失败回退与 FakeModel 离线回归；真实请求、费用和 API key 使用仍须单独授权。

### live GUI/TUI evaluation capture

- **状态：未排期、待单独产品与安全决策。** GUI/TUI 的 live 模式默认继续不落盘原始轨迹；本项仅记录未来可能性，不授权实现、试跑或启用采集。
- Action 22 仅增加了默认抛出 `LIVE_EVALUATION_DISABLED` 的严格指标解码接口与禁用策略；未接 adapter、凭据、网络请求或存储，因此不改变本节的未排期状态。
- 若未来实施，只允许用户在每次评测前显式授权的 `evaluation capture`，不得沿用普通 live 会话授权、静默开启或默认 opt-in。
- 默认只采集脱敏的结构化指标与摘要；原始任务文本、文件内容、工具输入/输出、thinking、provider state、请求头和密钥默认不采集。
- capture 必须有独立硬限额与明确保留期限，产物必须保持本地且不可提交 Git，并与普通会话、checkpoint 以及用户聊天历史在存储、生命周期和读取接口上隔离。

- G1–G7 的默认实现与验收全部使用 FakeModel、离线 fixture 和本地临时工作区。
- 已存在 ModelAdapter 不等于 GUI 获准调用真实 MiniMax。
- 首次 GUI 真实模型验证必须单独获得授权，并预先限定：
  - provider、endpoint 和模型；
  - 最大请求数、token 与费用预算；
  - 是否允许工具调用及哪些工具；
  - 可发送的工作区/任务数据；
  - trajectory、日志、截图和报告保留策略；
  - 取消与超时边界。
- API key 只能由本地主进程或后端 Core host 从环境读取。renderer、IPC payload、localStorage、session、trajectory、报告和截图均不得包含 key。
- 未授权时，GUI 应明确显示离线/FakeModel 模式；不得静默回退到真实模型，也不得把未运行写成验证通过。
