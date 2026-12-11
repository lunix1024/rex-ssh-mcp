# Rex SSH MCP

[English](README.en.md) | 简体中文

[![CI](https://github.com/lunix1024/rex-ssh-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/lunix1024/rex-ssh-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

通过本机 Web 页面管理 SSH 服务器，让 Codex 等 MCP 客户端执行远程命令、读写文件和传输文件。

![Rex 服务器管理页面：三台虚构的演示主机](https://raw.githubusercontent.com/lunix1024/rex-ssh-mcp/main/docs/images/server-management.png)

*服务器管理页面。主机、地址和用户名均为演示数据。*

## 环境要求

- 本机：Windows 10/11 或 Windows Server，Node.js 22 及以上。
- 远程服务器：Linux，启用 SSH 密码认证和 SFTP。

## 快速开始

```bat
npm install -g @lunix1024/rex-ssh-mcp
rex web
```

浏览器会自动打开管理页面：

1. 添加服务器，填写别名、地址、登录用户和密码，测试连接并保存。
2. 点击页面顶部的 **Codex 状态**，复制 MCP 配置。
3. 将配置添加到页面显示的 Codex 配置文件；已有 `rex` 配置时替换原项，避免重复。
4. 返回页面点击 **重新检测** 和 **检查 MCP**，再重启 Codex 加载配置。

Rex 提供配置与检测，不会修改 Codex 配置。接入后，MCP 服务由客户端自动启动，管理页面可以关闭；之后修改服务器只需运行 `rex web`。

![Codex CLI 调用 Rex MCP 查询服务器并检查磁盘空间的仿真示例](https://raw.githubusercontent.com/lunix1024/rex-ssh-mcp/main/docs/images/codex-cli-example.png)

*Codex CLI 仿真画面：先通过 `ssh_list_servers` 确认别名，再调用 `ssh_exec`；主机和命令结果均为虚构数据。*

## 服务器与数据

服务器以卡片展示，支持新增、编辑、删除和连接测试。编辑时密码留空会保留原密码，可选填主机公钥指纹。

- 配置：`%USERPROFILE%\.rex-ssh-mcp\servers.json`
- 隧道配置：`%USERPROFILE%\.rex-ssh-mcp\tunnels.json`
- 日志：`%USERPROFILE%\.rex-ssh-mcp\logs\rex-ssh-mcp.log`

数据目录独立于程序安装目录。可通过 `REX_SSH_MCP_HOME` 指定其他目录；更改后需同步更新客户端的 MCP 配置。

## 本地端口转发

运行 `rex web`，切换到 **隧道**，选择已有 SSH 服务器，填写目标主机、目标端口和本地端口，保存或保存并启动。例如将本机 `127.0.0.1:13306` 转发到 SSH 服务器可访问的 `10.0.0.8:3306`，数据库客户端即可连接本机地址。

- 本地只监听 `127.0.0.1`；本地端口填 `0` 时自动分配，启动后显示实际地址。
- 目标地址由 SSH 服务器访问，目标中的 `127.0.0.1` 指 SSH 服务器自身。SSH 账号需要允许 TCP 端口转发。
- **所有隧道由 `rex web` 进程持有。关闭浏览器或重启 MCP 不影响隧道；关闭 `rex web` 终端或按 Ctrl+C 会停止全部隧道。**
- 配置会保留，重新运行 `rex web` 后手动启动。编辑运行中的隧道只保存新配置，点击“重启并应用”后生效；停止、重启和删除会中断对应连接。
- MCP 与 Web 管理同一批隧道，必须使用相同数据目录和当前 Windows 用户。未运行 `rex web` 时，隧道工具返回 `web_not_running`；普通 SSH 工具仍可独立使用。
- 同一数据目录只允许一个 `rex web` 实例。SSH 掉线会关闭受影响隧道并显示错误；本地“监听中”不代表目标服务已经可达。

可对 Agent 说：“通过开发服务器，把内网 10.0.0.8 的 3306 端口转发到本机 13306。”Windows 本机控制接口使用命名管道，控制令牌通过当前用户的 DPAPI 加密，不向浏览器或 MCP 工具返回凭据。

## 版本检查

`rex web` 启动后会在后台检查一次 npm 官方最新版本，页面显示当前版本；有更新时提供提示、发布说明和可复制的更新命令，也可以手动重新检查。检查不使用本机配置的 npm 镜像，超时或断网不会影响服务器、隧道及管理页面。

程序不会自动下载或安装更新。请先停止隧道、退出 `rex web`，再执行页面中的更新命令，并重新启动 Web 和 MCP。使用固定版本的 npx MCP 配置时，还需同步修改版本号。普通 MCP 启动以及帮助、版本命令不会触发联网检查。

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `ssh_list_servers` | 查询服务器及连接状态 |
| `ssh_exec` | 执行非交互命令 |
| `ssh_read_file` | 读取文本文件 |
| `ssh_write_file` | 写入文本文件，支持备份 |
| `ssh_list_dir` | 列出目录 |
| `ssh_stat` | 查看文件或目录信息 |
| `ssh_tail_file` | 读取日志末尾 |
| `ssh_upload_file` | 上传本机文件 |
| `ssh_download_file` | 下载远程文件 |
| `ssh_upload_directory` | 目录打包、可选压缩、校验后上传发布 |
| `ssh_transfer_status` | 查询后台传输进度和最终结果 |
| `ssh_transfer_cancel` | 取消任务，或清理失败上传的暂存文件 |
| `ssh_transfer_resume` | 校验已传前缀后恢复失败的后台文件上传 |
| `ssh_reconnect` | 重载配置并重新连接 |
| `ssh_tunnel_open` | 创建或复用隧道配置并启动，需要运行 `rex web` |
| `ssh_tunnel_list` | 查询 Web 持有的隧道、状态及本地地址 |
| `ssh_tunnel_close` | 按 `tunnelId` 停止隧道，保留配置 |

SSH 操作和创建隧道通过准确的服务器别名指定目标；隧道列表支持可选服务器过滤，关闭隧道使用列表返回的 `tunnelId`。可直接对 Agent 说：“检查测试服务器的磁盘空间”。

## 大文件与目录传输

`ssh_upload_file` / `ssh_download_file` 直接使用本机绝对路径，不设置业务文件大小上限。**5 MiB 限制只属于 `ssh_read_file` / `ssh_write_file` 文本工具**；大文件和二进制文件不要通过文本正文或 Base64 中转。

- 文件默认按 32 KiB 分块，最多 16 个请求同时在途；`concurrency` 可设为 1–64。同一主机最多同时处理 4 个文件任务，相同目标按规范路径互斥。
- 原调用默认等待完成；大文件建议设置 `background: true, timeout: 0`，立即获得 `transferId`，再用 `ssh_transfer_status` 查询。只有 `state: completed` 才表示成功，最终结果位于 `result`。
- `timeout` 是独立总时限，文件默认 300 秒、目录默认 3600 秒，允许 0–86400 秒，0 关闭总时限；`idleTimeout` 默认 60 秒，只计算传输阶段没有完成 I/O 的时间。打包和解包受总时限约束。客户端仍可能有自己的请求时限，因此长任务应使用后台模式。
- 同步调用支持 MCP 进度通知与取消；后台任务通过 `ssh_transfer_cancel` 取消。失败的后台文件上传保留暂存文件，只有 `canResume: true` 时才能调用 `ssh_transfer_resume`。恢复前验证源文件身份与整个已确认前缀，会额外下载该前缀以逐字节核对；提交结果不确定时不自动续传。
- 任务与续传元数据只保留在当前 MCP 进程内，最多保留 64 条记录；已完成记录会被回收。取消失败任务可清理暂存文件。正常退出会尽力清理，强制结束进程后可能需要按错误或任务状态里的临时路径手动清理。下载和目录任务目前失败后从头重试。

例如对 Agent 说：“把本机 `D:\artifacts\release.zip` 上传到测试服务器 `/srv/releases/release.zip`，使用后台传输，关闭总时限并查询到完成。”现有文件仍默认备份，使用临时文件和原子替换；远端支持 `copy-data` 时，备份在服务器内部完成。传输会检查常见的源文件大小、修改时间变化，但不能替代持续写入文件的应用级一致快照。

目录使用 `ssh_upload_directory`，默认在后台执行：

```text
扫描本机目录 → tar 归档 → 可选 gzip → SFTP 上传
    → 远端 SHA-256 校验 → 私有暂存目录解包 → 发布目标目录
```

输入 `localPath`、绝对 `remotePath` 和服务器别名即可。`compression` 默认 `gzip`；ZIP/JAR 等内容可设为 `none`，只打包。本机使用 Node.js 流式创建 UTF-8 归档，无需安装 `tar`；远端需要 GNU tar 和 `sha256sum`，远端父目录已存在，并有足够空间保存归档、解包内容及备份。本机临时目录应位于源目录之外。

默认拒绝覆盖已有远端目录；显式设置 `replaceExisting: true` 后，整个旧目录保留为 `.bak-<随机标识>`，再发布新目录，**不做目录合并，两个重命名之间存在短暂空档**。归档拒绝符号链接、目录联接及特殊文件，支持空目录、中文和长路径，打包前后核对源元数据；解包或校验失败不会主动覆盖原目录。

## 安全说明

- 密码使用 Windows DPAPI 加密，绑定当前 Windows 用户；更换用户或机器后需重新录入。
- 建议使用权限受限的 SSH 账号并配置主机公钥指纹。危险命令拦截不是完整的安全沙箱。
- 管理页面仅限本机访问。请勿分享完整管理地址；分享日志前请检查敏感内容。

详见 [安全政策](SECURITY.md)。

## 本地开发

```bat
git clone https://github.com/lunix1024/rex-ssh-mcp.git
cd rex-ssh-mcp
npm ci
npm run web
```

提交前运行 `npm test` 和 `npm run check:package`。贡献方式见 [CONTRIBUTING.md](https://github.com/lunix1024/rex-ssh-mcp/blob/main/CONTRIBUTING.md)。

## 许可证

[MIT](LICENSE)
