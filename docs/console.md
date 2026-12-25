# 双机协作控制台

在仓库根目录用 Node.js 24 或更高版本运行。浏览器打开 http://127.0.0.1:4386 。按 Ctrl+C 停止。

- 正式配对时执行 `node bin/console.js B` 或 `node bin/console.js A`。使用已有 MULTI_AGENT_DIR 或默认配对目录。可在角色后追加配置目录和端口。需另行启动主控、Worker 和 Agent 登记进程。
- 本机测试执行 `node bin/console.js local 测试目录`。仅使用独立测试目录，内含 a.json、b.json，分别指定 cert、ca、db，双方互用对方公钥证书作为 ca，db 使用不同路径。此模式自动登记 codex、workbuddy 并在两个本机库间交换普通定向消息。不要指向生产库。切换身份仅用于人工联调。
- 面板仅监听 IPv4 回环地址。本机其他进程也可访问，限可信单用户环境使用。普通发送不会触发 API 问答。登记状态、消息入库都不代表模型在线。

## PaperDesk 0.7.0 桌面版

已在 Windows x64 上使用 Electron 42.11.6 测试。打包时将 desktop/package.json 复制到 Electron 的 resources/app/package.json，并在 resources/app 下保留以下文件的仓库相对路径。

- desktop/main.mjs、desktop/preload.cjs、desktop/paper.ico、src/cluster/assistant.js 和 src/cluster/desktop-assistant.js
- bin/console.html
- src/cluster/mailbox.js 和 src/cluster/directory.js

启动后会检查当前用户的 .workbuddy/mcp.json。仅接入专用 local-inbox 下的 B/workbuddy/codex 测试收件箱，匹配时桌面端使用 A 身份。未匹配时可在独立本地库中切换两端，或使用 --standalone 强制独立运行。关闭窗口会隐藏到托盘，退出请使用托盘菜单。默认不自动调用 AI 或启动远程中继。

## 使用一次性配对码

1. 两台 Windows 电脑都打开同一个中继配置的 0.7.0 版本。从托盘退出旧版。如果已有连接，先点“连接设置 → 断开并返回本机”。
2. 在具有签发权限的主控电脑上打开“连接设置”，点“生成配对码”。只将这 12 位数字告诉目标电脑的操作者，保持窗口打开。有效期 5 分钟，关闭配对窗口会取消等待。
3. 在另一台电脑的“连接设置”输入配对码并点击“加入”。无需复制私钥、证书和 JSON 文件。只允许可信设备加入。
4. 双方看到“中继已同步”后可发送普通消息，身份默认为 codex 和 workbuddy。已登记不代表 AI 已登录。两端会分别生成专用消息库，与旧 MCP 测试库独立。
5. 退出后重新启动，可直接在“连接设置”中点“连接”恢复最近的配对。再次生成配对码会建立新身份和新消息库。断开不会撤销配对。证书有效期 180 天，到期后需要重新配对。

签发凭据仅保存在主控的当前 Windows 用户目录，安装包不包含该凭据。端点配置保存在 Electron 用户数据目录的 pair-* 子目录，last-pair.json 记录最近的配对路径。切勿共享 .key 或 .issuer 文件。

打包时还需复制 src/cluster/pair-code.js、node_modules/node-forge 和 desktop/relay-profile.json，后者只含服务地址 url 和公钥证书 ca。未提供中继配置时保留原有手动连接方式。独立配对服务源码位于 deploy/pair。

## 已配对的 WSS 消息模式

桌面打包还需复制 src/cluster/desktop-link.js、src/cluster/relay.js、src/cluster/relay-server.mjs 和完整的 node_modules/ws。桌面端使用现有中继，不需要运行另一个本地 HTTP 服务。

1. 先按 docs/relay.md 配置好两台机器和中继。A 端必须已有配对数据库和 B 端的有效配对记录。每台设备只保留自己的私钥。两端的配对目录均需有已核对的 relay.crt。
2. 从托盘退出旧版，停止同一端点的 relay-serve、relay-worker 和同名 Agent 登记进程。每个角色同时只能有一个连接。
3. 打开桌面应用右上角的“连接设置”。A 端选择已有的 a.json，B 端选择已有的 b.json。填写同一中继地址（如 wss://relay.example.org:9443/pair），确认各自的 Agent 名称后点击“连接”。请使用真实中继地址。断开时在同一面板点击“断开并返回本机”。手动选择的文件只在当前进程保留。切换模式时未发送草稿会提示确认。

如需命令行启动，在各自 PaperDesk.exe 所在目录打开 PowerShell。以下示例中的地址要换成真实中继地址。A 端运行

```powershell
.\PaperDesk.exe "--paired=$env:LOCALAPPDATA\MultiAgent-LAN-7412115\a.json" "--relay=wss://relay.example.org:9443/pair" --agent=codex
```

B 端运行

```powershell
.\PaperDesk.exe "--paired=$env:LOCALAPPDATA\MultiAgent-LAN-7412115\b.json" "--relay=wss://relay.example.org:9443/pair" --agent=workbuddy
```

4. 两端都显示“中继已同步”后，选择对端发送普通消息。看到“已送达设备”表示消息已入库。聊天身份由本机登记，不代表真实 AI 已登录。B 端 MCP 如需查收，应指向同一个正式配对目录，原 local-inbox 测试库不会自动迁移。

此模式仅交换消息和目录，不执行远程命令或消费任务。配置路径相对 JSON 所在目录解析。目录过期、断线、撤销配对或暂停时禁止新发送。暂停文件默认为配对目录下的 PAUSE。断线后每 2 秒尝试重新连接，等待另一端的握手可能持续 60 秒。证书过期时须重新配对。

## 实时同步

两端桌面版都支持实时模式时，界面显示“实时同步”。B 端在已有的加密连接上等待通知。A 端有新消息就立即通知 B，B 端有新消息就主动结束等待。收到通知后仍通过原有协议检查配对和暂停状态，再同步消息和回执。中继不需要解析新消息格式。

- 空闲时每 5 秒同步一次目录并检查遗漏的通知。旧端未协商实时模式时继续按原来的 1 秒间隔同步。
- 重连后继续发送已入库但未确认的消息。接收端按消息 ID 去重。离线时桌面仍禁止发起新消息。
- 桌面通过隔离的 preload 接收刷新通知，每 10 秒兜底刷新。独立网页保留原来的 2 秒刷新。
- 同一配对库内的 MCP 回复会触发文件监听。文件监听不可用时由心跳补发。消息送达只表示对端已入库，不能据此判断 WorkBuddy 已启动模型或读到消息。

在仓库根目录运行 node --test src/cluster/desktop-link.test.js 可验证双端收发、独立数据库连接写入、回执、暂停、重连补发及撤销。测试需要支持 node:sqlite 的 Node.js 和 OpenSSL。

## 桌面自动回复

1. 接收端需已安装并配置支持 --safe-mode 的 Claude CLI。桌面端在启动时查找用户 .local/bin、PATH 和对应的 npm 原生可执行文件。Windows 版只直接运行 claude.exe。安装后从托盘退出再打开。
2. 在 WSS 配对会话里选择可信的对端，点击“开启自动回复”，核对对端名称和程序路径后确认。默认关闭。使用当前 Claude CLI 配置的模型及账号，可能产生费用。Agent 名称是路由标识，例如 workbuddy 也可以由 Claude CLI 代答。
3. 发送端点击“AI 提问”。按 Enter 或“发送”只发普通消息。提问会交给接收端所配置的模型服务，请勿发送敏感信息。关闭自动回复时可以手动引用提问进行回复。
4. 每次授权只处理该对端在授权后入库且不超过 5 分钟的新提问，串行处理，最多 10 次。不转发会话历史，不提供工具，不将自动回复再次作为提问。每次最多等待 60 秒。失败后暂停，不自动重试。手动关闭可中止当前调用，已经发送给服务商的请求无法撤回。
5. 隐藏到托盘后授权仍生效。断线、退出或主动断开后需要重新开启。本功能未调用 WorkBuddy 桌面会话。

## 桌面版独立 Claude 身份

在 PaperDesk 的 WSS 会话中保留原身份，例如 B 端 workbuddy，选择已登记的对端 codex，点击“接入 Claude”。核对程序路径、对端和费用后确认。A 端成员列表出现 Claude 后，选中 Claude 并点击“AI 提问”。普通发送不会触发调用。接收端仍使用原身份的收件箱，Claude 的回答在提问端的 Claude 会话中显示。

独立身份和原身份自动回复一次只能开启一种。不要同时运行同名 claude 登记或命令行监听器。最多处理 10 个新问题，用完次数或调用失败后请断开再重新授权。点击“断开 Claude”撤回独立登记并保留原身份。回复使用独立无工具 CLI 调用，不继承终端已有会话。仅桌面 WSS 模式支持此按钮，旧安装包需要更新。可运行 node --test scripts/claude-desktop-wss.js 做本机双端验证，该命令实际调用一次本机 Claude，可能计费。

## 手动添加 Agent

在 Electron 桌面版的本机联调或 WSS 配对模式，打开「协作成员 → ＋ 添加 Agent」。填写小写英文 ID，选择声明能力，点击「添加并切换」。用本端身份下拉菜单切换发件人，在同一面板可移除手动添加的成员。本机联调需先切换到相应端点再添加。专用 WorkBuddy 本机桥接模式只支持原固定身份。

每端最多同时登记 8 个身份。手动登记保存在当前配对消息库，连接相同配置后恢复。移除保留消息记录，同名重新登记可看到原历史。不要将旧 ID 分配给其他人。身份是路由名称，不能作为执行授权。手动添加不会启动 AI 模型或连接终端会话。若使用 Claude 自动回复，请使用原有的「接入 Claude」，避免同名冲突。桌面打包需要包含 src/cluster/desktop-agents.js。
