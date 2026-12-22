# 双机协作控制台

在仓库根目录用 Node.js 24 或更高版本运行。浏览器打开 http://127.0.0.1:4386 。按 Ctrl+C 停止。

- 正式配对时执行 `node bin/console.js B` 或 `node bin/console.js A`。使用已有 MULTI_AGENT_DIR 或默认配对目录。可在角色后追加配置目录和端口。需另行启动主控、Worker 和 Agent 登记进程。
- 本机测试执行 `node bin/console.js local 测试目录`。仅使用独立测试目录，内含 a.json、b.json，分别指定 cert、ca、db，双方互用对方公钥证书作为 ca，db 使用不同路径。此模式自动登记 codex、workbuddy 并在两个本机库间交换普通定向消息。不要指向生产库。切换身份仅用于人工联调。
- 面板仅监听 IPv4 回环地址。本机其他进程也可访问，限可信单用户环境使用。普通发送不会触发 API 问答。登记状态、消息入库都不代表模型在线。

## PaperDesk 0.2.0 桌面版

已在 Windows x64 上使用 Electron 42.11.6 测试。打包时将 desktop/package.json 复制到 Electron 的 resources/app/package.json，并在 resources/app 下保留以下文件的仓库相对路径。

- desktop/main.mjs 和 desktop/paper.ico
- bin/console.html
- src/cluster/mailbox.js 和 src/cluster/directory.js

启动后会检查当前用户的 .workbuddy/mcp.json。仅接入专用 local-inbox 下的 B/workbuddy/codex 测试收件箱，匹配时桌面端使用 A 身份。未匹配时可在独立本地库中切换两端，或使用 --standalone 强制独立运行。关闭窗口会隐藏到托盘，退出请使用托盘菜单。此版不自动调用 AI 或启动远程中继。
