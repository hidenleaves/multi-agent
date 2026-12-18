# WorkBuddy 接入边界

## 本机证据

Windows 卸载注册表有 WorkBuddy Desktop 5.12.3，安装目录还含 5.13.1 与 5.13.2 子目录。实际运行版本未确认。PATH 中没有独立 codebuddy、workbuddy 或 cbc。未调用桌面安装包里的私有入口，未读取登录配置。当前真实任务验收为 BLOCKED。桌面程序存在不代表支持无人值守任务。

## A · 官方 CodeBuddy CLI

[腾讯 CLI 参考](https://www.codebuddy.cn/docs/cli/cli-reference)记录了单轮打印、禁用内置工具、严格 MCP 配置、关闭会话持久化和限制轮数。还列出 stdio A2A 的 SendMessage、GetTask、ListTasks、CancelTask，后续需单独验证版本与权限。[腾讯 SDK 工具控制](https://www.codebuddy.cn/docs/cli/sdk-permissions)说明了工具过滤机制。

src/mesh/workbuddy.js 导出 probe(config) 和 run(config,text,signal)。仅本机受信配置可以提供 enabled=true、executable 和 sha256。可执行文件须为本机绝对路径的官方 codebuddy.exe 或 Node 入口 cli.js、codebuddy.js（也支持 .cjs 和 .mjs），不通过 shell、.cmd 或 PATH 查找。用已验证的安装包确认来源之后，才能使用 Get-FileHash 记录入口文件摘要。固定摘要不能验证关联模块、用户设置、Hooks、登录脚本或父目录。仅允许受信账户与独立干净环境，禁止将远端消息作为配置。运行文本任务可能消耗账户额度并向服务方发送输入。

- probe 调用 --version 和 --help。READY 只说明 CLI 入口、版本格式和参数可用性，未测试账户、模型或真实工具限制。不满足条件返回 BLOCKED。
- run 在新建临时目录执行，输入使用 stdin，限制一轮，内置工具集为空，不引入 MCP，不接受任务附加参数，保留原有审批策略。此措施不构成操作系统沙箱，未对不可信 CLI 提供防护。运行前必须由设备所有者确认本地用户配置和插件均可用于所授权的数据。
- 仅退出码 0 且单个 JSON 满足 type=result、subtype=success、is_error=false、非空 result 字符串且不超过 512 个 UTF-16 码元才认定纯文本完成。该兼容格式依据[腾讯 SDK 结果类型](https://www.codebuddy.cn/docs/cli/sdk-python)严格选取，未对已登录的真实 CLI 证明。遇到其他版本格式、无回执、权限交互、进程失败、取消或超时保留 UNKNOWN，不可自动重放。取消只针对本地 CLI 进程，不能证明远端推理已终止。
- node --test src/mesh/workbuddy.test.js 使用本机脚本替身验证失效保护、参数和结果判定，未向外部模型发送提示。

## B · 主动调用集群 MCP

只有用户授权、能够连接本机 stdio MCP 且已配好独立身份证书的客户端，才可在交互会话中调用集群的 agent.claim、agent.progress 和 agent.complete，必要时调用 agent.delegate 请求其他 Agent 协助。完成后先核对任务与结果，再确认收件。必须由客户端主动发起调用。注册 MCP 服务不能唤醒关闭的 WorkBuddy。纯文本适配器不允许 MCP，不能用来验证这条路径。

## C · 桌面

未取得指定窗口控制权或可验证的桌面任务状态。无法证明接收、审批、完成和产物，当前 BLOCKED。禁止把文本注入、目录变更、窗口变化或超时当作成功。
