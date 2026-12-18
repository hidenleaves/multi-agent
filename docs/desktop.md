# 桌面授权边界与互斥测试

## 已核对的接口

[Windows Node 稳定版 v2026.12.8](https://github.com/openclaw/openclaw-windows-node/blob/v2026.12.8/src/OpenClaw.Shared/Mcp/McpToolBridge.cs) 和 [主线 326d782](https://github.com/openclaw/openclaw-windows-node/blob/326d782ea5c511ad7fa77cb0a03b25bd460b2d5e/src/OpenClaw.Shared/Mcp/McpToolBridge.cs) 的命令说明都列出 screen.snapshot 和 screen.record。前者按显示器截图，需要本机同意并显示通知。未在该 MCP 描述中发现 computer.act 或窗口级输入契约。实际可用性还要看运行时 tools/list 及本机授权。不要因发现截图工具就开放输入或采集整个桌面。

[OpenClaw 节点文档 16e2521](https://github.com/openclaw/openclaw/blob/16e252129255b8694fb0a3c1f04342b76e75487a/docs/nodes/computer-use.md) 说明 Gateway 经配对节点使用 computer.act 时还需要带 displayFrameId 的 screen.snapshot。Windows 的 cua-computer 插件处于实验阶段，MSIX 环境可能指向隔离桌面。需要核对真实节点、会话、用户可见状态和 provider 描述。仅在支持的 v2 后端才考虑 list_windows、get_window_state、窗口级 elementRef 与 observationId。云桌面的接管仲裁不能直接套用于普通节点。

## 本轮实现与限制

src/mesh/desktop.js 是本地守卫库，未将任何新桌面能力注册给远程调用者。真实操作还需可信本地授权器、可见通知、用户接管、敏感操作审批、桌面身份绑定以及支持取消的后端。没有这些条件时保持 BLOCKED。工具和观察结果均不能签发本机授权。

- 所有 Worker 进程须使用同一台机器的同一私有 SQLite 文件及本机确认的同一规范桌面会话 ID。每个会话仅一个占用者。进程退出、超时或停止后不自动抢锁。锁只协调使用该数据库的进程，不控制其他应用和物理用户。
- 由本地监督者调用 acquire，指定 job、目标 PID、窗口、后端代次、元素和预期状态变化。最长 30 秒。authorize 校验两秒内的新观察并原子消耗一次许可。返回的三个引用只用于结构化定位，不授予具体操作权限。实际调用仍必须另行检查本机操作类型、内容、焦点、安全策略和用户审批。
- verify 仅检查同一目标的新观察是否包含预期状态改变，不证明完整业务任务成功。观察对象是项目内部规范，时间戳和状态必须来自可信本机观察器。无证据时返回 UNKNOWN，禁止自动重放。stop 阻断后续许可，不能终止已发出的动作。只有本地管理员确认上一个进程和动作已经停止后才可调用 recoverLocally。此接口不能暴露给模型。
- node --test src/mesh/desktop.test.js 使用真实的独立 Node 进程和 SQLite 文件测试互斥及持久化，窗口观察使用人工构造数据。3 项通过。没有读取屏幕、执行输入或启动桌面应用。真实 T09 与 T14 仍需双机验证。
