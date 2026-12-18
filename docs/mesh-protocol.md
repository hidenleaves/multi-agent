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

策略调整目前没有在线入口，需要由本机管理员显式处理 mesh_identities 行或改用新的 agent id。被移除的 agent 在下次启动时停止其任务（运行为 stop_pending，排队为 cancelled）并清除在线记录，事件保留用于审计。身份被拒绝时事务回滚，数据库不变。

mesh_keys 的 actor 是证书指纹，mesh_jobs 的 ownerPin 和 targetPin 也是指纹，因此新身份无法重放旧幂等键、无法读取旧任务状态，也无法领取旧任务。

## 并行执行和验证范围

同一 root 图的多个任务会按负载分给不同 Agent。单个身份同时只能持有一个 running 任务，claim 在有运行任务时直接拒绝。已完成验证：

- node --test src/mesh/parallel.test.js：本机回环 TLS、真实 SQLite，覆盖两身份并行领取与完成、忙碌身份重复领取被拒、重启后身份绑定、移除身份后的任务停止与收件箱隔离。
- node --test scripts/mesh-parallel-live.js：两个独立 mesh-mcp 子进程经 mTLS 并行完成同一 root 图，实测两任务同时处于 running，重叠约 315 毫秒。

未验证：物理双机、断网重连下的并行、真实模型并行。Codex 账户在 2026-12-18 触发用量上限（提示 17:36 后重试），scripts/mesh-codex-live.js --direct 的真实模型并行验收当前为 BLOCKED。
