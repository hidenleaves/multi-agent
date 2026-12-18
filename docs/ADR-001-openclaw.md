# ADR 001 · 由已配对 Worker 接入本机 Windows MCP

状态为 P1.1 已采纳、P1.2 发布组件验证通过。调度、租约、依赖、审计和结果以 Multi-Agent SQLite 为准。OpenClaw 可选，未增加 npm 运行依赖。

## 选择和证据

| 维度 | A · Gateway | B · 本机 MCP，本轮采用 |
| --- | --- | --- |
| 部署 | Gateway、operator 身份、配对 Node、连接策略 | 已有 mTLS Worker 加同机 Windows MCP，无需 Gateway |
| 故障 | 长连接需处理鉴权、重连、事件缺口和执行对账 | 本机 HTTP 请求独立，发现缓存 5 秒，出错只撤下该 Provider。尚无长期稳定性数据 |
| 权限 | operator scope、配对、节点声明、命令策略、本机审批 | Worker 授权与本机 bearer 分开。bearer 可能比本项目授权范围大，必须保护 |
| 维护与用途 | 多节点目录、会话和跨设备工具。预留独立 Provider，未实装 | 协议面较小，每台 Windows 设备需单独配置。首个目标为只读系统类型 |

参考仓库使用独立浅克隆，位于本机 %LOCALAPPDATA%/ma-research 下。OpenClaw 使用 openclaw 子目录，稀疏检出 16e252129255b8694fb0a3c1f04342b76e75487a，2026.12.14，MIT。详见 [Gateway、SDK、审批和 Node Host 核查](gateway.md) 与 [Codex、ACP、Claude Code 和 WorkBuddy 调研](agents.md)。

windows-main 为 [Windows Node 326d782](https://github.com/openclaw/openclaw-windows-node/tree/326d782ea5c511ad7fa77cb0a03b25bd460b2d5e)，标签 v2026.12.14-alpha.1，[MIT](https://github.com/openclaw/openclaw-windows-node/blob/326d782ea5c511ad7fa77cb0a03b25bd460b2d5e/LICENSE)。实测使用[稳定版 v2026.12.8](https://github.com/openclaw/openclaw-windows-node/releases/tag/v2026.12.8)，提交 31a81ad0e1173a2f18687161227a5313ace426b3。两个版本核对了协议版本、服务名与工具名。仅稳定版经过运行验证。

[官方 MCP 模式](https://github.com/openclaw/openclaw-windows-node/blob/v2026.12.8/docs/MCP_MODE.md)支持托盘应用只运行本地 MCP。winnode 是客户端。对照 [McpToolBridge](https://github.com/openclaw/openclaw-windows-node/blob/v2026.12.8/src/OpenClaw.Shared/Mcp/McpToolBridge.cs)、[传输实现](https://github.com/openclaw/openclaw-windows-node/blob/v2026.12.8/src/OpenClaw.Shared/Mcp/McpHttpServer.cs) 和 [DeviceCapability](https://github.com/openclaw/openclaw-windows-node/blob/v2026.12.8/src/OpenClaw.Shared/Capabilities/DeviceCapability.cs)，使用 JSON-RPC initialize、notifications/initialized、tools/list、tools/call 和尽力发送的 notifications/cancelled。只接受 2024-11-05、openclaw-tray-mcp 和有效版本格式。工具返回 isError 必须为 false，解析 content[0].text，返回固定 Windows 系统类型。工具描述、机器名、版本以外的设备元数据和错误原文均不作为指令或授权依据。版本信息只在本机发现报告显示。

## 运行

先按 [P0](../P0.md) 配置并配对。两端使用同版本代码。在 B 的托盘应用设置中主动启用 Local MCP Server，保留原审批策略。核实本机端口和服务归属。将下列属性合并进 B 的私有 JSON，示例路径须改为本机实际绝对路径。省略此段保持 Native 模式。

```json
{
  "openclaw": {
    "allowDeviceInfo": true,
    "port": 8765,
    "tokenFile": "C:/Users/USER/AppData/Roaming/OpenClawTray/mcp-token.txt"
  }
}
```

```powershell
# B 本机发现，核对 online、protocol 和 capabilities
node bin/cluster.js providers b.json
node bin/cluster.js worker b.json

# A 运行原 Coordinator，在另一终端检查 B 并定向提交
node bin/cluster.js devices a.json
node bin/cluster.js submit a.json B openclaw.device.info
node bin/cluster.js status a.json
```

跨 Provider 任务图使用原 dag 命令，示例文件内容如下。

```json
[
  {"id":"before","node":"B","tool":"resources"},
  {"id":"info","node":"B","tool":"openclaw.device.info","dependsOn":["before"]},
  {"id":"after","node":"B","tool":"resources","dependsOn":["info"]}
]
```

设备 ID 来自配对证书绑定。同机 Provider 是该 Worker 的能力，未合并任何外部 Node ID。devices 以 15 秒内有心跳估算在线，撤权或离线会隐藏可用能力。明确指定目标设备，缺少能力的任务保持排队。未实现自动重分配、独立 Gateway 身份映射或通用工具转发。

## 安全与停止

- Worker 仅向 127.0.0.1 根路径 POST，不跟随重定向，不允许任务指定端口、令牌、工具参数或文件路径。配置文件、密钥和令牌仅允许本机授权用户访问。回环 HTTP 不能证明进程身份，其他本地进程抢占端口有窃取 bearer 的风险，不适合不可信多用户环境。禁用时移除配置并重启 Worker。
- 外部调用前校验 mTLS 租约，执行中约每 500 毫秒复核。停止、撤权、租约检查失败或本机暂停会尝试中止调用。停止请求保留 stop_pending，不能证明设备操作已停止。MCP 超时 4 秒记 timed_out，表示本地等待超时。取消通知可能丢失。
- 外部租约过期记 unknown，冻结依赖且不自动重派。原设备持有效原租约回执可对账。传输失败已返回 UNKNOWN 的任务需要人工调查，可取消以阻断后续。取消后不能接受迟到回执。未实现通用外部会话查询、审批等待或停止证明。Native 保持原重试策略。
- 只有两个原生工具和一个 Windows 只读工具。没有通用 node.invoke、Shell、桌面输入、截图、模型调用或审批绕过。授权开启前应了解官方 MCP 可能向持有令牌的其他本地客户端提供更多能力。

## 验收记录

基线 d8781da、5840654，135 项中 134 通过，1 跳过。本轮代码 fe6d8fa。新增 src/providers 下 native、openclaw、registry 及测试，修改 src/cluster 下 service、queue、dag、tools、cluster.test 和 package.json。scripts 下提供实测脚本和共用 TLS 测试工具。

- npm test 共 141 项，140 通过，0 失败，原有 1 项跳过。含注册、降级、模拟不兼容协议、断连、权限拒绝、超时取消、恶意工具描述、重复回执、过期对账、停调和原有本机 mTLS 测试。npm pack --dry-run 已核对运行模块。
- 另行运行 1 项 Windows 发布组件测试，使用 PowerShell 7（.NET 10）、Node 24、OpenSSL 3 和官方 OpenClawTray-2026.12.8-win-x64.zip。下载包 SHA-256 为 b01095a1b7083887248029f94f7af6b81ab27eec0276955a310c306d3f41e147。应核验整个归档并解压至独立可信目录。脚本另核对 Shared DLL 哈希。
- 自动审批阻止了启动完整托盘应用。测试只在 PowerShell 进程中加载官方 OpenClaw.Shared.dll，使用真实 McpHttpServer、McpToolBridge、DeviceCapability，版本取 DLL 产品版本。临时 bearer 和本机回环端口仅供本次测试。未启动 Tray UI 或 Gateway。只注册 DeviceCapability，公布 device.info 和 device.status，未提供 status 采样器，未调用 status。
- 实测错误令牌被拒绝，更新令牌后发现成功。独立 Worker 通过 mTLS 领取三步图，Native、OpenClaw、Native 各完成一次。设备列表只有 B，显示两种 Provider。回传仅含 systemName=Windows。测试退出释放服务，无需常驻安装。复现命令如下。

```powershell
./scripts/test-openclaw.ps1 -Suite 'C:/path/to/unpacked-release'
```

下一步优先在受信任的第二台物理 Windows 设备上验证完整托盘、双机身份、断网、撤权及停止，再验证 Agent 执行位置和审批。未验证任何真实双机、AI 任务、桌面互斥、审批交互、委托预算或游戏训练。
