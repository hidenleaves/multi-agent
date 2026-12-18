# 模式 A 的 OpenClaw 接口核查

本轮只做源码与协议核查，未连接用户 Gateway，未签发令牌、配对节点或执行远端命令。模式 A 的后续实现应独立于本机 Windows MCP，不能把二者的授权互相替代。

## 核查基准

在工程目录外浅克隆 [官方仓库 16e252129255b8694fb0a3c1f04342b76e75487a](https://github.com/openclaw/openclaw/tree/16e252129255b8694fb0a3c1f04342b76e75487a)，稀疏检出 Gateway、协议包、客户端、Node Host 及文档。根包和参考客户端均标记为 2026.12.14，[许可证为 MIT](https://github.com/openclaw/openclaw/blob/16e252129255b8694fb0a3c1f04342b76e75487a/LICENSE)。源码版本不保证已有同版本 npm 发布。以下相对路径均以该提交为准，未复制实现。

## 连接、身份与权限

- [Gateway 协议](https://docs.openclaw.ai/gateway/protocol)和 [参考客户端](https://github.com/openclaw/openclaw/blob/16e252129255b8694fb0a3c1f04342b76e75487a/packages/gateway-client/README.md)给出的独立进程接入点是 WebSocket 和 `@openclaw/gateway-client`。题设的 [SDK 页面](https://docs.openclaw.ai/concepts/openclaw-sdk)本次返回跳转页，不据此推测 SDK 的导出。优先按实际部署版本锁定 gateway-client、gateway-protocol 并核对握手结果。
- `packages/gateway-protocol/src/version.ts` 指定通用客户端的协议上下限都为 4。节点及诊断客户端有受限的 v3 兼容窗口，协调器不能借用它降级。协调器作为 operator，Node Host 作为 node 上报能力并响应调用。跨机用校验证书的 WSS。收到 `connect.challenge` 后用 nonce 和挑战时间戳构建设备签名，经 `connect` 和 `hello-ok` 确认版本、角色与实际 scope。宿主负责设备密钥、签名回调及令牌安全存储，客户端不会自动继承本机 OpenClaw 身份。详见 [握手](https://docs.openclaw.ai/gateway/protocol/handshake)。
- [设备和能力审批](https://docs.openclaw.ai/gateway/pairing)分开管理。设备配对请求 5 分钟过期，已配对节点新增命令的审批请求可跨重启保留。未审批的新能力不得调用。撤回凭据与移除设备分别核对 `device.token.revoke`、`device.pair.remove`，由有 `operator.pairing` 权限的管理端处理。Worker 撤销后也要停止其本地映射，不意味着 Gateway 身份随之失效。

## 发现、任务关联和拒绝语义

| 用途 | 核查到的接口 | 接入边界 |
|---|---|---|
| 节点目录 | `node.list({})`、`node.describe({nodeId})` | 使用 `operator.read`，按返回的 nodes、配对状态、连接状态及有效命令筛选。数据库中通过用户确认绑定 Gateway 身份、nodeId 与 Worker 设备 ID。禁止仅凭 IP 或主机名合并 |
| 已准许的命令 | `node.invoke` 要求 nodeId、command、idempotencyKey，可带 params、timeoutMs、sessionKey | 权限依命令动态判定，通常需 `operator.write`，部分需 admin。发现端不自动提升。调用方不接收不可信内容指定的任意命令 |
| 节点执行 | Gateway 下发 `node.invoke.request`，节点向 Gateway 发送 `node.invoke.progress` 和 `node.invoke.result` | 进度带 invokeId、nodeId、seq、chunk。最终结果带 id、nodeId、ok 及可选 payload、payloadJSON、error。此为节点侧协议，operator 处理自身 RPC 响应。取消事件 `node.invoke.cancel` 不等于已确认终止 |
| 会话 | `sessions.list`、`agent`、`agent.wait` | 列表需读权限，等待 Agent 运行也需写权限。将 sessionKey、运行 ID 与本地任务及尝试编号关联。断线先核对外部记录，无终态保留 UNKNOWN，不能用进度或连接成功代替完成回执 |

源码证据见 [方法目录](https://github.com/openclaw/openclaw/blob/16e252129255b8694fb0a3c1f04342b76e75487a/src/gateway/methods/core-descriptors.ts)、`src/gateway/method-scopes.ts`、`src/gateway/server-methods/nodes.read.ts`、`nodes.invoke.ts` 与 [节点 schema](https://github.com/openclaw/openclaw/blob/16e252129255b8694fb0a3c1f04342b76e75487a/packages/gateway-protocol/src/schema/nodes.ts)。

## 工具落点

- [Node Host](https://docs.openclaw.ai/nodes/node-host) 可以运行本机 MCP 客户端。配置 `nodeHost.mcp.servers` 后由它连接 stdio 或 Streamable HTTP 服务器、发布工具描述。Gateway 可以通过 `mcp.tools.call.v1` 路由，部分同机调用需策略明确准入。断开时撤销旧目录，重新发现后再准许新任务。此架构不能证明任意节点都对外提供独立 MCP 服务。见 [Node-hosted MCP](https://docs.openclaw.ai/nodes/mcp-and-skills)。
- [命令策略](https://docs.openclaw.ai/nodes/command-policy)同时要求节点声明、配对记录批准和 Gateway 允许，还可能受插件策略、节点本地审批及系统权限约束。[远程执行](https://docs.openclaw.ai/nodes/node-exec)使用官方 exec 工具指定 host=node 和明确目标，保留 systemRunPlan 审批和工作目录复核。禁止通用转发 system.run、system.run.prepare 或修改审批。隔离执行环境与审批是独立控制，不能假设远端进程自动进入沙箱。
- [Computer Use](https://docs.openclaw.ai/nodes/computer-use) 的节点命令为 `computer.act`。Windows/Linux 的可选 cua-computer 插件为实验功能。实际交互桌面、权限和后端都要确认，尤其 MSIX 的隔离桌面可能看不到用户窗口。无明确设备与窗口授权不进行观察或控制。
