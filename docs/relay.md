# 双机 WSS 中继

适用于两端已有 Node.js 24、允许执行项目脚本且可以访问同一台中继服务器的情况。三台机器都在项目根目录执行 `git pull --ff-only` 和 `npm ci --ignore-scripts`。在 PowerShell 中也可以使用 npm.cmd。无需管理员安装 VPN。先确认所在网络允许此用途。

## 中继服务器

使用自己有权管理的服务器，准备双方可达的 DNS 名称和 TCP 9443。示例域名 relay.example.org 必须换成实际名称。中继进程直接处理 TLS，需要客户端证书，普通终止 TLS 的 HTTP 反向代理不适用。

在仓库外的专用目录中，用 OpenSSL 生成中继证书（示例为 30 天），保护好私钥及目录权限。

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 -subj "/CN=relay.example.org" -addext "subjectAltName=DNS:relay.example.org" -keyout relay.key -out relay.crt
```

将已核对指纹的 A.crt、B.crt 放入同一目录。创建 relay.json，将 host 换为服务器实际监听的网卡地址。

```json
{"host":"192.0.2.10","port":9443,"key":"relay.key","cert":"relay.crt","controller":"A.crt","worker":"B.crt"}
```

在该目录运行 `node /path/to/multi-agent/bin/cluster.js relay relay.json`。按需限制来源地址。每台中继只接受指定的一对设备。中继可看到连接地址、流量大小和时间，任务内容由内层双向 TLS 加密。

## A 和 B

沿用原 LAN 模式的 A、B 配对、任务库和配置。确认原证书仍有效（脚本生成的证书有效期 7 天）。保留 B 配置中的原 url，用于内层证书身份校验。停止旧版服务和 Worker 后再切换，避免重复消费。双方把 relay.crt 放到各自的 `%LOCALAPPDATA%\MultiAgent-LAN-7412115` 中，核对 SHA256。不要传输任何 .key。

A 在项目目录执行

```powershell
.\scripts\two-pc.ps1 serve -Relay wss://relay.example.org:9443/pair
```

B 在项目目录执行

```powershell
.\scripts\two-pc.ps1 worker -Relay wss://relay.example.org:9443/pair
```

在 A 的第二个窗口运行 `.\scripts\two-pc.ps1 status`。已有排队任务时无需重复提交。空队列可执行 `.\scripts\two-pc.ps1 test`，再检查状态。两个任务应显示 done，摘要应与 B 的 challenge.txt 一致。按 Ctrl+C 停止。连接失败时检查 DNS、端口、证书有效期和指纹。单端等待超过 60 秒会断开重试。

当前仅支持 resources 和 sha256。没有远程命令、桌面控制或任意文件读取接口。

## Ubuntu 24.04 独立中继

在已安装依赖的仓库中，将 deploy/ubuntu 下的 install.sh、start.mjs、src/cluster/relay-server.mjs、node_modules/ws（保留 node_modules/ws 目录结构）及双方的 A.crt、B.crt 公钥证书复制到独立目录。不要包含端点私钥。将该目录传到服务器，核对文件来源后执行下列命令。替换示例公网和内网 IPv4。

```bash
sudo apt install nodejs openssl
bash install.sh 203.0.113.1 192.0.2.10 --check
sudo bash install.sh 203.0.113.1 192.0.2.10
sudo journalctl -u multi-agent-relay -n 30 --no-pager
sudo cat /etc/multi-agent-relay/relay.crt > ~/relay.crt
```

脚本使用系统 /usr/bin/node（至少 18，需要安全更新支持），生成 90 天服务器证书，使用 systemd 动态用户与 LoadCredential，监听指定内网地址的 TCP 9443。重复部署保留服务器密钥。--check 只检查证书和包内容。按需在安全组及主机防火墙允许双方出口 IP。将 relay.crt 传给双方并核对哈希。客户端使用公网 IPv4 作为 WSS 主机名，无需网站反向代理。暂停服务用 sudo systemctl disable --now multi-agent-relay。脚本不会修改 SSH、网站或防火墙。

## B 端独立握手（Windows，Node.js 24）

先更新并重启 A 的 relay-serve。中继不需要更新。B 使用原有 LAN 配对目录和 relay.crt。每个设备只允许一个连接，先 Ctrl+C 停止旧 Worker，在项目根目录执行以下命令，替换示例地址。

```powershell
node bin/relay-b.js hello wss://203.0.113.1:9443/pair
node bin/relay-b.js worker wss://203.0.113.1:9443/pair
```

第一条命令只验证往返消息和设备身份，不更新在线时间、不领取任务。connected 为 true 表示握手成功。paused 表示主控暂停该设备，halted 表示全局停止，localPause 表示 B 本机存在 PAUSE 文件。确认状态后再运行第二条命令启动持续轮询。旧版 Worker 仍可正常连接新版主控。

## 双向文字消息 v1

A 和 B 都更新代码并重启各自的 relay-serve 和 relay-worker。中继无需更新。新旧版本混用时仍可执行原有只读任务，消息会保留在本地等待双方完成版本协商。单独运行 hello 不会收发消息。

在项目根目录另开终端，A 和 B 分别使用自己的角色。示例中的 ID 替换为收到的消息 id。

```powershell
node bin/chat.js A certs
node bin/chat.js A send "你好，B"
node bin/chat.js B history
node bin/chat.js B reply ID "已收到"
node bin/chat.js A history
```

out 表示本机发出，in 表示对方发来。queued 表示已在本地排队，delivered 表示对端数据库已确认写入，received 表示已接收，replied 表示已有引用该消息的回复。时间为 Unix 毫秒。文本不会触发命令或 Agent 执行。消息 JSON 字符串最多 4096 字节，不要发送密钥。历史以明文保存在本机 SQLite 中，按双方证书指纹隔离。更新证书前先确认没有未送达消息。certs 检查本机、对端和中继证书，在剩余 72 小时内提示续期，不会自动修改证书。

默认读取 Windows 原配对目录，可设置 MULTI_AGENT_DIR 指向配置目录。暂停期间停止交换，重连按本机写入顺序补发。相同 ID 的重复投递只入库一次。设备撤销后拒绝交换。

## P2 手动登记与发现

双方更新后重启 relay-serve 和 relay-worker，中继无需更新。旧客户端仍可收发消息。仅在本人同意向配对设备展示声明时，另开终端启动登记进程。下列示例分别在 A 和 B 执行。

```powershell
node bin/agents.js A announce codex review code
node bin/agents.js B announce claude docs test
```

在各自项目根目录运行 `node bin/agents.js A list` 或 `node bin/agents.js B list`。local 是本机声明，peer 是对端声明，peerUpdated 是最近一次接收目录的本机 Unix 毫秒时间。fresh 为 false 表示尚未同步或超过 15 秒未更新，此时隐藏旧目录。fresh 为 true 且 peer 为空代表对方当前没有登记。

每端最多 8 个 ID，以小写字母开头，其余允许小写字母、数字、下划线或连字符，最长 32 字符。能力可选 chat、review、code、test、docs。按 Ctrl+C 撤回，异常退出后本地心跳最多保留 15 秒。网络断开后对端快照也有独立的 15 秒有效期。暂停时不交换目录。使用原配对证书隔离数据，配置目录同 chat.js。

身份由设备自行声明，登记程序每 4 秒续期。这里没有检查 AI 客户端登录、授予执行权限或自动读取消息。请勿将声明当成可执行授权。

## P2.2 定向文字消息

双方更新后重启主控和 Worker，保留现有登记进程。用 list 确认双方登记有效。发送和回复格式如下，ID 替换成收到的定向消息 UUID。

```powershell
node bin/agents.js A send codex claude "请确认收到"
node bin/agents.js B inbox claude
node bin/agents.js B reply claude ID "已收到"
node bin/agents.js A inbox codex
```

inbox 展示该本地 Agent 收发的定向记录。发件时双方必须有有效登记，投递前失去登记则等待同名 ID 重新上线。两端确认协议支持后才传输，旧版不会收到降级的普通消息。delivered 表示对端设备已入库，不代表 AI 已读或执行。设备证书认证设备，Agent 名由本机声明；不同 ID 共用同一 SQLite 文件，按名称筛选不提供本机用户之间的权限隔离。请勿复用已注销的 Agent 名来表示不同身份。
