# Action 0–8 Roadmap 与维护历史

## 文档定位

本文面向后续维护者，记录 Coding Agent Harness 从仓库骨架到离线编辑协议消融框架的演进。

这里严格区分四种状态：

- **完成（implemented）：** 功能达到当时定义的验收标准，并有测试或文档证据。
- **合入（integrated）：** 对应代码已经出现在当前本地 `main` 历史中。
- **推送（published）：** 对应 commit 已经存在于当前 `origin/main`。
- **真实模型验证（live validated）：** 实际调用过真实 provider；不能由 FakeModel、adapter 单测或 live plan 推导。

文档快照：

- 本地 `main`：`0994b04`
- `origin/main`：`f94fd2c`
- 本地分支相对远端领先 5 个 commit。
- Action 0–8 在 `feature_list.json` 中均为 `done`，并已合入本地 `main`。
- 远端发布范围截至 Action 4B；Action 6–8 尚未推送。
- Action 5 有一次受控真实 MiniMax 验证。
- Action 8 只有离线 FakeModel 消融；真实 MiniMax ablation 未授权、未运行。

> 编号说明：早期文档曾把 Context/Resume 暂称为 Action 8。当前实际 Action 8 已固定为“离线编辑协议消融框架”；Context/Resume 是未来待重新编号的共享 Core 工作。

## 项目目标

项目目标不是包装一个隐藏控制流的 Agent framework，而是从一组可测试、可审查的显式边界构建 Coding Agent：

1. 用 `ModelAdapter` 隔离 provider。
2. 用 `AgentLoop` 明确模型—工具—观察—终态循环。
3. 用 `ToolRegistry` 统一工具注册、错误回传和读写串行策略。
4. 用受控文件、命令和编辑工具限制副作用。
5. 用 versioned trajectory 记录运行证据，用 replay 只读恢复可见性。
6. 用独立 Evaluation Harness 判断任务结果，不把轨迹误当作正确性证明。
7. 用离线消融框架在固定评测条件下比较编辑协议。

## 整体架构

```mermaid
flowchart TD
    User["任务 / CLI / 未来 TUI-GUI"] --> Loop["AgentLoop"]

    Loop --> Adapter["ModelAdapter"]
    Adapter --> Fake["FakeModel<br/>默认离线测试"]
    Adapter --> MiniMax["MiniMax Anthropic-compatible Adapter<br/>显式 live 配置"]

    Loop --> Registry["ToolRegistry"]
    Registry --> ReadTools["list_files / read_file / search_code"]
    Registry --> Command["受控 run_command"]
    Registry --> Patch["Action 4A: apply_patch"]
    Registry --> Direct["Action 4B: search_replace / write_file"]
    ReadTools --> Observation["ToolObservation"]
    Command --> Observation
    Patch --> Observation
    Direct --> Observation
    Observation --> Loop

    Loop -. "run_started / step / run_finished" .-> Trajectory["Versioned Trajectory"]
    Trajectory --> Replay["Read-only Replay"]

    Eval["Action 7 Evaluation Harness"] --> EvalAdapter["EvaluationAgent Adapter"]
    EvalAdapter --> Loop
    Eval --> Fixtures["Isolated Fixtures"]
    Eval --> Grader["Hidden Deterministic Grader"]
    Eval --> Reports["Budgets / Diff / Stable Report"]
    Trajectory -. "仅引用或摘要，不作为评分" .-> Reports

    Ablation["Action 8 Edit-Protocol Matrix"] --> Eval
    Ablation --> Patch
    Ablation --> Direct
```

### 核心职责分界

- **Agent Core：** `AgentLoop`、消息、tool call、observation、stop reason。
- **模型层：** `ModelAdapter` 隔离 provider-specific API；AgentLoop 不依赖 MiniMax SDK 形态。
- **工具层：** 路径、安全策略、大小、编码、取消、原子/恢复语义均在工具内部执行。
- **Trajectory：** 记录运行发生了什么，保持有界和可审查。
- **Replay：** 只读解析 trajectory；不调用模型、不执行工具、不等于 resume。
- **Evaluation：** 隔离 fixture、施加预算、运行 agent、捕获 diff、执行 hidden grader。
- **Ablation：** 固定评测条件，只改变编辑协议；不改变 grader，也不代表真实模型优劣。

---

## Action 0：Project Harness 与 TypeScript 基线

### 目标

建立可重复启动、可跟踪状态、可在跨 session 后恢复工作的仓库 harness。

### 主要交付

- `AGENTS.md`：启动流程、工作规则、Definition of Done。
- `feature_list.json`：Action 状态来源。
- `progress.md`、`session-handoff.md`：连续性与交接。
- `init.sh`：统一执行 typecheck、全量测试和离线 demo。
- TypeScript、Vitest、Node/npm 配置与 `.nvmrc`。
- `.gitignore`：密钥、trajectory、generated report 和 local notes 边界。

### 安全与范围边界

- API key 只允许来自本地环境，不进入 Git。
- 默认验证不使用网络，不调用真实模型。
- 一个 Action 一次只处理一个明确范围。
- “完成”必须同时具备实现、验证、证据和可重启性。

### 验证方式

- harness 结构检查。
- `npm run check`
- `npm test`
- `npm run demo`
- `./init.sh`

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：已推送，是 `origin/main` 祖先。
- 主要提交：`368ea84 feat: bootstrap coding agent harness with MiniMax integration`
- 真实模型验证：Action 0 本身不需要。

---

## Action 1：Deterministic Minimal Agent Loop

### 目标

实现最小、显式、可离线测试的模型—工具循环。

### 主要交付

- `ModelAdapter`、`FakeModel`。
- `Tool`、`ToolRegistry`、结构化 `ToolObservation`。
- `AgentLoop`：
  - task → model；
  - tool call → registry；
  - observation → model；
  - final answer / failed / max steps。
- provider-neutral request messages。
- in-memory / JSONL trajectory sink 基线。
- 无网络 FakeModel demo。

### 安全与范围边界

- AgentLoop 不读取 provider 密钥。
- FakeModel 测试不证明真实模型质量。
- 未知工具与工具失败作为 observation 返回，不让异常逃出循环。
- 核心控制流保持显式，不引入隐藏 loop 的 Agent framework。

### 验证方式

- FakeModel 单轮、工具回流、未知工具、max steps 与模型失败测试。
- request snapshot 与 provider-specific state 边界测试。
- 当时证据：4 个测试文件 / 11 个测试。

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：已推送。
- 主要提交：
  - `368ea84 feat: bootstrap coding agent harness with MiniMax integration`
  - `910886c feat: add trajectory request observability`
- 真实模型验证：Action 1 核心验收使用 FakeModel。

---

## Action 2：Bounded Filesystem 与 Search Tools

### 目标

让 Agent 能在工作区内安全、有限地列目录、读文本和做 literal code search。

### 主要交付

- `list_files`
- `read_file`
- `search_code`
- workspace-relative 规范化输出。
- structured tool error 与 AgentLoop `role: "tool"` 错误回流。
- entry、visited、file bytes、match、read/output bytes 等硬限制。

### 安全与范围边界

- 仅只读；不包含写、删、patch、shell 或网络。
- lexical 与 canonical path 必须留在工作区。
- symlink 可列出但不遍历；最终读取使用 no-follow 防护。
- 只接受 regular、NUL-free、有效 UTF-8 文本。
- Node pathname API 不能消除恶意并发父目录替换的 TOCTOU 风险，文档不作过度承诺。

### 验证方式

- 相对路径、工作区内绝对路径、越界与 symlink。
- UTF-8、NUL、超大文件、遍历/输出截断。
- structured error 与 AgentLoop observation。
- 当时证据：focused 35；全量 5 个文件 / 41 个测试；`./init.sh` 通过。

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：已推送。
- 主要提交：`87d553f feat: add bounded workspace read tools`
- 真实模型验证：不需要，验收为离线确定性测试。

---

## Action 3：Controlled Shell Runtime

### 目标

建立一个 fail-closed、无 shell 展开、可取消且输出有界的最小命令执行边界。

### 主要交付

- `run_command`
- direct spawn，强制 `shell: false`。
- executable 固定路径解析。
- 公共策略只允许精确的：
  - `pwd`
  - `ls`
  - `ls -a`
  - `ls -l`
  - `ls -la`
- timeout、AbortSignal、POSIX process-group 终止。
- stdout/stderr 共用大小预算和 UTF-8 截断元数据。

### 安全与范围边界

- 不允许 PATH lookup、任意 executable、路径操作数、未知 flag 或 shell expression。
- 不允许 Git、npm、网络、写命令或任意 shell。
- cwd 必须在工作区内。
- 进程组终止覆盖普通子进程，但不是任意平台/恶意进程的绝对强杀保证。
- realpath → stat → spawn 仍保留 pathname TOCTOU 边界。

### 验证方式

- allowlist/denylist 参数矩阵。
- shell 元字符保持 literal。
- cwd 越界、symlink、timeout、cancel、process group、输出截断。
- 当时证据：focused 28；全量 6 个文件 / 69 个测试；`./init.sh` 通过。

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：已推送。
- 主要提交：`14c9bb0 feat: add controlled shell runtime`
- 真实模型验证：不需要。

---

## Action 4：Controlled Editing

Action 4 被明确拆分为两个阶段，以保留可比较的编辑协议，而不是把所有写能力混成一个工具。

### Action 4A：`apply_patch` 基线

#### 目标

实现受控 unified-diff 编辑，并保留为后续 ablation 的 patch baseline。

#### 主要交付

- 只支持 existing regular UTF-8 file。
- 精确 `---` / `+++` 与 `@@` hunk。
- context/removal 必须 byte-for-byte 匹配；不做 fuzz 或 offset search。
- 多文件先全部解析和验证，再进入写阶段。
- same-directory temp、hard-link backup、per-file atomic rename。
- caught failure rollback 与 `PATCH_WRITE_FAILED` / `PATCH_RECOVERY_FAILED`。
- write-capable batch 串行执行。

#### 安全与范围边界

- 不支持 create/delete/rename/binary/permission/Git metadata。
- 保护 Git、环境/凭据、依赖、生成物、trajectory、report 和 local notes 路径。
- ordinary POSIX mode 可保留；special mode 拒绝。
- 不承诺多文件 crash-atomic visibility，也不保证 ACL/xattr。

#### 验证方式

- exact apply、context mismatch、跨文件 prevalidation。
- protected path、symlink、编码、大小、mode。
- commit failure、rollback、recovery details。
- AgentLoop write serialization。
- 当时证据：focused 2 文件 / 43 测试；全量 7 文件 / 107 测试。

#### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：已推送。
- 主要提交：`61f2891 feat: add controlled apply_patch baseline`

### Action 4B：`search_replace` 与 `write_file`

#### 目标

增加更窄的直接编辑协议，同时保留 4A 作为独立 baseline。

#### 主要交付

- `search_replace`
  - literal、case-sensitive、non-overlapping；
  - 默认必须恰好匹配一次；
  - `expectedOccurrences` 必须与完整匹配数一致；
  - not found、ambiguous 和 count mismatch 都 write-free。
- `write_file`
  - `overwrite` 只允许 existing file；
  - `create` 只允许 missing target；
  - create 使用 atomic no-clobber link。
- 单文件 pre-commit revalidation。
- `EDIT_WRITE_FAILED` 与 `EDIT_RECOVERY_FAILED`，包含明确 `committed` 语义。

#### 安全与范围边界

- 与 4A 共用工作区、protected path、symlink、UTF-8、regular file 和大小策略。
- overwrite 保留 ordinary mode；create 使用受限 mode。
- 单文件 commit visibility 原子，但不承诺 power-loss durability 或 directory fsync。
- 同一 ToolRegistry batch 内写工具串行；不同 AgentLoop 实例仍可竞争。

#### 验证方式

- success、not found、ambiguous、explicit multi-match。
- create/overwrite precondition、no-clobber。
- stale target、symlink、protected path、编码、大小。
- atomic failure、cleanup failure、无部分覆盖。
- 当时证据：focused 34；4A+4B+AgentLoop 77；全量 8 文件 / 141 测试。

#### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：已推送，当前 `origin/main` 即此提交。
- 主要提交：`f94fd2c feat: add controlled direct edit tools`

---

## Action 5：Real Model Adapter

### 目标

保持 AgentLoop provider-neutral，同时接入一个真实模型 provider，并验证 tool-loop 所需的 continuation state 与密钥边界。

### 主要交付

- `AnthropicCompatibleModel` 实现。
- MiniMax China Anthropic-compatible endpoint 适配。
- live config、model probe 与显式 live demo。
- 多 content block、thinking/signature/text/tool call 的有序保留。
- request snapshot 与 provider continuation state 分层。
- API key 不进入 messages、result、trajectory 或 Git。

### 规划与实现差异

原规划曾写“OpenAI-compatible adapter”，实际实现选择了 **MiniMax Anthropic-compatible API**。

这不是 Agent Core 抽象目标的变化：

- 抽象目标始终是 `ModelAdapter`；
- AgentLoop 只看到 provider-neutral request/result；
- provider-specific request shape、continuation state 和认证被隔离在 adapter/config 内；
- 未来若增加 OpenAI-compatible provider，应新增 adapter，而不是改写 AgentLoop。

### 安全与范围边界

- `.env` 只用于本地 live 运行，不进入 Git。
- model-list probe 只验证网络、认证和模型可见性，不等于生成质量。
- 不跨 MiniMax China/International endpoint 自动重试 key。
- providerState 可包含敏感 continuation 数据，只能在受控本地证据中处理，本文不记录其内容。

### 验证方式

- adapter request/response、tool continuation 与配置单元测试。
- key 不出现在 trajectory 的安全测试。
- 一次受控 live model list probe 和两步 tool loop。
- live 证据记录在 `reports/action-5-live-validation.md`，不包含 key。

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：已推送。
- 主要提交：`368ea84 feat: bootstrap coding agent harness with MiniMax integration`
- 真实模型验证：**是**，完成过一次有界 MiniMax China 验证；这不代表后续实验自动获批。

---

## Action 6：Versioned Trajectory 与 Read-only Replay

### 目标

把一次 AgentLoop 运行记录为有版本、有界、可恢复读取的证据，同时保证 replay 永远不执行模型或工具。

### 主要交付

- schema version `1`。
- 三类 JSONL record：
  - `run_started`
  - `step`
  - `run_finished`
- 显式 stop reason：
  - `completed`
  - `max_steps`
  - `failed`
  - `cancelled`
- aggregate usage/duration。
- schema-preserving truncation metadata。
- normalized sensitive-field redaction。
- workspace diff tracker：
  - `unconfigured + unavailable`
  - `declared_read_only + unchanged`
  - `snapshot_hook + changed/unchanged`
- `readSessionReplay` 与 replay CLI。

### 安全与范围边界

- JSONL 单条、字符串、数组、对象键、深度和节点数均有上限。
- 已知敏感字段名会脱敏，但这不是自然语言 secret scanner。
- trajectory 可包含敏感任务、模型或工具文本，保持 Git ignored。
- content-free diff 不保存文件内容，也不能独立证明任务正确。
- replay 只做选择、校验、排序和 recoverable issues；不构造 ModelAdapter、ToolRegistry 或 executable resume。

### 与 Action 7 的职责区分

- Action 6 回答：**运行过程记录了什么、怎样停止、有哪些可恢复证据？**
- Action 7 回答：**最终工作区是否满足任务与预算？**
- trajectory 可以被 Action 7 引用，但不能取代 grader。

### 验证方式

- 完整 lifecycle、usage、stop reason 和 diff。
- oversized record、long history、schema-preserving truncation。
- cancellation、乱序、损坏、重复、未知版本和 incomplete run。
- unsafe/inconsistent diff 与不可能 lifecycle 拒绝。
- 当时证据：focused 2 文件 / 18 测试；隔离全量 7 文件 / 82 测试。

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：**尚未推送**；当前 `origin/main` 不包含此 commit。
- 本地 main 提交：`aa7f0b1 feat: add trajectory and session replay`
- 原独立 worktree commit：`354f5c9`
- 真实模型验证：Action 6 验收使用离线运行；trajectory 能力本身不需要 live。

---

## Action 7：Offline Evaluation Harness

### 目标

提供与 Agent Core 解耦的离线 Evaluation Harness，用 isolated fixture、预算和 hidden deterministic grader 判断任务结果。

### 主要交付

- 6 个小型 public tasks 与独立 fixture。
- public task 与 hidden `graderRules` 分离。
- `EvaluationAgent` / `AgentLoopEvaluationAdapter`。
- 每次运行复制到 fresh temporary workspace。
- step/time/token budget。
- file content、JSON value/keys、file absent、workspace change、allowed changes grader。
- sorted content-free diff。
- stable report 与 JSON schema。
- cleanup-on-pass / retain-on-failure。
- timeout abort grace 与 `incomplete_agent_active`。

### 安全与范围边界

- hidden checks 与 fixture path 不传给 agent。
- base fixture 不允许 symlink；evidence capture 发现 symlink 时 fail closed。
- grader target 通过但预算耗尽，最终仍失败。
- finite token budget 不可观测时 `token_budget_unavailable`。
- in-process adapter 无法硬杀忽略 abort 的 agent；此时不与潜在写入竞态 snapshot。
- 小型 fixture 只证明回归场景，不代表广泛真实软件工程能力。

### 与 Action 6 的职责区分

- Action 6 trajectory 是过程证据。
- Action 7 grader、workspace diff 和 budget 决定 evaluation pass/fail。
- Action 7 只接受可选 trajectory reference/summary，不依赖 JSONL 内部格式。
- “轨迹完整”不等于“任务通过”；“最终答案看起来正确”也不等于 grader 通过。

### 验证方式

- fixture 隔离与 base fixture 不变。
- hidden checks 不泄漏。
- AgentLoop + FakeModel + allowed tool registration。
- cancel、step/time/token budget。
- unexpected diff、symlink、stable report、retained failure evidence。
- 整合证据：focused 1 文件 / 15 测试；全量 10 文件 / 169 测试；`./init.sh` 通过。

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：**尚未推送**。
- 本地 main 提交：`4a78c7e feat: add offline evaluation harness`
- 原独立 worktree commit：`80710af`
- 真实模型验证：没有；Action 7 默认且当前证据均为离线。

---

## Action 8：Offline Edit-Protocol Ablation Framework

### 目标

在 Action 7 固定 harness 下比较 patch、search/replace 和 whole-file write 三种编辑协议，并建立可审查的 raw/aggregate 实验报告。

### 主要交付

- 三种 profile：
  - `patch-only`
  - `search-replace-only`
  - `write-file-only`
- 固定 adapter、FakeModel class、system prompt、只读工具、task、fixture、预算、seeded response schedule 和 usage。
- common-task primary comparison。
- file-create task：
  - write-file 为 `profile_only`
  - patch/search-replace 为 `not_applicable`
  - 不进入跨 profile 分母。
- versioned manifest、raw run、aggregate JSON/Markdown schema。
- success、edit failure、recovery、steps、model calls、token availability、duration、unexpected diff 和 stop reason 指标。
- exclusive、atomic、no-overwrite artifact publication。
- fail-closed live plan validator。

### 安全与范围边界

- FakeModel response script 包含 protocol-specific arguments，因此结果只验证实验框架，不证明真实模型偏好。
- generated report 可能含任务、grader evidence、错误或 retained workspace path，默认 Git ignored。
- raw report 不保存环境变量、providerState、tool arguments 或 tool output。
- live plan：
  - 要求 exact config filename、显式授权与正数 run/token/USD cap；
  - 不加载 `.env`；
  - 没有 live adapter；
  - 不调用网络或模型。
- 真正 MiniMax ablation 必须有新的实现审查和用户显式授权。

### 验证方式

- fair matrix、N/A/profile-only denominator。
- isolated run 与 deterministic recovery metrics。
- fixed clock/seed/id reproducibility。
- raw/aggregate schema、拒绝覆盖和原子发布。
- unexpected diff、same-file collateral change、token unavailable。
- live plan default-deny 与 exact-key budget validation。
- 当时证据：Action7+8 focused 2 文件 / 23 测试；全量 11 文件 / 177 测试。

### 当前状态与提交

- 功能状态：`done`
- 本地 main：已合入。
- 远端：**尚未推送**。
- 本地 main 提交：`bbb8973 feat: add offline edit-protocol ablation`
- 原独立 worktree commit：`6b84973`
- 真实模型验证：**没有**；目前只有 FakeModel baseline。
- 真实 MiniMax ablation：**未授权、未运行**。

---

## 当前里程碑

截至本快照：

- Action 0–8 均已实现并合入本地 `main`。
- `origin/main` 发布到 Action 4B；Action 6–8 仍是本地领先提交。
- 当前仓库标准门禁：
  - TypeScript check：通过；
  - 全量测试：12 个文件 / 185 个测试通过；
  - FakeModel demo：通过。
- 当前 185 个测试包含后续 Action 9 CLI 测试；Action 8 完成时的阶段全量证据为 177 个测试。
- Action 5 的一次 live validation 与 Action 8 的 FakeModel ablation 是不同证据，不能互相替代。

## 进入 TUI Roadmap（Action 9+）的前提

Action 9 的 process-local、FakeModel-only CLI 基线已经合入本地 `main`。继续推进 Action 10+ 前，应保持以下前提：

1. **共享 Agent Core 不复制**
   - CLI/TUI/GUI 共用 AgentLoop、ModelAdapter、ToolRegistry、Trajectory 和 Evaluation 边界。
2. **Session/Event 先稳定**
   - session id、run id、event sequence、context budget 与持久化 schema 需要版本化。
3. **ApprovalProvider 先于扩写工具**
   - 写文件与命令审批必须由 Core 决策，UI 不能直接执行工具。
4. **取消与恢复诚实**
   - cancelled/interrupted 不等于 completed；replay 不等于 resume。
5. **继续离线优先**
   - 默认 FakeModel；任何真实 MiniMax TUI/GUI 或 ablation 运行都需单独授权。
6. **统一评测**
   - TUI/GUI 的交互 E2E 与 Action 7 的任务 correctness grader 分层验证。

后续规划：

- [TUI 路线图](TUI_ROADMAP.md)：Action 9–16 的交互式 CLI/TUI、Session、审批、工具扩展、Repo Map、取消/恢复与发布。
- [GUI 路线图](GUI_ROADMAP.md)：与 TUI 并列、共享 Agent Core 的 Web/Electron GUI 路线。

## 维护者快速核对

```bash
nvm use
npm run check
npm test
./init.sh
git status -sb
git diff --check
```

上述默认命令不调用 MiniMax。真实模型入口必须显式选择，并遵守对应授权、预算和敏感数据边界。
