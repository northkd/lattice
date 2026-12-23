<p align="center">
  <img src="doc/images/lattice-hero.png" alt="Lattice：多 Agent 合作通信的科研 harness" width="100%">
</p>

<p align="center">
  <strong>多 Agent 合作通信的科研 harness</strong><br>
  <sub>让一个研究目标，长成一支会分工、会争论、会交付、可核验的 Agent 团队。</sub>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-D97757?style=flat-square" alt="License: Apache 2.0"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A522.19-1C1917?style=flat-square" alt="Node.js >= 22.19"></a>
  <a href="#安装与启动"><img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-1C1917?style=flat-square" alt="Platform: Linux | macOS"></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.32.0-78716C?style=flat-square" alt="Version 0.32.0"></a>
  <a href="docs/DEVELOPMENT.md"><img src="https://img.shields.io/badge/PRs-welcome-D97757?style=flat-square" alt="PRs welcome"></a>
  <a href="https://github.com/northkd/lattice/stargazers"><img src="https://img.shields.io/github/stars/northkd/lattice?style=flat-square&color=D97757" alt="GitHub stars"></a>
</p>

Lattice 是一个面向科研与复杂工程任务的 **多 Agent 合作通信 harness**。

它把一次研究变成一支真正的 Agent 团队：Lead 先交出一份带依赖关系的执行计划，你确认一次；每个队友都是一个独立的 Pi 会话，拥有自己的上下文、模型档位和用量账本；队友之间通过持久 peer mailbox 直接通信，把发现、反例和未解问题写进共享研究黑板；从证据清单、独立评审到发表授权，每一步都留下可核验的回执。

Dashboard 让你实时看见团队如何生长，也让你随时打开任意节点纠偏。它只是观察与控制的窗口：协作协议、任务队列和通信记录由独立宿主与会话持有，关闭网页不会让团队消失。

> **0.31 — 新名字，同一套协议。** Lattice 的前身是 Pi Research Harness。0.31 起启用新品牌、新 Logo 与这份新版 README；旧 `main` 原样保存在 `0.30` 分支。CLI、环境变量与默认安装目录保留兼容名，详见文末[版本与兼容性](#版本与兼容性)。

---

## 目录

- [为什么是 Lattice](#为什么是-lattice)
- [多 Agent 合作通信](#多-agent-合作通信)
  - [先 Plan 后 Work](#先-plan-后-work)
  - [每个队友都是独立会话](#每个队友都是独立会话)
  - [持久 peer mailbox：三种状态，一套边界](#持久-peer-mailbox三种状态一套边界)
  - [共享研究黑板：结论可以被质疑，也可以被取代](#共享研究黑板结论可以被质疑也可以被取代)
  - [一次协作如何发生](#一次协作如何发生)
- [科研 harness：让结论经得起追问](#科研-harness让结论经得起追问)
  - [证据链与发表授权](#证据链与发表授权)
  - [确认性设计：先冻结，再检验](#确认性设计先冻结再检验)
  - [证据清单、签名回执与评审证明](#证据清单签名回执与评审证明)
  - [交付前的独立冷读](#交付前的独立冷读)
  - [权限是可以收窄的](#权限是可以收窄的)
- [主线监督与人的位置](#主线监督与人的位置)
- [界面：看得见的协作](#界面看得见的协作)
- [架构](#架构)
- [安装与启动](#安装与启动)
  - [1. 安装](#1-安装)
  - [2. 配置模型](#2-配置模型)
  - [3. 启动工作台](#3-启动工作台)
  - [4. 先试一个隔离示例](#4-先试一个隔离示例)
- [版本与兼容性](#版本与兼容性)
- [文档](#文档)
- [参与贡献](#参与贡献)

---

## 为什么是 Lattice

普通的多 Agent 框架把“能并行”当作终点。Lattice 更关心并行之后的事：谁负责什么，彼此怎么说话，结论放在哪里，以及凭什么相信它。

| 你会遇到的问题 | Lattice 的答案 |
| --- | --- |
| 多个 Agent 各做各的，谁在做什么说不清 | **Plan-first DAG**：Lead 提交 1–64 项带 `dependsOn` 的任务图，人工确认一次，随后持久排队、按配额调度。 |
| 队友只是一次工具调用，换个任务就失忆 | **独立 Teammates**：每个队友是完整 Pi 会话，有独立上下文、用量账本和角色，还能继续带自己的 Subagent。 |
| 协作全靠提示词里的“你们商量一下” | **持久 peer mailbox**：宿主验证身份的请求/回复、三态投递、广播、独立确认与防循环保护。 |
| 结论散落在聊天记录里，过时了也没人知道 | **共享研究黑板**：结论、反例、死路与未解问题可发布、可质疑、可取代；历史保留，过时条目退出新会话摘要。 |
| “做完了”没有证据，评审只是形式 | **科研完整性链路**：主张账本、证据清单、确认性设计预注册、签名回执、独立评审与人工发表授权。 |
| 人只能等结果，或者全程盯盘 | **可控的团队**：Plan 确认、实时拓扑、逐节点纠偏、可持久化的项目主线监督，以及只读/禁委派/禁外发的会话限制。 |

<p align="center">
  <a href="doc/images/lattice-pillars.png"><img src="doc/images/lattice-pillars.png" alt="Lattice 六个协作支柱概念示意图：先 Plan 再开工、独立队友会话、持久 peer mailbox、共享研究黑板、证据与签名回执、主线监督与人的决定"></a><br/>
  <sub><b>六个协作支柱</b> — 原创概念示意图（非真实数据）：用一张图概括上表，把分工、通信、共享记忆、证据与人的决定画进协议</sub>
</p>

---

## 多 Agent 合作通信

### 先 Plan 后 Work

Lattice 不让你把目标扔给一群 Agent 后祈祷它们自行对齐。主 Agent 先通过 `research_dispatch` 提交结构化任务图，再开始执行。

- **1–64 项任务**，每项可以有显式 `dependsOn` 依赖；服务端校验 DAG，拒绝循环与越界分配。
- 首次提交的 Plan 需要你确认一次；确认结果写入研究记录，成为后续调度与权限校验的依据。
- 任务按依赖与并发配额推进：默认 **Multi-Agent 4、Subagent 3**，可在工作台调整；达到上限的任务进入队列，容量释放后按序补位。
- 队列、依赖、完成度与恢复信息由宿主持久化；服务重启或页面关闭后，团队状态不会退回原点。

### 每个队友都是独立会话

Teammate 不是主对话里的一次 `subagent` 工具调用。它是一个独立启动的 Pi 会话：

- 有自己的上下文、会话记录、角色、模型档位和用量账本，也能在权限范围内继续拆出下级 Subagent。
- 父子谱系、阶段、任务分配与汇报关系都有宿主记录；正式 `report` 永远回到直属父会话。
- 父会话可以重新打开并恢复已结束或失败的孩子继续工作，而不必新建一个失去历史的会话。
- 画布上的 **「详情与纠偏」** 直达任意节点：看完整日志，发补充指令，或暂停/收窄权限。

Subagent 则适合单会话内的轻量并行：代码检索、日志排查、diff 复核、文献对照等。两者共用同一套模型策略与证据记录，但生命周期和协作层级不同。

### 持久 peer mailbox：三种状态，一套边界

队友之间的通信由 `research_communication` 完成，支持 `send`、`pending`、`ack`、`reply`、`report`、`status`，以及黑板的 `blackboard` / `publish_finding`。

消息不是“发给一个会话 ID”那么简单。宿主根据已验证的工作流、谱系与任务关系解析收件人；同一已验证工作流内可以**跨 Plan** 协作。不同状态有不同规则：

| 队友状态 | 能做什么 | 为什么这样设计 |
| --- | --- | --- |
| `in_progress` | 点对点请求、回复、决定与进展即时送达，并唤醒对方 | 让正在工作的队友当场解决接口、证据与依赖问题 |
| `queued` | 只能按 `taskId` 留异步备忘，任务启动时可见；请求与回复会被拒绝 | 绝不让未启动的队友被提前唤醒，更不插队抢占并发额度 |
| `ended` | 不再接受队友的新消息；未决问题升级给父会话，父会话可重新打开它 | 避免僵尸会话被反复拉起，同时保留恢复路径 |

在这三种状态之上，通信协议还有几条硬规矩：

- **`ack` 只表示“收到”，不等于“已解决”。** 请求必须用 `reply` 对应到原 `requestId`；未答复的请求会留在 `pending` 中。
- **广播有明确的受众。** `to: "peers"` 发给自己 Plan 的队友，`to: "all-peers"` 发给已验证工作流内所有符合资格的队友；每个收件人单独确认。
- **`peerSettled` 防止无限等待。** 对方已结束或冲突无法继续时，未决问题升级给父会话，而不是让 Agent 永久轮询。
- **回复不是授权。** 同伴消息不能扩大任务范围，也不能绕过只读、禁委派、外发或发表限制；身份与关系由宿主验证，不能靠提示词自称。
- **消息是持久的。** 请求、回复与投递状态存放在宿主私有目录，不依赖浏览器窗口打开，也不散落到项目文件里。

### 共享研究黑板：结论可以被质疑，也可以被取代

团队需要一份共同记忆，但不是一份只增不减、过期也不删的备忘录。共享黑板让队友用 `publish_finding` 记录结论、观察、失败路径、工件或未解问题，并附上证据路径。

- **质疑而不删除**：在后续条目中用 `disputes` 指向旧条目，旧条目变为 `disputed`，历史仍然可见。
- **取代而不失忆**：核实之后，用 `supersedes` 发布替代条目；旧条目变为 `superseded`，从未来任务与子会话的启动摘要中剔除，但历史仍可追溯。
- **摘要是索引，不是证据本身**：黑板条目只提供索引化摘要；关键结论前必须核查其 `evidence[]` 文件，不要盲信带 `[DISPUTED]` 标记的条目。
- **按版本增量读取**：`blackboard` 支持 `sinceVersion` 与分页，减少轮询和重复阅读。

黑板不是又一个文件系统。它让团队知道“目前我们相信什么、谁在质疑什么、哪些问题还没有答案”，同时把真正的证据留在可核验的文件里。

### 一次协作如何发生

```mermaid
sequenceDiagram
    autonumber
    actor H as 研究者
    participant L as Lead 会话
    participant A as Teammate A
    participant B as Teammate B
    participant BB as 共享黑板
    H->>L: 确认研究目标与初始 Plan
    L->>A: research_dispatch 任务 A
    L->>B: research_dispatch 任务 B
    A->>B: research_communication 同行询问
    B-->>A: reply 与证据
    A->>BB: publish_finding 发布发现
    B->>BB: disputes 或 supersedes
    A-->>L: report 交付
    B-->>L: report 交付
    L-->>H: 汇总与人工发表确认
```

图里没有隐藏的“群聊”：每一次询问、回复、发布与质疑，都有明确的发送者、已验证的收件人、状态与持久记录。

---

## 科研 harness：让结论经得起追问

多 Agent 可以更快地产生结果，也更容易更快地产生错误。Lattice 把科研过程中的关键约束写进协议，而不是留给某一次提示词。

### 证据链与发表授权

- 研究目标绑定到研究约定（charter）；主张进入账本，记录状态、证据与未完成义务。
- 内部验收与对外发表是两件事。即使内部验收通过，发表仍需**明确的人工确认**，并生成宿主回执；撤回或后续变更同样留痕。
- 关键主张被修改后，旧验收不会被默默沿用；宿主写入不可删除的验收失效记录，避免陈旧证据“借壳通过”。

### 确认性设计：先冻结，再检验

- 比较性与机制性协议必须在正式测试访问前冻结；不完整或不适用于研究类型的预注册不会被强行归为确认性研究。
- 在看到正式测试结果后修改规则，会生成带 `postHoc: true` 的新版本；Lattice 拒绝追溯性冻结，并保留探索性结果与修订来源。
- 已用于模型选择的数据，不能再充当独立确认证据。这里是诊断与守卫，不替研究者决定科学价值，也不会自动触发实验或模型调用。

### 证据清单、签名回执与评审证明

- **证据清单（evidence manifest）**：对授权项目根目录内的常规文件流式计算 SHA-256，不跟随符号链接；明确区分 `verified` / `changed` / `missing` / `unchecked`，而不是拿文件名、大小或修改时间充数。
- **宿主签名回执**：由可信接收服务以 Ed25519 签发并原子持久化，覆盖阶段三评审的输入送达、逐轮执行与终止，主张的作者/评审/反例/异议处理，以及用户发表确认与撤回。
- **运行时模型身份**：评审者模型取自运行时观测到的真实模型，而不是启动参数里填写的候选名；作者或评审模型家族未知、或双方属于同一家族时，评审门会拦截。
- **材料冻结校验**：评审材料在启动前从磁盘快照重新计算哈希，并验证其确实进入了实际送达的提示词；终止与否由宿主记录的轮次回执和原始子会话产物决定，不采信工作流自报的 JSON。

### 交付前的独立冷读

高风险交付不是“让原作者再读一遍”。

- 高风险的完整稿件交付会映射到可选的手稿冷读与**强制的独立原始证据审计**；两者由 `research-critic` / `evidence-auditor` 承担，不能互相代替。
- 冷读只接受项目本地稿件文件，拒绝作者记忆或作者摘要；只有宿主签名回执能证明严格隔离，否则自动降级为普通阅读，而不是假装完成了冷读。
- 已验证的评审可以复用，但前提是材料与问题指纹一致；新的独立评审不会被旧结论冒充。

### 权限是可以收窄的

- 只读、禁委派、限制外发等限制绑定到 `(cwd, charterHash, sessionId, taskScope)`，存放在宿主私有目录，而不是项目文件里。
- 限制可以显式过期、人工撤销，或使用一次性授权；一次性授权不会自动升级为长期权限，子会话也不能凭空获得父级没有的权限。

这些机制位于 `extensions/research-loop/src/`：`confirmatory-design.mjs`、`evidence-manifest.mjs`、`review-attestation-bridge.mjs`、`delivery-review.mjs`、`session-restrictions.mjs` 等。它们是 Lattice 作为“科研 harness”与普通 Agent 编排器的分水岭。

<p align="center">
  <a href="doc/images/lattice-claim-journey.png"><img src="doc/images/lattice-claim-journey.png" alt="Lattice 科研完整性链路概念示意图：主张登记、确认性设计冻结、SHA-256 证据清单、独立评审与 Ed25519 宿主回执、人工发表确认"></a><br/>
  <sub><b>一条主张的可信旅程</b> — 原创概念示意图（非真实回执或研究数据）：从主张登记到人工发表确认，具体边界以正文与仓库机制为准</sub>
</p>

---

## 主线监督与人的位置

**主线监督**是 Lattice 里一个只盯方向、不抢执行的长期角色：`research-mainline-supervisor`。

- 它以**项目**为单位累积授权证据，只在有实质新材料的阶段检查点，才启动一次只读、全新的后台方向审查；不是每次测试完成或清理回合都打扰它。
- 模型由部署者指定，不硬编码作者账号或模型；未配置时拒绝启动，也不会偷偷换成默认模型。
- 监督结果区分**方向判断**与**科学支持**：基础设施故障或历史缺口不会让整个项目停摆；只有有具体证据的 `OFF_TRACK` 限制才会暂停被点名的文件分支。
- 是否允许后台审查、允许它读取哪些证据路径，需要项目内显式同意。它不替代前台阶段验收，不自动接管任务，也不是操作系统沙箱。
- 人力可以中止或解除某条限制，历史与结果仍然保留；跨 Plan 咨询前序标准时，可以询问它，而不必唤醒已经结束的队友。

人仍然掌握真正不可委托的部分：确认初始 Plan、随时纠偏、暂停/恢复队友、决定证据范围，以及**确认是否对外发表**。

---

## 界面：看得见的协作

工作台把同一支团队的 Plan、独立队友、Subagent 和多次执行画在一张图上：

- **统一的 L0–L4 拓扑**：主 Agent → Plan → Multi-Agent → Subagent → 执行记录。点击节点原地展开，不切换页面，也不弹窗打断。
- **三种通信状态的实时反馈**：进行中、排队中、已结束的节点有清楚区分；请求/回复路径与黑板事件可以在协作流里查看。
- **Plan 进度与并发配额**：顶部显示完成度与排队情况，可直接调整 Multi-Agent / Subagent 并发；超额任务自动排队补位。
- **人工入口**：任意节点的「详情与纠偏」、暂停/恢复、主会话选择、资料接入与项目设置，都在界面里完成。
- **明暗主题与 PWA**：可安装到桌面或手机；窄屏下仍保留嵌套协作与内联执行卡片。
- **用量与观测**：会话用量、总额与月报使用同一套模型标识；费用不在浏览器里伪造，缺数据时明确显示缺口。

以下三张图来自当前 Lattice 部署的暗色工作台真实截图，裁去了左侧聊天栏；图中的项目路径、会话名、权限与目标绑定、巡检摘要、任务标题、节点内容、消息正文、时间戳与黑板条目等，均已用不透明隐私面板替换或遮蔽。截图不展示真实模型标识、费用或研究内容，只保留通用界面结构、协作标签与状态计数。

<p align="center">
  <a href="doc/images/lattice-topology.png"><img src="doc/images/lattice-topology.png" alt="Lattice 真实部署截图（已脱敏）：暗色拓扑视图，包含 Plan 任务节点、依赖连线、并行轨道与主线监督"></a><br/>
  <sub><b>拓扑</b> — Plan 任务图、节点状态、依赖连线与轨道；任务标题、节点内容与巡检摘要已用不透明隐私面板脱敏</sub>
</p>

<table>
<tr>
<td width="50%" align="center"><a href="doc/images/lattice-communication.png"><img src="doc/images/lattice-communication.png" alt="Lattice 真实部署截图（已脱敏）：暗色通信视图，左侧为时间流，右侧为 Agent 之间的请求、回复与进度线程"></a><br/><sub><b>通信</b> — 左侧时间流与右侧线程；请求、回复、进度与待回复状态保留，列表项、消息正文与时间戳已脱敏</sub></td>
<td width="50%" align="center"><a href="doc/images/lattice-blackboard.png"><img src="doc/images/lattice-blackboard.png" alt="Lattice 真实部署截图（已脱敏）：暗色共享研究黑板，双列卡片展示研究结论与分类计数"></a><br/><sub><b>黑板</b> — 双列研究结论卡片与分类计数；卡片正文、证据标签与时间戳已脱敏</sub></td>
</tr>
</table>

> 截图来自实际运行的 Lattice 暗色工作台；图中隐私面板表示原文已隐藏，并非合成演示数据。`Plan1`、`Plan2`、`Agent 协作` 等为通用界面标签，不对应任何真实项目。

---

## 架构

![Lattice 总体架构与双模式协同](doc/images/architecture-overview.png)

- **Dashboard**：浏览器中的观察与控制界面，同时也是 PWA。负责工作台、实时拓扑、文件、研究总览与用量展示。
- **Workbench Sync**：独立同步进程，把宿主上的会话、Plan、队列和证据投影为工作台状态。不启动它，实时运行进度与拓扑就不会进入网页。
- **research-host**：无浏览器的独立会话宿主与本地 API。负责 Multi-Agent 派发、peer mailbox、共享黑板、宿主回执与主线监督等状态；默认只监听回环地址。
- **research-loop**：Pi 扩展，向 Agent 暴露协作、研究账本、评审与证据工具，并在本地执行科研完整性检查。
- **Pi 会话与 Subagent**：每个 Teammate 是完整会话；单会话内的 Subagent 采用三档模型路由与可选 `agy-advisor` 外援门控，避免把重型审查无差别地交给最贵模型。

浏览器不是状态的权威来源。会话、队列、消息、黑板与回执由宿主和独立会话维护；因此你可以在网页上观察、介入，也可以用 CLI 与独立宿主运行同一套协议。

参考：[独立宿主与 API](extensions/research-host/API.md) · [HTTPS 同源反向代理](extensions/research-host/deploy/README.md) · [Subagents 详细指南](doc/subagents.md)。

---

## 安装与启动

**环境要求**：优先适用于 **Linux 与 macOS**（原生 Windows 适配有限，建议使用 **WSL2**）；需安装 Git、Python 3、Node.js **22.19+**、npm 与 **pnpm 11.15.1**。

### 1. 安装

```bash
git clone --branch main https://github.com/northkd/lattice.git
cd lattice
bash scripts/install.sh
```

- 安装脚本会准备运行环境并构建 Dashboard，不会覆盖你现有的个人配置、密钥或历史会话。
- 默认 Agent 目录仍然是 `~/.local/share/pi-research-harness/agent`（保留旧名以兼容已有安装）；可用 `export PI_RESEARCH_AGENT_DIR="$HOME/.local/share/my-agent"` 覆盖。
- 只想用命令行、不启动网页界面：`bash scripts/install.sh --host-only`，然后使用 `./bin/pi-research-host` 与 `./bin/pi-research`。

**让 AI 助手直接部署**：把下面这段发给 Claude Code、Codex CLI、Cursor、Pi 或 Antigravity，它会按仓库内的部署规范完成环境预检、向你确认路径与模型并校验安装：

```text
请先完整阅读 https://raw.githubusercontent.com/northkd/lattice/main/doc/install-for-agents.md
（或本仓库内的 doc/install-for-agents.md），严格按照其中的环境预检、用户确认项、安装校验、模型策略检查与启动顺序帮我部署 Lattice。
```

### 2. 配置模型

仓库不包含 API 密钥或登录状态。按你的环境三选一：

1. **交互式登录**：运行 `./bin/pi-research`，进入终端界面后输入 `/login`，再用 `/model` 选择默认模型。
2. **OpenAI 兼容接口**：
   ```bash
   AGENT_DIR="${PI_RESEARCH_AGENT_DIR:-$HOME/.local/share/pi-research-harness/agent}"
   cp "$AGENT_DIR/models.example.json" "$AGENT_DIR/models.json"
   ```
   编辑 `$AGENT_DIR/models.json`，填写 `baseUrl`、`apiKey`（建议用 `${RESEARCH_API_KEY}` 之类的环境变量引用）与真实可用的模型 ID。
3. **本机 CLIProxyAPI**（如果已有 `127.0.0.1:8317`）：
   ```bash
   export PI_RESEARCH_PROXY_API_KEY="your-proxy-key"
   AGENT_DIR="${PI_RESEARCH_AGENT_DIR:-$HOME/.local/share/pi-research-harness/agent}"
   node scripts/sync-cliproxy.mjs "$AGENT_DIR" --set-default
   ```

> **请务必核对模型策略。** [`extensions/research-loop/model-policy.json`](extensions/research-loop/model-policy.json) 默认填写了 `cliproxy/...` 模型名。如果你使用自己的服务商或 `/login`，请把 `worker` / `commander` / `intelligence` 里的模型换成你账号下真实可用的 `provider/model-id`，否则子代理调度会因找不到模型或额度不足而失败。

<details>
<summary><b>推荐：启用 Subagent 首轮直开配置</b>（安装脚本不会覆盖这一项）</summary>

```bash
AGENT_DIR="${PI_RESEARCH_AGENT_DIR:-$HOME/.local/share/pi-research-harness/agent}"
mkdir -p "$AGENT_DIR/extensions/subagent"
cat > "$AGENT_DIR/extensions/subagent/config.json" <<'EOF'
{
  "globalConcurrencyLimit": 3,
  "maxActiveAsyncRunsPerSession": 8,
  "maxSubagentSpawnsPerRun": 24,
  "maxSubagentSpawnsPerSession": 48,
  "maxSubagentDepth": 2,
  "toolActivation": "eager"
}
EOF
```

</details>

### 3. 启动工作台

需要两个终端，并且两者使用同一个账号与同一份 `PI_RESEARCH_AGENT_DIR`：

```bash
# 终端 1：Dashboard 与主服务
./bin/pi-research-dashboard

# 终端 2：等终端 1 就绪后启动同步服务
./bin/pi-research-workbench-sync
```

然后打开 **<http://127.0.0.1:8000/>**。

远程服务器建议使用 SSH 端口转发：`ssh -L 8000:127.0.0.1:8000 your-server`。不要把管理端口直接暴露到公网。若不同步进程没启动，Multi-Agent 与 Subagent 的实时进度不会进入网页。

### 4. 先试一个隔离示例

```bash
node scripts/create-demo-project.mjs /tmp/lattice-demo
```

在 Dashboard 中把 `/tmp/lattice-demo` 添加为项目，即可用合成数据体验阶段、协作与证据视图；不会调用模型，也不会写入真实研究目录。

---

## 版本与兼容性

**当前版本：0.32.0（Lattice）。** 本版把默认安装的 Pi Research Dashboard 升级到 0.12.1，并同步本地定制覆盖层与对应安装校验；协议层保留的旧名是兼容性 API，不是未完成的更名。

| 分支 / 版本 | 内容 |
| --- | --- |
| `main` | Lattice 0.32.0，Dashboard 0.12.1 与同步后的本地定制覆盖层 |
| `0.30` | 旧 `main` 的原样归档，作为 0.30 线回退使用；其中 `package.json` 的版本号仍为 `0.20.0` |
| `0.20` | 更早的历史快照 |

- 旧仓库地址 `northkd/pi-research-harness` 会由 GitHub 重定向到 `northkd/lattice`；历史没有重写，也没有强制推送。
- 兼容名包括：CLI `pi-research*`、环境变量 `PI_RESEARCH_*`、默认配置目录 `~/.local/share/pi-research-harness/agent`、overlay 配置 `dashboard-v020.json`，以及内部运行时/协议中的旧标识。它们继续工作，以便已有脚本、systemd 服务与研究记录平滑升级。
- 新开发与发布以 `main` 为准。归档分支不再接收功能更新；需要回退时使用 `git clone --branch 0.30 https://github.com/northkd/lattice.git`（0.20 同理）。

---

## 文档

- **[给 AI 助手看的部署规范](doc/install-for-agents.md)**
- **[Subagents 与 Multi-Agents 使用手册总览](doc/README.md)**
  - [Subagents 详细教程与配置清单](doc/subagents.md)
  - [Multi-Agents 详细教程与界面操作指南](doc/multi-agents.md)
- [高级安装选项、浏览器 MCP 与多配置目录](docs/INSTALL.md)
- [独立宿主模式与 API 接口](extensions/research-host/API.md) · [HTTPS 同源反向代理](extensions/research-host/deploy/README.md)
- [主线监督设置与边界](docs/SUPERVISION.md) · [实时协作说明](docs/live-collaboration.md)
- [旧版本迁移指南](extensions/research-host/migration/ROLLOUT.md) · [开发与测试指南](docs/DEVELOPMENT.md)
- [变更记录](CHANGELOG.md) · [许可与上游声明](NOTICE)

安装文档中的历史章节、旧截图与旧版本发布说明可能仍使用 Pi Research Harness 名称；它们记录的是当时的版本。当前产品名称、Logo 与对外介绍以本文件为准。

---

## 参与贡献

欢迎提交 Issue 与 PR：新的协作模式、证据检查、Subagent 角色、工作台交互或文档都很有价值。开始前请阅读 [开发与测试指南](docs/DEVELOPMENT.md)，在本地运行相关测试与发布审计；不要提交真实研究数据、密钥或个人 provider 配置。

<p align="center">
  <sub>Lattice · 多 Agent 合作通信的科研 harness · Apache-2.0</sub>
</p>
