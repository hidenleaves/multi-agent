# Agent 间消息和协议边界

## 使用哪个协议

| 协议 | 适用范围 | 本轮边界 |
| --- | --- | --- |
| [A2A 规范](https://a2a-protocol.org/latest/specification/) | Agent Card 描述技能，Message 表达意图，Task、状态通知及 Artifact 描述委托进展和产物 | 内部 job、事件和结果可在未来映射这些对象。能力声明须经本地策略验证。当前没有对外发布 A2A 服务 |
| [MCP 规范](https://modelcontextprotocol.io/specification/latest) | 为客户端提供工具、资源和提示模板 | 由工具入口调用受限业务操作。工具调用返回不代表委托的异步任务已经完成。各端独立协商版本，Windows 端按 [ADR 001](ADR-001-openclaw.md) 验证 |
| [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/overview) | 客户端通过 session/new、session/prompt、session/update 等方法驱动外部 Agent | 能否恢复和取消取决于会话后端。设备选择和租约仍由本项目负责。参见 [OpenClaw ACP 运行位置](agents.md) |
| [OpenClaw Gateway](https://docs.openclaw.ai/gateway/protocol) | 提供设备、执行环境和依权限路由的工具 | 按 [Gateway 核查](gateway.md) 保留设备配对与审批，独立检查本地授权 |

## 本地事件表

src/mesh/events.js 使用协调器的 SQLite 连接。创建事件时调用方从已认证身份和受信任的任务记录提取 sender、recipient、job、parent 和 scope。接收与确认也必须由调用方绑定当前身份。事件的文字、scope 记录和类型都不能独立授权、改变预算或提交任务终态。

- initEvents 初始化表。emit 可加入现有任务事务，保存 UUID、类型、两端身份、任务及父任务、权限快照、正文、幂等键和毫秒时间戳。正文最多 512 个 UTF-16 代码单元，权限 JSON 最多 512 字节。正文禁止 NUL。
- 相同 sender 与 key 的相同请求返回原记录，不延长有效期。复用键而修改请求会触发冲突。默认有效期 5 分钟，可配置 1 毫秒至 7 天。
- inbox 按协调器时间和入库顺序返回未确认、未过期的记录，每次最多 3 条，直接序列化数组上限 7500 字节。若再包入转义字符串，传输层应独立限制编码后大小。
- ack 接受接收方自己的有效消息并记录首次确认时间。同一接收方可重复确认。未确认消息到期后停止投递。已确认与过期记录保留用于去重和审计，当前无自动清理。
- 交付为有效期内按需重复拉取。消费端须以事件 ID 去重，确保处理完成后再确认。确认只代表收到事件，审批结果和任务成功仍须另外验证。应避免正文包含凭据、完整日志或隐私数据，表本身未加密。

测试命令为 node --test src/mesh/events.test.js。测试范围为本地 SQLite，含磁盘重开、事务回滚、重复消息、错误接收者、确认和过期边界。未验证跨物理设备消息投递。

## 身份绑定和重启隔离

协调器启动时把每个 Agent 策略写入 mesh_identities（agent、证书指纹、策略摘要、设备）。摘要是策略对象的 SHA-256，包含证书路径和指纹。重启时任何一项变化都会被拒绝，协调器不会启动：

- 同一 agent id 换证书：拒绝。旧收件箱、幂等键和排队任务仍属于旧指纹。
- 同一证书换 agent id：拒绝。
- 技能、peers、devices、tools、budget 或工作区任一变化：拒绝。
- 新增 agent id 与新证书：允许，写入审计 mesh-policy。

策略调整目前没有在线入口，请使用新 ID 和新证书，保留旧身份记录以隔离历史数据。被移除的 agent 在下次启动时停止其任务（运行为 stop_pending，排队为 cancelled）并清除在线记录，事件保留用于审计。身份被拒绝时事务回滚，数据库不变。

mesh_keys 的 actor 是证书指纹，mesh_jobs 的 ownerPin 和 targetPin 也是指纹，因此新身份无法重放旧幂等键、无法读取旧任务状态，也无法领取旧任务。

## 并行执行和验证范围

同一 root 图的多个任务会按负载分给不同 Agent。单个身份同时只能持有一个 running 任务，claim 在有运行任务时直接拒绝。已完成验证：

- node --test src/mesh/parallel.test.js：本机回环 TLS、真实 SQLite，覆盖两身份并行领取与完成、忙碌身份重复领取被拒、重启后身份绑定、移除身份后的任务停止与收件箱隔离。
- node --test scripts/mesh-parallel-live.js：两个独立 mesh-mcp 子进程经 mTLS 并行完成同一 root 图，实测两任务同时处于 running，重叠约 315 毫秒。

## 2026-12-21 本机复验

从 210b1fb 开始。Windows、Node 24。提交 2241b26 修复 Claude 成功判定，e896a33 修复探测与预算筛选，02d6ea9 接入隔离工作区、冷却和审查关联。全量 npm test 共 190 项，189 通过，1 项原有测试跳过。打包后从解压目录直接导入 runner 和 service 成功。

| 验证 | 本轮结果 |
| --- | --- |
| 两个独立 MCP 进程 | 回环 mTLS，两个任务窗口重叠 321 毫秒，未调用模型 |
| 两个真实 Codex CLI 进程 | 固定算术题均答对，进度到结果窗口重叠 16938 毫秒。该时长不代表模型服务端计算耗时 |
| OpenClaw 官方 Windows 组件 | 2026.12.8，Native → device.info → Native 三步各执行一次。未启动完整托盘 |
| Claude Code 编辑与独立测试 | 模板生成一个购物车项目。原始测试失败，副本修复后空列表、零数量、单商品、多商品四项通过。原目录保持干净，测试文件按统一换行比较一致 |
| Codex 跨模型审查 | 审查任务 c8f78454-5938-4ffc-94eb-0b3709e3e4f2。检查 reviewOf 与原结果哈希。独立评价 PASS，两个边界值均为 0，给出了求和理由 |
| 单独的 Claude build 模式 | BLOCKED。副本修复可独立通过测试，但模型工具审批受阻。未放宽权限 |
| 物理双机 T01–T18、WorkBuddy 与游戏项目 | 全部 BLOCKED。缺少第二台已授权设备、可验证任务入口和已授权的游戏工程。本机结果不计入双机验收 |

最后一次示例的原始提交为 0195a3b50933edc7bb52ad1501b83d66d555ef09，已跟踪文件差异摘要为 cd794b4daebdee227aa25e301b2227a8cc8783298edaf65cf87cdb09a83e8104。临时测试工程会在运行结束时清理。第一次审查连接超时，记录 UNKNOWN。第二次给出 FAIL 0 0，判定分歧。新增零数量独立断言、明确商品非负整数约束并要求解释后，新的测试运行通过。不同轮次是独立测试，未自动重放旧任务。

## 运行及安全边界

- node bin/cluster.js detect-agents 仅对可信 PATH 下的 CLI 做版本和帮助探测。安装、登录和剩余额度分别验证。识别出 Claude、Codex 和 Gemini，不代表三者都接入执行。
- mesh-once 的 Claude 配置须设置与协调器相同的 workspaceId。edit 和 build 还要配置已存在、仅本机用户可写、位于项目外的绝对路径 worktreeRoot。模板 workspace 必须是已授权、干净、已提交的 Git 根目录。每次在 worktreeRoot 下以任务 UUID 创建独立浅检出和 mesh/UUID 分支。拒绝符号链接及子模块。不自动合并、删除或上传副本。源项目和 Git 配置须可信，独立目录不能替代操作系统沙箱。
- 分配前排除有认证、限流、额度和离线等负面证据的身份。过冷却期回到 UNKNOWN，可接收新委托，不能推断已登录。处理完认证故障后，管理员可用 node bin/cluster.js reset-agent a.json AGENT_ID 清除该身份的冷却记录。此操作不恢复旧任务。预算筛选函数对未知费用拒绝分配，Mesh 目前按任务数和模板预算限制，未实现跨模型总费用结算。
- agent.delegate 的 REVIEW_REQUEST 可携带 reviewOf。仅原委托方可关联自己已完成的同级任务，自动排除原执行身份。审查人不同不代表物理设备或模型一定不同。任务完成仅表明收到回执。最终验收还需独立测试和判断。无自动合并。
- Claude 远程回执只返回计数、基准提交和已跟踪文件差异的摘要。未跟踪文件不在摘要中，超过采集上限或没有差异时摘要为空。完整结果与工作区路径只留在执行端。示例通过本机测试进程核验副本，再将限定的示例代码送给审查方。通用跨设备产物传输和自动迭代尚未完成。

复验以下命令会使用已登录的模型账户并消耗额度。MESH_CODEX_BIN 和 CLAUDE_BIN 需指向可信的绝对可执行路径。若本机网络需要代理，可设置 MESH_REVIEW_PROXY，仅供审查子进程使用。任务文本仅来自脚本创建的示例。

```powershell
$env:MESH_EDIT_ONLY='1'
$env:CLAUDE_BIN='C:/path/to/claude.exe'
$env:MESH_CODEX_BIN='C:/path/to/codex.exe'
node --test scripts/claude-mesh-live.js
```
