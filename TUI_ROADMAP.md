# 交互式 TUI Coding Agent 路线图

## 当前基线与使用方式

当前项目已经实现受控编辑工具（Action 4A/4B）、MiniMax provider adapter（Action 5）、版本化 trajectory/read-only replay（Action 6）、离线 Evaluation Harness（Action 7）、编辑协议离线消融框架（Action 8）、交互式离线 CLI 基线（Action 9）、进程内共享 AgentSession/AgentEvent Core（Action 10）、有界终端事件呈现（Action 11）、fail-closed 基础审批门（Action 12）、现有安全 Coding 工具链的交互入口（Action 13 基础版）、只读 Repo Map/context selection（Action 14）、显式 live MiniMax host（Action 17），以及共享 schema-v1 Context/Resume Core foundation。真实 MiniMax 消融和 Action 17 live smoke 尚未授权。本文早期草案曾把 Context/Resume 暂称为 Action 8，并曾把持久 session 归入 Action 10；当前编号以 `feature_list.json` 为准，持久化与 executable resume foundation 已完成，TUI 产品接入仍需单独 wiring Action。

本文描述 Action 9–17 的已完成基线与后续计划；只有明确标为完成的验收项才代表当前实现。实施时仍应遵循：

- 一次只激活一个 Action，并在 `feature_list.json` 中记录状态。
- 默认使用 FakeModel、fixture 和本地离线测试；真实模型调用必须单独授权。
- 每个 Action 完成前运行 focused tests、`npm run check`、`npm test` 和 `./init.sh`。
- 新的写操作、命令、恢复或自动执行能力必须 fail closed，并留下可审查证据。
- 密钥只能来自环境变量，不得进入源码、日志、trajectory、报告或本文档。

---

## Action 9：交互式 CLI 基础

**状态：** 已完成基础版；Session/Event 由 Action 10 扩展，Action 11 已承接有界事件流呈现，基础审批门由 Action 12 承接

**一句目标：** 建立一个可测试的交互式命令行入口，让用户能够连续提交任务、查看结果并安全退出，同时保持现有 AgentLoop 显式可见。

### 前置依赖

- Action 1 的 AgentLoop、FakeModel 和 ToolRegistry。
- Action 4A/4B 的受控写工具契约。
- Action 6 的运行标识和 trajectory sink。
- schema-v1 Context/Resume Core 只作为共享 session 恢复接口，不阻塞最小单会话 CLI。

### 范围内实现清单

- 新增独立 CLI/TUI 入口，不改变现有离线 demo 的默认行为。
- 实现明确的启动、读取输入、提交任务、等待结果、显示终态、继续输入和退出循环。
- 支持最小内建命令，例如帮助、退出、查看当前运行状态；内建命令与模型任务输入必须分开解析。
- 为 TTY 与非 TTY 输入定义确定性行为，EOF、空输入和中断均有明确退出码。
- 将 stdin、业务输出和诊断错误分流，便于脚本测试和未来 renderer 替换。
- 默认装配 FakeModel；live adapter 只能通过已有显式配置入口启用。
- 为每次提交生成独立 run id，并把结果交给既有 trajectory sink。
- CLI bootstrap 失败时停在安全状态，不注册未完成初始化的写能力。

### 明确非目标与安全边界

- 不实现全屏 TUI、流式渲染、鼠标操作或复杂快捷键。
- 不实现任意 shell、包安装、网络访问、Git 提交或推送。
- 不从终端历史、剪贴板或环境中自动收集额外上下文。
- 不把用户输入直接当作内建命令参数执行；未知命令只返回可恢复错误。
- 非交互环境不得悄悄启用 live model 或自动批准写操作。

### 验收标准

- [ ] FakeModel 下可完成至少两轮独立任务输入，并保持 AgentLoop 行为不变。
- [ ] `/help`、退出、EOF、空输入和 Ctrl+C 都有确定性测试与退出语义。
- [ ] stdout/stderr 可被测试分别捕获，不依赖真实终端尺寸。
- [ ] 每轮运行拥有不同 run id，trajectory 生命周期完整。
- [ ] CLI 初始化失败时不执行模型或工具。
- [ ] 现有 demo、replay、Evaluation Harness 和全量离线测试无回归。

### 建议测试类型

- 命令解析与状态机单元测试。
- 注入内存 stdin/stdout/stderr 的离线集成测试。
- FakeModel 多轮交互测试。
- EOF、SIGINT、无 TTY、初始化失败的故障注入测试。
- CLI 退出码与输出 snapshot 测试；避免依赖 ANSI。

### 与现有 Action 的衔接

- **4A/4B：** 只复用已注册的受控编辑工具，不绕过保护路径、原子写和串行屏障。
- **5：** 保留 provider-neutral ModelAdapter；默认不启用真实 MiniMax。
- **6：** 每次提交生成独立 trajectory/run id，终态沿用现有 stop reason。
- **7：** CLI 可由测试 adapter 驱动，但交互 UI 不是 grader。
- **8：** Action 8 的离线消融可复用 CLI adapter 做未来对照，但不提供 session/context；跨进程恢复仍只预留接口。

---

## Action 10：Session 与 Context

**状态：** 已完成共享进程内 Core 与 schema-v1 持久化/恢复 foundation；TUI 接入另行评审

**一句目标：** 在 CLI 之下建立 CLI/TUI/未来 GUI 共用的多轮 AgentSession、provider-neutral AgentEvent、有界上下文和协作式取消协议。

### 前置依赖

- Action 9 的交互循环和 runner 边界。
- Action 1/5 的 AgentLoop、ModelAdapter 和 provider continuation state。
- Action 3/6 的 AbortSignal、明确 stop reason 和 trajectory/replay。

### 范围内实现清单

- AgentSession 维护 session id、messages、provider state、idle/running 状态、单 run 排他以及明确 reset/new。
- 连续 run 把历史消息以兼容参数交给 AgentLoop；现有 `run(task)` 调用不变。
- 上下文采用条数和 structured-clone 编码字节硬预算，按完整最旧用户轮次确定性淘汰并记录原因/数量。
- 定义 run/model/assistant/tool/terminal AgentEvent；UI 事件与 trajectory 分离。
- 事件不包含 task/request messages、provider state、headers、工具输入输出或 raw error；工具事件使用 run-local ordinal。
- 同一 AbortSignal 传至 stop-on-abort 模型和工具；取消 run 不提交不完整历史。
- Action 9 CLI 默认仍为离线 FakeModel，连续任务复用 Session，reset 保留 ID，new 更换 ID。

### 明确非目标与安全边界

- replay 仍然只读，不因 Action 10 自动获得执行能力。
- 不实现持久化 session、跨进程加载、压缩摘要或工作区恢复。
- 不自动恢复/重放工具调用或旧写操作。
- 不实现 Action 11 流式 renderer、Action 12 审批或 Action 13 工具策略。
- 进程内不协作的模型/工具无法被 AbortSignal 硬杀；Session 会诚实保持 running 直到其结束。

### 验收标准

- [x] 两轮任务携带前文及 provider continuation state。
- [x] reset/new、单 run 排他和 idle/running 有明确协议。
- [x] max messages/max bytes 按完整轮次淘汰并记录；新任务单独超限时执行前失败。
- [x] AgentEvent 顺序、脱敏和工具 metadata 安全边界有确定性测试。
- [x] 模型/工具取消以及不协作 runner 边界有测试。
- [x] 原 AgentLoop、trajectory/replay 和 CLI 离线默认无回归。

### 建议测试类型

- Session 状态机、多轮、reset/new 和并发排他测试。
- event 顺序、provider/headers/tool metadata 泄漏和文本字节上限测试。
- max message/max bytes、完整轮次及 oversized task 测试。
- cooperative/non-cooperative 模型与工具取消测试。
- Action 6 trajectory request snapshot/replay 回归及 CLI 组件测试。

### 与现有 Action 的衔接

- **4A/4B：** 沿用既有工具执行与串行安全语义，不新增写能力或重放。
- **5：** providerState 只在内存消息/本地 trajectory response 层保留，不进入 AgentEvent。
- **6：** 每个 Session run 仍产生独立 trajectory；replay 只读。
- **7：** Session 可作为未来 EvaluationAgent consumer，但事件不替代 grader。
- **8：** Action 8 仍是编辑协议消融；context/resume 消融等待未来工作。

---

## Action 11：终端呈现与流式体验

**状态：** 已完成基于 Action 10 AgentEvent 的非全屏基础版；Action 12 审批生命周期已接入同一有界 renderer

**一句目标：** 在不改变 AgentLoop、安全策略和证据语义的前提下，消费共享安全事件流，为模型、工具和终态提供稳定、可降级的终端呈现。

### 前置依赖

- Action 9 的 CLI 输入循环。
- Action 10 的 session 状态。
- Action 12 定义权限语义与审批事件；Action 11 只负责有界、安全呈现。
- Action 13 的扩展工具结果是后续适配点；当前只消费 Action 10 的安全工具 metadata。

### 范围内实现清单

- 直接消费 provider-neutral `AgentEvent`，不让 renderer 依赖模型 SDK 或私有 provider state。
- 分开展示模型请求/响应、模型文本、工具请求、工具结果、错误与最终 stop reason。
- 实现非全屏基础 renderer；全屏 TUI 及其 raw-mode 生命周期保留为后续可选层。
- 支持 resize、窄终端、无颜色、非 TTY、重定向输出和 Unicode 宽度。
- 对来自模型/工具的控制字符和 ANSI escape 做转义或过滤。
- 为高频 token/event 做节流与背压，确保 renderer 不阻塞核心执行。
- 终态刷新并恢复终端设置；异常、取消和崩溃路径同样执行清理。
- 保留可机器读取的 plain/JSON 输出模式，用于测试和自动化。

### 明确非目标与安全边界

- 流式显示不等于把不完整模型输出作为最终答案或工具参数执行。
- 当前是共享事件级流式呈现，不宣称 provider token delta streaming。
- renderer 不拥有权限决策、工具执行或 session 持久化。
- 不展示密钥、请求头、未脱敏 provider state 或完整敏感工具输出。
- 不保证所有终端模拟器视觉完全一致；必须提供 plain fallback。
- 不因“更顺滑”而隐藏错误、预算耗尽、取消或 evidence incomplete。

### 验收标准

- [x] 相同 AgentEvent 序列在 plain renderer 中产生稳定输出，并提供有效 JSON 行模式。
- [x] 基础 renderer 不读取宽度、不启用颜色或 raw/fullscreen 状态，resize、窄终端、非 TTY 与重定向使用同一降级路径。
- [x] ANSI、C0/C1、行分隔符和 bidi control 注入不能改变终端结构。
- [x] 当前共享事件中的模型、工具调用/结果、错误、取消和终态可区分。
- [x] Action 12 的真实审批请求与批准/拒绝事件使用同一 plain/JSON 有界呈现路径。
- [x] renderer 入队、调度、输出、flush、close 或退订失败不会改变 AgentLoop 结果或权限。
- [x] 基础 renderer 不修改终端模式，并在每次 run 后 flush、退订和 close。

### 建议测试类型

- renderer 纯函数与 golden snapshot 测试。
- fake clock 下的节流/背压测试。
- PTY 集成测试：resize、Ctrl+C、颜色开关和终端恢复。
- 控制字符/ANSI 注入 fuzz 测试。
- FakeModel 流式事件与非流式兼容测试。

### 与现有 Action 的衔接

- **4A/4B：** 显示结构化编辑摘要和错误，不回显受保护文件内容。
- **5：** 通过 provider-neutral stream adapter 接入；真实 MiniMax 流式验证仍需授权。
- **6：** UI event 与 trajectory record 分离；展示不能改变审计记录。
- **7：** plain/JSON 模式供离线评测；视觉流畅度需单独 TUI 测试。
- **8：** Action 8 的实验报告可作为独立证据展示；未来压缩/恢复阶段仍需明确确认点。

---

## Action 12：权限与审批

**状态：** 基础审批门与 process-local exact-input session grant 生命周期已完成；分层规则与 permanent deny 仍计划中

**一句目标：** 在扩展更多 Coding 工具之前建立 fail-closed、可解释、可审计的权限与审批管线，让每个有副作用的调用都经过明确策略。

### 前置依赖

- Action 9 的交互入口。
- 现有 ToolRegistry 的只读/串行分类和结构化错误。
- Action 6 的审计证据边界。

### 范围内实现清单

- 定义 `allow / ask / deny` 决策、理由、规则来源和调用摘要。
- 按明确优先级合并全局安全规则、项目规则、用户偏好和有界 session grant。
- 默认把未知工具、未知参数形态和所有写能力视为需审批或拒绝。
- 审批基于具体 tool call 参数，而非仅基于工具名称。
- 支持一次、当前 session 内相同受限模式和永久拒绝；grant 必须可查看和撤销。
- protected path、密钥、网络、破坏性操作等规则不可被低优先级 grant 绕过。
- 非交互模式遇到 `ask` 默认拒绝，并返回结构化、可恢复错误。
- 权限决策写入有界审计事件，但不得记录密钥或完整敏感内容。
- 审批等待支持取消、超时和 session 关闭。

### 明确非目标与安全边界

- 不实现“全部自动同意”万能开关。
- 不根据自然语言意图推断无限权限。
- 不允许 session grant 跨工作区、跨工具类别或跨参数范围静默扩大。
- 审批 UI 不是安全边界本身；真正执行前必须在 ToolRegistry/dispatcher 再校验。
- 不缓存具有状态副作用的权限判断结果并跨调用复用。

### 验收标准

- [x] 未知工具/无效审批输入默认拒绝，所有现有写工具进入明确 `ask` 策略。
- [ ] 规则优先级、冲突解释和 grant 生命周期均可测试。
- [x] protected path/命令无法被 session grant 绕过。
- [x] 非 TTY、超时、取消和显式 session/Host close 均 fail closed。
- [x] 审批绑定输入摘要；外部参数变化不会改变获批后执行的快照。
- [x] 同批调用包含 `ask`/写操作时仍保持现有串行屏障。

### 建议测试类型

- 策略矩阵表驱动单元测试。
- 参数变化、规则冲突和 grant 撤销测试。
- 并发审批、取消和超时状态机测试。
- ToolRegistry 集成测试与安全回归测试。
- 审计事件脱敏和大小边界测试。

### 与现有 Action 的衔接

- **4A/4B：** 保留工具内部路径保护与原子语义；审批不能替代执行时校验。
- **5：** live provider 启用和可能产生费用的调用需要独立授权。
- **6：** 记录决策摘要和结果，不记录密钥；trajectory 不授予权限。
- **7：** 用隐藏 case 验证 allow/ask/deny，审批本身不计作任务成功。
- **8：** Action 8 不授予运行权限；未来恢复 session 也不得恢复旧 grant。

GUI G4 Host/Core 在独立 Approval Core schema version `2` 中补齐了剩余的
process-local grant 生命周期：同 session/tool/workspace-bound exact-input digest 与
tool-policy digest，
固定 5/15/30 分钟期限，8 pending/64 records 上限，可检查、撤销、过期与
session close。retry/recovery 强制 `fresh_only`，不会把旧 session grant 当作
fresh approval；异步审批期间或复用前 policy 改变会使响应/grant 失效。现有 CLI
one-shot callback 保持兼容；Host 在异步 tool preflight 后通过同步 Core validator
复核授权活性，并在同一 JS turn 进入 handler；分层 global/project/user
规则、permanent deny、持久 grant 和 renderer approval UX 仍未实现。

---

## Action 13：安全 Coding 工作流工具扩展

**状态：** 现有安全工具链接入基础版已完成；Git 观察与验证 recipe 扩展仍计划中

**一句目标：** 在 Action 12 权限管线之上，把现有受控文件、编辑和精确命令工具以统一安全描述接入交互入口，而不退化为任意 shell。

### 前置依赖

- Action 12 的权限与审批。
- Action 2/3 的路径、输出、进程和取消安全基线。
- Action 4A/4B 的写工具及串行策略。

### 基础版实现清单

- 默认离线交互入口统一注册 `list_files`、`read_file`、`search_code`、`run_command`、`apply_patch`、`search_replace` 和 `write_file`。
- `ToolRegistry.descriptions()` 统一返回模型工具定义和实际生效的 read-only、concurrent-safe、permission、reason。
- read-only 必须显式声明；缺失时按可能写入且不可并发处理。
- 只有显式 read-only + parallel + allow 的调用可以并行；所有 `ask` 和写工具保持串行。
- `tools` / `/tools` 以终端安全文本展示策略，不授予权限。
- 写工具继续使用 Action 12 的逐调用精确输入审批与 Action 4A/4B 的执行期内部校验。
- `run_command` 仍只允许原 Action 3 的直接 `pwd`/`ls` 精确参数组合。

### 明确非目标与安全边界

- 不提供任意 shell、任意 Git 子命令、包安装、网络下载、commit、push、reset 或 checkout。
- 不允许路径参数逃逸工作区或访问 `.git` 内部对象。
- 不把审批视为允许执行未实现安全边界的命令。
- 不自动修复测试失败，也不循环重试有副作用命令。
- 不宣称 Node 路径 API 消除了恶意并发替换的 TOCTOU 风险。
- 本基础版不新增 Git status/diff/log 或项目验证 recipe；这些仍需独立设计和安全审查。
- 本基础版未给写能力宿主增加完整 workspace snapshot；默认如实报告 diff unavailable。

### 基础版验收标准

- [x] 七个既有工具通过一个注册工厂接入默认离线交互入口。
- [x] 工具定义、安全分类和审批要求可统一查询并由 `/tools` 安全呈现。
- [x] 缺失 read-only 声明默认不可并发。
- [x] 写工具与所有同批调用保持串行；明确安全的只读调用才可并行。
- [x] 未审批编辑在 handler 前拒绝；现有结构化 tool observation 不变。
- [x] 原 Action 3 的严格 `pwd/ls` 基线未被隐式放宽。
- [ ] Git 观察和 allowlisted 验证 recipe 作为后续扩展另行验收。

### 建议测试类型

- 命令/参数策略表驱动测试。
- 临时 Git 仓库集成测试。
- timeout、AbortSignal、进程树终止和输出截断测试。
- 路径逃逸、symlink、控制字符和参数注入安全测试。
- 多 tool call 顺序与并发分类测试。

### 与现有 Action 的衔接

- **4A/4B：** 所有文件修改继续走 apply_patch/search_replace/write_file，不重复实现写协议。
- **5：** 工具结果保持 provider-neutral；无需真实 MiniMax 即可验收。
- **6：** 轨迹记录有界工具摘要和 stop reason，不能泄漏完整敏感 diff。
- **7：** 为工具选择、失败恢复和越权拒绝增加确定性 fixture。
- **8：** Action 8 只比较现有编辑协议；未来恢复后不得自动重跑旧命令。

---

## Action 14：上下文管理与 Repo Map

**状态：** 已完成确定性只读基础版；持久化索引与宿主写工具自动接线仍延后

**一句目标：** 建立有界、可增量失效的 Repo Map 与按需上下文选择，使 Agent 在大仓库中获得相关结构信息而非无上限倾倒文件内容。

### 前置依赖

- Action 10 的 session/context budget。
- Action 13 的安全文件与版本库观察能力。
- schema-v1 Context/Resume Core 的有界上下文与只读恢复证据。

### 范围内实现清单

- 定义版本化 Repo Map：目录、关键文件、语言、导出符号或轻量依赖边；每类数据有硬上限。
- 遵循 ignore、protected path、文件大小、UTF-8、regular file 和 symlink 策略。
- 分层加载：启动仅加载元数据，任务需要时再读取具体文件或符号。
- 使用内容 hash/mtime 等可验证信号做增量更新，并在写工具成功后显式失效相关节点。
- 输出截断信息和继续检索指针，不能静默丢失。
- 为 context selection 记录来源、选入原因、预算和省略量。
- Repo Map 构建失败时退化为已有 list/read/search，不阻塞最小 AgentLoop。
- map 持久化必须原子或保留上一版本，并与工作区身份绑定。

### 明确非目标与安全边界

- 不读取 ignored、敏感、二进制、超大或工作区外文件。
- 不默认上传代码到 embedding 服务，也不引入网络索引。
- 不把 Repo Map 当作最新源码真相；执行前仍需读取目标文件。
- 不在 map 中保存密钥、完整文件内容或任意模型推理。
- 不承诺首次版本支持所有语言的精确语义分析。

### 验收标准

- [ ] 大量文件、深目录和超大文件下仍满足明确时间/条目/字节上限。
- [ ] ignore、protected path、symlink 和工作区逃逸测试均 fail closed。
- [ ] 写入后相关 map 节点失效，未相关节点可复用。
- [ ] 相同快照生成确定性 map；损坏缓存可安全重建。
- [ ] 上下文选择可解释，并显式报告截断或省略。
- [ ] map 不可用时 Agent 仍可使用现有有界工具工作。

### 建议测试类型

- 合成大仓库的容量与边界测试。
- 多语言 fixture 的解析/降级测试。
- ignore、symlink、编码和 protected path 安全测试。
- 增量更新与缓存失效 property-based 测试。
- context budget 与相关性选择的 golden 测试。

### 与现有 Action 的衔接

- **4A/4B：** 编辑成功是显式失效点；提交编辑前仍以真实文件为准。
- **5：** 传给 provider 的 map/context 继续受脱敏与预算限制。
- **6：** trajectory 可记录 map 版本/摘要引用，不持久化整仓内容。
- **7：** 用隐藏任务比较有/无 Repo Map 的离线完成率和开销。
- **8：** Repo Map 可成为后续 Action 8 风格消融变量，但不取代未来压缩摘要或恢复授权。

---

## Action 15：任务控制、取消与恢复

**状态：** 已完成进程内取消/恢复基础版与共享 schema-v1
Context/Resume Core foundation；TUI 命令接入、timeout/grace period 与强终止仍计划中

**一句目标：** 为长任务建立显式状态机、可传播取消、可审查检查点和授权恢复，使中断不会被误报为完成或自动重放副作用。

### 前置依赖

- Action 10 的进程内 session/event/cancel 协议。
- Action 12 的权限生命周期。
- Action 13 的可取消工具执行。
- Action 14 的可重建上下文。
- schema-v1 Context/Resume Core 的恢复契约。
- schema-v1 Context/Resume Core 的 session 持久化契约。

### 范围内实现清单

- 定义任务状态机，例如 queued/running/waiting_approval/completed/failed/cancelled/interrupted。
- 为取消任务保存一个有界、metadata-only、进程内恢复候选；不保存任务正文、工具输入或旧授权。
- AbortSignal 从 TUI 传播到 AgentLoop、审批等待、工具和受控子进程。
- 区分 graceful cancel、timeout、进程崩溃和强制终止。
- 恢复前显示候选 run、上次 stop reason，并要求用户给出新的恢复指令和明确确认。
- 恢复必须创建新 run id，并关联旧 session/checkpoint；不得改写历史 trajectory。
- 对写工具采用“重新读取并重新决策”，不自动重放 tool call。
- 定义幂等性键只用于明确支持的操作；未知副作用默认不重试。

### 明确非目标与安全边界

- 不承诺杀死任意 in-process 第三方代码；需要强终止时使用受控子进程边界。
- 不把 cancelled/interrupted/max_steps 视为 completed。
- 不恢复旧 session grant、旧审批或过期文件快照。
- 不自动重试写入、网络、提交或发布操作。
- 不声称检查点是事务快照；它只是有界、可审查的恢复证据。

### 验收标准

- [x] 已实现状态互斥与内部转换白名单；非法转换 fail closed。
- [x] Ctrl+C 能传播到模型等待、审批和工具，并呈现 cancelling/cancelled 与准确 stop reason；通用 timeout/grace period 仍延后。
- [x] 不协作的进程内资源不会被伪报为已停止；第二次中断只退出 UI。
- [x] 恢复前必须提供新指令并确认，恢复后使用新 run id 并重新建立审批。
- [x] 旧 tool call 不会被重放；恢复指令必须要求重新读取/验证当前状态。
- [x] Core foundation 可从最后完整 committed checkpoint 生成 blocked
  恢复候选，in-flight 缺失记录标为 evidence unavailable；TUI 命令尚未接入。

### 建议测试类型

- 状态机 model-based/property-based 测试。
- fake clock 下的 timeout、grace period 和竞态测试。
- 进程级 SIGINT/SIGTERM/PTTY 集成测试。
- 写入前、提交中、提交后故障注入与恢复测试。
- Action 6/8/10 跨版本 checkpoint 兼容性测试。

### 与现有 Action 的衔接

- **4A/4B：** 根据结构化 committed/recovery 语义决定是否可重试；永不盲目重放。
- **5：** provider cancellation 与 continuation state 通过 adapter 隔离。
- **6：** 历史 trajectory 只读，新运行通过引用关联；stop reason 是恢复输入。
- **7：** 取消、超时、预算耗尽和恢复必须进入独立离线评分场景。
- **8：** Action 8 不含恢复框架；本卡必须等待未来显式授权恢复契约，且不扩张 replay 的只读权限。

---

## Action 16：TUI 评测与发布

**状态：** 已完成 Node 20/macOS 确定性离线发布候选门禁；跨平台 PTY/resize 矩阵仍为后续扩展

**一句目标：** 用离线、可复现的评测和发布门禁证明 TUI 的交互、安全、恢复与打包行为，并在授权前保持真实模型路径关闭。

### 前置依赖

- Action 9–15 全部通过各自门禁。
- Action 7 的 Evaluation Harness 和稳定报告。
- Action 6 的 trajectory 证据。

### 范围内实现清单

- 为 CLI/TUI 建立端到端 PTY fixture：输入、resize、审批、取消、恢复和退出。
- 扩展 Action 7 adapter/report，使其可记录 UI 模式、交互步骤和 TUI 特有证据，但不泄漏 hidden grader。
- 建立 golden/plain 输出、终端状态恢复、权限提示不可伪造和结构化 JSON 输出测试。
- 评测 Action 4A 与 4B 在同一任务集、预算和模型条件下的编辑协议差异。
- 增加 session/context、Repo Map、取消/恢复的消融开关和离线对照。
- 定义发布包内容、Node 版本、入口命令、license、生成物和 checksum。
- 在干净临时目录安装打包产物，运行 help、FakeModel smoke test、replay 和完整离线门禁。
- 生成版本化评测报告、已知限制、升级/回滚说明和安全边界。

### 明确非目标与安全边界

- 未获授权前不运行真实 MiniMax 消融，不产生费用或网络请求。
- 离线 FakeModel 结果不能外推为真实模型质量。
- hidden grader 不进入 agent 输入；不公平任务应标记 not-applicable，而不是计为模型失败。
- 不自动发布 npm 包、Git tag、GitHub Release、commit 或 push。
- 不因 UI snapshot 通过就宣称权限、路径和恢复安全；必须保留底层测试。

### 验收标准

- [x] 真实 macOS PTY 覆盖安装后 help/exit；确定性 terminal fixture 覆盖成功、审批、拒绝、取消、恢复、非 TTY、异常退出与 JSON。跨平台动态 resize 矩阵不在本地候选声明内。
- [x] 发布包在干净临时目录以 offline npm 模式安装，并运行 TUI、FakeModel、只读 replay 与完整离线 gate。
- [x] Action 16 `1.0` 报告稳定、预算明确，只公开 check ID/result，不序列化 hidden predicate 或原始场景输出。
- [x] 4A/4B 与 context/Repo Map/resume 各自在 pair 内使用相同任务、预算和 FakeModel 指纹；不适用项必须显式记录。
- [x] 所有真实模型用例默认关闭，并在报告中固定为 MiniMax 未授权、未运行、零请求、零费用。
- [x] 发布前 `npm run check`、focused tests、`./init.sh` 和包级验证全部通过。
- [x] 只生成 private/UNLICENSED 本地候选；npm publish、tag、远端 release、merge 和 push 仍等待单独授权。

### 建议测试类型

- PTY/进程端到端测试。
- renderer golden、JSON schema 与报告稳定性测试。
- 安装包 smoke test 和跨支持平台矩阵。
- 权限、ANSI 注入、路径、symlink、取消竞态安全回归。
- Action 7 fixture-based ablation 与预算统计测试。
- 人工可用性 review；与自动 correctness grader 分开记录。

### 与现有 Action 的衔接

- **4A/4B：** 在同任务/同预算下做编辑协议消融，保留各自失败语义。
- **5：** 真实 MiniMax 只在单独授权后作为受控实验变量。
- **6：** 每个评测运行引用 versioned trajectory，但不以轨迹代替 grader。
- **7：** 复用 fixture 隔离、hidden checks、预算、取消和稳定报告。
- **8：** 复用 Action 8 的公平矩阵/报告方法，对未来压缩/恢复做离线消融，并验证 replay 仍不执行模型或工具。

---

## Action 17：显式真实 MiniMax Interactive Host

**状态：** 已完成显式 live host；真实 MiniMax smoke 仍需单独执行授权

**一句目标：** 用独立、显式、fail-closed 的 `npm run tui:live` 入口把
MiniMax adapter 注入现有 TUI/AgentSession/tool/approval/cancel/event Core，
同时保持离线 CLI 永不因环境变量自动切换 provider。

### Action 18 后续装配边界（2026-08-01）

- 长期 Thread、Host-owned file store、受控摘要与短期 AgentSession/Run 分层已在
  Core 实现；本 Action 未改动 `tui:live` 或离线 CLI 装配。
- 后续 TUI 只可列出/打开严格解码的安全 Thread 历史与事件索引，不读取存储
  路径、checkpoint、trajectory、provider state、原始工具 I/O、旧 approval/grant。
- 继续 Thread 必须输入新指令，创建新 Session/Run，重新校验当前工作区和权限，
  创建 fresh approval，并保持 `allowSessionGrants: false`；打开历史不得自动执行。
- 默认测试和评测继续使用 FakeModel。将 ModelThreadSummarizer 接到 MiniMax 必须
  沿用现有 `LIVE` 明示确认与费用/外发披露，且需要单独授权的 live 验证。

### 已实现范围

- `tui:live` 与离线 `src/cli/main.ts` 分离；后者继续只构造 FakeModel。
- 双端 TTY 校验通过后，先披露真实请求、可能费用，以及任务、上下文、
  工具定义和工具结果可能外发，再要求精确输入 `LIVE`。
- 只有确认后才读取工作区 `.env`；只接受 allowlist 内 MiniMax 字段，
  文件必须是有界、常规 UTF-8 文件，符号链接拒绝。
- 复用现有七工具 registry、AgentLoop、AgentSession、安全 AgentEvent
  renderer、逐调用审批、Ctrl+C、取消恢复与新 run/fresh approval 语义。
- live host 使用丢弃型 trajectory sink；providerState/thinking 仅保留在
  进程内 Session continuation，不进入终端、trajectory 或日志。
- provider adapter 固定 SDK `logLevel: off` 和 silent logger，ambient
  `ANTHROPIC_LOG` 不能启用请求/响应 body 日志。
- 配置、TTY、确认和 bootstrap 失败均使用固定消息 fail closed，且不会
  退回离线模型、调用 probe 或发起第一条模型请求。
- 自动验证仅使用 mock ModelAdapter 和本地 fixture；默认不调用 MiniMax。

### 明确非目标与安全边界

- 不自动执行 `probe:live`、`demo:live` 或 live smoke。
- 不新增工具、任意 shell、Git 提交/推送、网络工具或自动审批。
- 不提供 provider token delta streaming、强制终止非协作进程、持久
  session、可执行 trajectory 或跨进程恢复。
- 模型调用本身仍会把任务/上下文/工具定义/工具结果发送给配置的
  MiniMax endpoint；这是启动披露的一部分，不是脱敏保证。

### 验收标准

- [x] 显式命令与离线入口隔离，环境变量不会切换默认 CLI。
- [x] 非 TTY、配置缺失、EOF/中断/拒绝和 bootstrap 错误均在调用前拒绝。
- [x] mock 测试覆盖七工具注入、写审批、Session/Event、Ctrl+C 与安全输出。
- [x] API key、headers、providerState、thinking 不进入终端/trajectory/log。
- [x] Node 20 focused、最终 `./init.sh`、独立只读安全审查全部通过。
- [x] Action 状态/evidence 已更新；本地提交、不合入、不推送。

---

## 推荐实施顺序与阶段检查点

推荐顺序：

```text
9 → 10 → 12 → 13 → 11 → 14 → 15 → 16 → 17
```

这一顺序先建立可交互入口和 session 状态，再在扩大工具能力、丰富 UI 之前完成权限边界；随后补充 Repo Map、任务恢复，最后统一评测和发布。

### Action 9 结束检查点：可交互但仍最小

- CLI 能用 FakeModel 完成多轮输入、帮助和退出。
- 不增加任意命令或隐式 live model。
- run id、stop reason、stdout/stderr 和退出码可验证。
- focused tests、`npm run check`、`npm test`、`./init.sh` 全部通过。

### Action 10 结束检查点：session 可读、可界定

- session schema 版本化、持久化有失败语义、context 有硬预算。
- 只读 replay 与可执行恢复严格分离。
- 未授权恢复不调用模型或工具。
- 损坏/过大/跨工作区 session 的拒绝证据齐全。

### Action 12 结束检查点：副作用先有门

- allow/ask/deny、规则优先级和 session grant 有确定性测试。
- protected path/操作无法被低优先级授权绕过。
- 非交互 ask 默认拒绝；等待审批可取消。
- Action 4A/4B 原有内部安全检查无回归。

### Action 13 结束检查点：工具扩展不退化为 shell

- 每个工具有固定 executable、参数 schema、cwd、timeout 和输出上限。
- Git/验证能力限于明确 allowlist，不含 commit/push/reset/package install。
- 写调用仍串行，结构化错误仍能回到 AgentLoop。
- 注入、逃逸、symlink、超限和取消测试通过。

### Action 11 结束检查点：呈现与执行解耦

- plain/JSON 输出稳定，全屏或彩色能力可降级。
- ANSI/control-sequence 不能伪造审批或破坏终端。
- renderer 异常不改变权限与 AgentLoop 结果。
- 退出、错误和取消后终端状态恢复。

### Action 14 结束检查点：上下文可解释且可失效

- Repo Map 有硬预算、ignore/symlink/protected path 边界。
- 编辑后相关缓存明确失效。
- map 不可用时可退化到已有工具。
- 上下文选择记录来源、原因和截断量。

### Action 15 结束检查点：中断不冒充完成

- 状态机、AbortSignal、grace period 和 evidence incomplete 语义通过竞态测试。
- 恢复使用新 run id、重新授权和重新读取。
- 写工具不被盲目重放。
- 崩溃、取消、超时和预算耗尽均有可恢复证据。

### Action 16 结束检查点：离线证据足以发布候选

- PTY、权限、取消、恢复、报告与打包 smoke tests 全部通过。
- 4A/4B 和 context/resume 消融口径一致。
- 真实 MiniMax 用例明确记录为未授权、未运行。
- 只形成可审查的发布候选；commit、push、tag 和发布仍等待用户明确授权。

### Action 17 结束检查点：live host 显式且 fail closed

- 离线 CLI 不读取 `.env`，只有 `tui:live` 能进入 live bootstrap。
- TTY、披露确认和配置读取按顺序发生；任何失败均不构造 provider 或调用模型。
- live runner 复用 Session/Event/approval/cancel/tool Core，不记录 provider continuation trajectory。
- 自动门禁保持 mock/network-free；任何真实 smoke 另行等待明确执行授权。
