<h1 align="center">
  <img src="doc/images/lattice-logo.svg" alt="Lattice" width="38" height="38" align="absmiddle">&nbsp; Lattice
</h1>

<p align="center">
  <strong>多 Agent 科研工作台</strong> · Agent 分头执行实验、交叉复核，你可以随时查看结论背后的证据。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-C46545?style=flat-square" alt="License: Apache 2.0"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.19-453F3A?style=flat-square" alt="Node.js >= 22.19"></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/Platform-Linux%20%7C%20macOS-453F3A?style=flat-square" alt="Platform: Linux | macOS"></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.50.1-C46545?style=flat-square" alt="Version 0.50.1"></a>
  <a href="docs/DEVELOPMENT.md"><img src="https://img.shields.io/badge/PRs-welcome-577568?style=flat-square" alt="PRs welcome"></a>
  <a href="https://github.com/northkd/lattice/stargazers"><img src="https://img.shields.io/github/stars/northkd/lattice?style=flat-square&amp;color=C46545" alt="GitHub stars"></a>
</p>

**[快速开始](#快速开始)** · **[界面演示](#界面演示)** · **[核心能力](#核心能力)** · **[科研完整性](#科研完整性)** · **[架构](#架构)** · **[版本与文档](#版本与文档)**

`main` 为 **Lattice 0.50.1**，改版前的工作台（0.32.0）已归档至 [`0.40` 分支](https://github.com/northkd/lattice/tree/0.40)。

<p align="center">
  <a href="https://raw.githubusercontent.com/northkd/lattice/main/doc/images/lattice-demo.mp4"><img src="doc/images/lattice-demo.gif" width="100%" alt="Lattice 0.50 演示 sparse-attention-scaling 项目中的 FlashSparse-MLA 128K 消融实验，从对话切到任务拓扑，查看队友通信、分组子任务和黑板证据，再打开文件分屏并切换主题"></a>
</p>

▶ **[观看 20 秒高清演示视频（1440×900 · 30fps MP4）](https://raw.githubusercontent.com/northkd/lattice/main/doc/images/lattice-demo.mp4)**

7 个场景带你看完 **FlashSparse-MLA 128K 消融实验**的协作流程。从 Editorial Chat 切到任务拓扑，跟着飞鸽打开节点通信浮卡，查看按组排列的 48 个子任务、黑板证据和左轨通信流。接着将 Triton 文件与对话 50:50 分屏，依次切换暖炭夜纸、晨雾浅纸和纯黑 OLED 三套主题。

<p align="center"><strong>🤖 <a href="#让-ai-一键部署">复制提示词，让 AI 助手一键部署 Lattice →</a></strong></p>

## 界面演示

<table>
  <tr>
    <th width="50%">暖炭夜纸 · Warm Charcoal Dark</th>
    <th width="50%">晨雾纸感 · Morning Mist Light</th>
  </tr>
  <tr>
    <td width="50%"><a href="doc/images/lattice-050-dark.png"><img src="doc/images/lattice-050-dark.png" width="100%" alt="暖炭夜纸主题下的 FlashSparse-MLA 128K 消融实验工作台"></a></td>
    <td width="50%"><a href="doc/images/lattice-050-light.png"><img src="doc/images/lattice-050-light.png" width="100%" alt="晨雾纸感主题下的 FlashSparse-MLA 128K 消融实验工作台"></a></td>
  </tr>
</table>

- **Editorial Chat** 采用全宽杂志流。「最终答复」与过程分开显示，执行步骤收进紧凑托盘，回复底部可复制或创建分支（Fork）。
- **任务拓扑**上的飞鸽标出消息去向。点击节点旁的 `⇄` 打开通信浮卡，查看双方对话。
- **子任务**按组显示在右侧栏。工作台自动提取以动词开头的短标题，方便找回任务。
- **工作台**提供 Style C 黑板和 Style A 通信视图，打开文件即可与对话 50:50 分屏。可切换暖炭夜纸、晨雾纸感和纯黑 OLED 三套主题。

## 核心能力

你确认计划后，宿主按依赖关系派发任务，队友在独立会话中运行实验。<br>
队友通过邮箱核对参数，在共享黑板上记录证据、质疑结论并保留修订历史。

<p align="center">
  <a href="doc/images/lattice-pillars.png"><img src="doc/images/lattice-pillars.png" width="100%" alt="协作机制示意图，展示六大协作支柱，包括任务规划、独立会话、队友通信、共享黑板、证据回执和人工决策"></a>
</p>

<details>
<summary><b>展开查看任务分派、队友通信与 128K 消融实验示例</b></summary>

### 先 Plan 后 Work

主 Agent（Lead）通过 `research_dispatch` 提交 **1–64 项任务**，用 `dependsOn` 标明依赖。宿主校验有向无环图（DAG），拒绝循环依赖和越界分配。

同一会话、同一冻结目标下，你只需确认一次初始 Plan。宿主记录确认结果，后续任务在授权范围内继续拆分。默认并发为 **Multi-Agent 4、Subagent 3**，可在工作台调整。依赖满足后，任务按可用配额启动，达到上限就排队。宿主持久保存依赖、队列、完成度和恢复信息，服务重启后仍可查询。

### 每个 Teammate 都是独立会话

Teammate 有自己的上下文、会话历史、角色、模型档位和用量账本。宿主记录父子关系、阶段与分配，正式 `report` 只交给直属父会话。父会话可以重新打开已结束、阻塞或失败的子会话，获准运行后沿用原有上下文。

单次会话里的代码检索、日志排查、diff 复核或文献对照，可以并行交给 **Subagent**。两类协作者共用模型策略和证据记录。工作台保留 L0–L4 层级，从主 Agent、Plan、Multi-Agent、Subagent 一直展开到执行记录。

### 持久 Peer Mailbox 的三种投递状态

队友通过 `research_communication` 收发消息。宿主验证工作流、会话谱系和任务归属，把消息与投递状态保存在项目外的私有目录中。同一已验证工作流内，设置 `crossPlan: true` 可以跨 Plan 直接联系队友。

| 收件人状态 | 投递规则 |
| --- | --- |
| `in_progress` 进行中 | 按 `sessionId` 或无歧义的 `taskId` 发送请求、回复、进展和决定。需要处理的请求会唤醒对方。 |
| `queued` 排队中 | 仅按 `taskId` 留下 `progress` 或 `decision` 备忘，随任务正常启动送达。宿主拒绝请求与回复，排队顺序不变。 |
| `ended` 已结束 | 停止接收队友消息。遗留问题交给父会话，必要时由直属父会话恢复原会话。 |

- `send` 发送消息，`pending` 列出待处理消息与未答请求，`status` 查看状态。`ack` 只确认收到，解决请求需用 `reply` 指向原请求的 `messageId`。重试同一操作时沿用 `requestId`。
- 广播进展或决定时，`to: "peers"` 面向当前 Plan，`to: "all-peers"` 面向整个已验证工作流中符合条件的队友。每位收件人单独确认。
- 任一方的任务或会话结束后，未答请求标为 `peerSettled`，保留记录并停止等待。仍需处理的问题或触发通信循环限制的争议交给父会话裁决。
- 队友回复不能扩大任务范围，也不能解除只读、禁委派、外发或发表限制。

### 共享研究黑板如何修订结论

用 `publish_finding` 发布结论、观察、失败路径、产物或未解问题，附上 `evidence[]` 文件路径。用 `blackboard` 读取摘要，`sinceVersion` 检查增量，`limit` 控制返回条数。引用关键结论前，先打开原始证据。

假设复核者发现两组实验的序列长度可能不同，可以分两步处理。

1. **提出质疑**　在新条目中用 `disputes` 指向原结论。原条目标为 `disputed`，后续读者能看到 `[DISPUTED]` 提醒。
2. **核实后修订**　核对两组配置和日志，再用 `supersedes` 指向需要替换的条目。旧条目标为 `superseded`，仍可追溯，但退出后续任务与子会话的启动摘要。

### 一次 128K 消融实验的协作示例

```mermaid
sequenceDiagram
    autonumber
    actor H as 研究者
    participant L as Lead
    participant A as 基线实验
    participant B as 稀疏注意力实验
    participant BB as 共享黑板
    L->>H: 提交包含两组实验和复核任务的 Plan
    H->>L: 确认目标与分工
    par 基线组
        L->>A: 运行基线
    and 消融组
        L->>B: 运行 FlashSparse-MLA 消融
    end
    A->>BB: publish_finding 记录基线与日志路径
    B->>A: request 确认实际序列长度
    A-->>B: reply 返回配置和日志位置
    opt 发现两组设置不一致
        B->>BB: disputes 标记待核实的结论
        A->>BB: 核验并修正后用 supersedes 更新
    end
    A-->>L: report 提交基线证据
    B-->>L: report 提交消融证据
    L-->>H: 汇总复核结果与待解决问题
```

</details>

## 科研完整性

主张账本把每项结论与预注册设计、原始证据和独立评审回执关联起来。<br>
修改关键主张后，旧验收自动失效。对外发表需要你单独确认。

<p align="center">
  <a href="doc/images/lattice-claim-journey.png"><img src="doc/images/lattice-claim-journey.png" width="100%" alt="科研完整性链路示意图，从主张登记、设计冻结、证据校验和独立评审到人工发表确认"></a>
</p>

<details>
<summary><b>展开查看证据核验、评审与主线监督规则</b></summary>

### 证据链与发表授权

研究约定（charter）绑定研究目标。主张账本记录结论状态、证据和待办事项。关键主张修改后，宿主追加不可删除的验收失效记录。

内部验收通过后，宿主还需记录你明确授予的发表权限并签发回执。后续变更与撤回同样留痕。

### 确认性设计预注册

比较性与机制性研究要在访问正式测试结果前冻结协议。预注册不完整或与研究类型不符时，结果按探索性研究处理。用于模型选择的数据不能再充当独立确认证据。

看过正式结果后再改规则，系统会建立标有 `postHoc: true` 的新版本，保留探索性结果和修订来源，并拒绝追溯冻结。设计检查本身不会启动实验或调用模型。

### 证据清单、签名回执与评审证明

| 核验对象 | 宿主如何检查 |
| --- | --- |
| 证据文件 | 对授权项目根目录内的常规文件流式计算 SHA-256，拒绝跟随符号链接。证据清单区分 `verified`、`changed`、`missing` 和 `unchecked`。 |
| 评审输入 | 启动前对磁盘快照重新计算哈希，并核对冻结材料是否进入实际送达评审者的提示词。 |
| 模型身份 | 使用运行时观测到的模型身份。作者或评审者的模型家族未知，或双方属于同一家族时，独立评审无法通过。 |
| 评审过程 | 可信接收服务用 Ed25519 签发回执并原子写入，记录第三阶段评审的输入送达、逐轮执行和终止。宿主根据轮次回执与原始子会话产物判定是否结束。 |
| 主张与授权 | 签名回执覆盖主张的作者、评审、反例与异议处理，以及用户发表确认和撤回。 |

### 交付前的独立冷读

高风险完整稿件交付时，`evidence-auditor` **必须独立审计原始证据**。可另请 `research-critic` 冷读稿件，检查读者仅凭正文能得出哪些结论。两项检查不能互相替代。

冷读只接受项目内的稿件文件，排除作者记忆和摘要。只有宿主签名回执能证明严格隔离时，才记为严格冷读，否则记为普通阅读。复用已验证的评审要求材料与问题指纹均一致。

### 收窄会话权限

只读、禁委派和限制外发等规则绑定到 `(cwd, charterHash, sessionId, taskScope)`，保存在宿主私有目录。你可以设定到期时间、手动撤销限制或授予一次性权限。一次授权不会自动延续，子会话也不能超出父级授权范围。

相关实现见 [确认性设计](extensions/research-loop/src/confirmatory-design.mjs)、[证据清单](extensions/research-loop/src/evidence-manifest.mjs)、[评审证明](extensions/research-loop/src/review-attestation-bridge.mjs)、[交付评审](extensions/research-loop/src/delivery-review.mjs)和[会话限制](extensions/research-loop/src/session-restrictions.mjs)。

### 主线监督与人工纠偏

你决定初始 Plan、证据范围和发表授权。执行中可查看任意节点的日志、补充指令、暂停或恢复队友，也可以授权 `research-mainline-supervisor` 持续检查项目方向。

- **启用范围**　部署者指定监督模型，项目内明确授权后台审查和可读证据路径。缺少模型配置时，监督不会启动。跨 Plan 核对早期验收标准时可以直接询问监督者。
- **审查时机**　监督者按项目积累授权证据。当研究路线、范围或阶段判断有实质变化且出现新材料时，才启动新的只读后台审查。常规测试和清理只记录进展。
- **处理偏离**　`ON_TRACK` 表示方向一致，科学结论仍需前台验收。只有具体证据支持的 `OFF_TRACK` 才会暂停指定文件分支。服务故障或历史缺口会留下记录，其他工作可继续。你可以解除具体限制，历史判断仍保留。

监督者负责方向审查，任务执行仍由前台团队负责。工具权限的约束范围不等同于操作系统沙箱。

</details>

## 架构

![Lattice 总体架构与 Web、CLI 双模式协作](doc/images/architecture-overview.png)

| 组件 | 职责 |
| --- | --- |
| Dashboard | 展示对话、实时拓扑、文件、研究总览和用量，提供主会话选择、资料接入与项目设置。可作为 PWA 安装到桌面或手机，窄屏支持嵌套协作和内联执行卡片。 |
| Workbench Sync | 独立同步进程，把会话、Plan、队列与证据同步到工作台。网页上的实时进度和拓扑依赖这一进程。 |
| `research-host` | 独立会话宿主与本地 API，默认只监听回环地址。负责派发、Peer Mailbox、共享黑板、签名回执与主线监督状态。 |
| `research-loop` | Pi 扩展，向 Agent 提供协作、研究账本、评审与证据工具，在本地执行科研完整性检查。 |
| Pi 会话与 Subagent | 每个 Teammate 运行独立会话。会话内的 Subagent 使用三档模型路由，可按策略启用 `agy-advisor` 外部协助。 |

网页和 CLI 使用同一套协作协议。宿主与独立会话保存团队状态，关闭浏览器后仍可通过 CLI 继续工作。

## 快速开始

<a name="让-ai-一键部署"></a>

### 🤖 让 AI 助手一键部署（推荐）

**复制下面这段话，粘贴到 Claude Code、Codex、Cursor 或 Antigravity。**

```text
请阅读并严格按 https://github.com/northkd/lattice/blob/main/doc/install-for-agents.md 为我部署 Lattice：先做环境体检，再一次性向我确认安装路径、API Key 环境变量、主控/旁观路由/子任务/主线监督各层模型映射后执行安装与校验。
```

[AI 部署与模型配置规范](doc/install-for-agents.md)涵盖默认会话模型、子任务三档模型（`intelligence` / `commander` / `worker`）与角色映射、旁观路由模型和主线监督模型（`PI_RESEARCH_SUPERVISOR_MODEL`）。密钥通过环境变量引用，不硬编码。

<details>
<summary>备用提示词（可让 Pi 等助手直接读取本地部署规范）</summary>

```text
请先完整阅读 https://raw.githubusercontent.com/northkd/lattice/main/doc/install-for-agents.md
（或本仓库内的 doc/install-for-agents.md），严格按照其中的环境预检、用户确认项、安装校验、模型策略检查与启动顺序帮我部署 Lattice。
```

</details>

### 手动安装

在 **Linux 或 macOS** 上准备 Git、Python 3、Node.js **22.19+** 和 npm。构建 Dashboard 还需 **pnpm 11.15.1**。原生 Windows 支持有限，建议使用 **WSL2**。

### 1. 安装

```bash
git clone --branch main https://github.com/northkd/lattice.git
cd lattice
bash scripts/install.sh
```

- 安装脚本准备运行环境、构建 Dashboard，并自动调用 `scripts/configure.mjs` 创建配置。仅生成新配置时可单独运行 `node scripts/configure.mjs`。
- 默认 Agent 目录为 `~/.local/share/pi-research-harness/agent`。安装器遇到已有的 `settings.json` 会停止，以保留个人配置、密钥和历史会话。要另建环境，请在安装和启动前设置 `export PI_RESEARCH_AGENT_DIR="$HOME/.local/share/my-agent"`。
- 只使用命令行时，在新克隆中运行 `bash scripts/install.sh --host-only`，然后使用 `./bin/pi-research-host` 与 `./bin/pi-research`。

### 2. 配置模型

仓库不包含 API 密钥或登录状态。按环境选择一种方式。

1. **交互式登录**　运行 `./bin/pi-research`，进入终端界面后输入 `/login`，再用 `/model` 选择默认模型。
2. **OpenAI 兼容接口**　首次配置时复制模板。已有 `models.json` 时跳过复制，直接编辑现有文件。
   ```bash
   AGENT_DIR="${PI_RESEARCH_AGENT_DIR:-$HOME/.local/share/pi-research-harness/agent}"
   cp "$AGENT_DIR/models.example.json" "$AGENT_DIR/models.json"
   ```
   编辑 `$AGENT_DIR/models.json`，填写 `baseUrl`、`apiKey`（建议用 `${RESEARCH_API_KEY}` 之类的环境变量引用）与真实可用的模型 ID。
3. **本机 CLIProxyAPI**　已有服务监听 `127.0.0.1:8317` 时，使用以下命令同步模型。
   ```bash
   export PI_RESEARCH_PROXY_API_KEY="your-proxy-key"
   AGENT_DIR="${PI_RESEARCH_AGENT_DIR:-$HOME/.local/share/pi-research-harness/agent}"
   node scripts/sync-cliproxy.mjs "$AGENT_DIR" --set-default
   ```

> **启动前核对模型策略。** [`extensions/research-loop/model-policy.json`](extensions/research-loop/model-policy.json) 默认使用 `cliproxy/...` 模型名。若使用其他服务商或 `/login`，请把 `worker` / `commander` / `intelligence` 三档模型换成账号可用的 `provider/model-id`，并确认额度足够，否则子代理调度可能失败。

<details>
<summary><b>可选配置 · 在首轮对话启用 Subagent</b></summary>

以下命令会写入 Subagent 配置。若已有 `extensions/subagent/config.json`，请保留原文件，按需合并这些字段。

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

打开两个终端，使用同一账号，并保持 `HOME`、`PI_RESEARCH_AGENT_DIR` 和 `PI_DASHBOARD_PORT` 一致。

```bash
# 终端 1：Dashboard 与主服务
./bin/pi-research-dashboard

# 终端 2：等终端 1 就绪后启动同步服务
./bin/pi-research-workbench-sync
```

然后打开 **<http://127.0.0.1:8000/>**。

服务器内存紧张时，可在上述两个服务的运行环境中为 `NODE_OPTIONS` 添加 `--max-semi-space-size=4`。这会缩小 Node.js 的新生代空间，可能增加垃圾回收频率。保留已有的堆上限设置，避免重复指定同一参数。

远程部署建议通过 `ssh -L 8000:127.0.0.1:8000 your-server` 转发端口，避免将管理端口直接暴露到公网。如果网页看不到 Multi-Agent 或 Subagent 的实时进度，先检查终端 2 的同步进程和两个终端的环境变量。

### 4. 先试一个隔离示例

```bash
node scripts/create-demo-project.mjs /tmp/lattice-demo
```

在 Dashboard 中把 `/tmp/lattice-demo` 添加为项目，即可用合成数据体验阶段、协作与证据视图。创建示例不会调用模型，也不会写入真实研究目录。

## 版本与文档

| 分支 | 版本 | 用途 |
| --- | --- | --- |
| [`main`](https://github.com/northkd/lattice/tree/main) | **Lattice 0.50.1** | 当前开发和发布分支，包含工作台同步修复及 Dashboard 0.12.1 内存优化。 |
| [`0.40`](https://github.com/northkd/lattice/tree/0.40) | Lattice 0.32.0 | 本次改版前的 `main` 原样归档。 |
| [`0.30`](https://github.com/northkd/lattice/tree/0.30) | Pi Research Harness | 0.31 更名前的 `main` 快照，`package.json` 仍标为 `0.20.0`。 |
| [`0.20`](https://github.com/northkd/lattice/tree/0.20) | Pi Research Harness | 更早的历史快照。 |

从 0.31 起，Pi Research Harness 更名为 Lattice。GitHub 将旧仓库 `northkd/pi-research-harness` 重定向到 `northkd/lattice`。已有脚本、systemd 服务和研究记录继续使用 `pi-research*` CLI、`PI_RESEARCH_*` 环境变量、默认目录 `~/.local/share/pi-research-harness/agent`、覆盖层配置 `dashboard-v020.json` 及原有运行时和协议标识。

归档分支保留对应版本，不再接收功能更新。要使用改版前的工作台，运行 `git clone --branch 0.40 https://github.com/northkd/lattice.git`。如需更早的版本，可用 `git clone --branch 0.30 https://github.com/northkd/lattice.git`，或将分支名换成 `0.20`。

### 使用指南

- [给 AI 助手的部署规范](doc/install-for-agents.md) · [高级安装选项、浏览器 MCP 与多配置目录](docs/INSTALL.md)
- [协作手册](doc/README.md) · [Subagents 配置](doc/subagents.md) · [Multi-Agents 操作指南](doc/multi-agents.md)
- [独立宿主与 API](extensions/research-host/API.md) · [HTTPS 同源反向代理](extensions/research-host/deploy/README.md)
- [主线监督设置与边界](docs/SUPERVISION.md) · [实时协作说明](docs/live-collaboration.md)
- [旧版本迁移指南](extensions/research-host/migration/ROLLOUT.md) · [开发与测试指南](docs/DEVELOPMENT.md)
- [变更记录](CHANGELOG.md) · [许可与上游声明](NOTICE) · [Lattice 品牌图](doc/images/lattice-hero.png)

### 参与贡献

欢迎通过 [Issue](https://github.com/northkd/lattice/issues) 反馈协作、证据检查或工作台交互问题。请附上能复现问题的最小示例，使用合成数据，移除密钥和个人服务商配置。

提交 PR 前请阅读[开发与测试指南](docs/DEVELOPMENT.md)，在本地运行相关测试与发布审计，并说明如何验证改动。

<p align="center">
  <sub>Lattice · 多 Agent 合作通信的科研 harness · Apache-2.0</sub>
</p>
