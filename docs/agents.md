# P1.1 调研记录 · Agent 在哪里运行

本次核对 [OpenClaw 2026.12.14 源码](https://github.com/openclaw/openclaw/blob/43999e7ac28e7768fc2829b28b3a17497313ed69/package.json)（[MIT](https://github.com/openclaw/openclaw/blob/43999e7ac28e7768fc2829b28b3a17497313ed69/LICENSE)），使用 GitHub API 读取固定提交。以下为接口调研。仅检查本机 CLI 版本及帮助，没有向模型提交任务，也没有验证登录、计费、远程会话或生产审批。

## 运行位置和授权

| 路径 | 会话与工具 | 进入调度前的判断 |
| --- | --- | --- |
| [Codex Harness remote-exec](https://docs.openclaw.ai/plugins/codex-harness/placement) | Gateway 保有 App Server、模型连接、认证和会话记录。配对设备承接原生命令、文件、能力发现和 HTTP 操作 | 只能登记为远程工具位置。若要求独立的 B 机 Agent，应另行验证 B 上的原生 Agent 进程及会话 |
| [OpenClaw ACP](https://docs.openclaw.ai/tools/acp-agents) | OpenClaw 管理 ACP 会话，经 acpx 插件和 Claude ACP 适配器调用 Claude 运行时 | [会话参数](https://docs.openclaw.ai/tools/acp-agents/sessions)中的 cwd 表示工作目录。未找到将任意 ACP 会话派到指定 Node 的通用字段。须由后端证明实际执行位置 |
| Worker 本机 CLI | Worker 所在机启动独立进程，可用该机批准的账号和工作区。模型服务可能在云端 | 分别核验工具授权、账号、工作区、终止方式和预算。不得从设备在线推断 Agent 已登录 |

Codex 两端均需启用插件。节点须启用会话托管并实际宣告 `codex.exec-server` 以及 `codex.exec-server.stdio.v1`。后者是高风险命令，Gateway 白名单和设备配对不能取代启动审批。配对能力变化时重新审核。Gateway 重启后重新请求审批。本项目不自动修改这些配置。节点端使用受管二进制的 `exec-server --listen stdio`，经双向 JSON-RPC 传输，见[节点实现](https://github.com/openclaw/openclaw/blob/43999e7ac28e7768fc2829b28b3a17497313ed69/extensions/codex/src/node-exec-server.runtime.ts)和[同版本放置规则](https://github.com/openclaw/openclaw/blob/43999e7ac28e7768fc2829b28b3a17497313ed69/docs/plugins/codex-harness/placement.md)。普通 Shell 任务不能作为此能力的证据。

ACP 的 `sessions_spawn` 是 OpenClaw 工具，选择 `runtime: "acp"` 时由后端负责恢复、权限请求和取消。它不等于任意 Gateway RPC 方法。[acpx 实现](https://github.com/openclaw/openclaw/blob/43999e7ac28e7768fc2829b28b3a17497313ed69/extensions/acpx/src/runtime.ts)区分原生和其他会话的权限处理。无法证明审批链符合本机策略时拒绝接入。

## 本机适配器候选

- [Codex CLI](https://developers.openai.com/codex/noninteractive/) 本机 0.164.0。帮助确认 `codex exec --json`、标准输入、`--sandbox`、`exec resume`。首测可选只读沙箱和非敏感输入。按 thread 与 turn 区分会话、完成和失败，不能把首条输出当作任务完成。临时会话不承诺恢复。
- [Claude Code](https://code.claude.com/docs/en/headless) 本机 2.1.310。帮助确认 `-p`、`--output-format stream-json`、`--verbose`、`--include-partial-messages`、`--resume` 和 `--tools`。优先在可信目录禁用工具测试纯文本问答，避免默认加载未经审核的项目配置。非交互模式不保证现场审批。
- [腾讯 WorkBuddy Code CLI](https://www.codebuddy.cn/docs/cli/reference) 文档列出 `codebuddy -p`、`--output-format stream-json`、`--resume`。本机 PATH 未发现 workbuddy、codebuddy 或 cbc。当前为 **BLOCKED**。文档提示非交互模式下需授权的工具会被阻止。本项目不使用跳过权限参数。CLI 问答也不能证明已启动桌面 WorkBuddy 会话。文件桥须等明确回执，禁止将写文件当作启动成功。

以上路径均未实测取消、会话恢复和远程工作区。适配器应在探测成功且策略准入之后才发布相应能力。

## 外部状态对账约束

建议记录本项目 job、尝试号、经授权的设备映射、外部 provider、sessionKey、sessionId、runId、工作区和证据来源。Gateway 的[会话](https://docs.openclaw.ai/concepts/session)可能重置，跨轮次不能只按会话标识判定完成。对已获得运行标识的任务，可在权限和协议允许时使用 [agent.wait 处理器](https://github.com/openclaw/openclaw/blob/43999e7ac28e7768fc2829b28b3a17497313ed69/src/gateway/server-methods/agent.ts)核对具体运行，再验证结果和产物。等待超时或失联只表明暂时缺少证据。此时应标为 UNKNOWN，冻结有副作用的重试。取消未确认时保留待确认状态。下一阶段需用真实运行探测以上规则，在此之前不将外部 Agent 纳入现有自动重试队列。
