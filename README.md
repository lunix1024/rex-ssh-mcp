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
- 日志：`%USERPROFILE%\.rex-ssh-mcp\logs\rex-ssh-mcp.log`

数据目录独立于程序安装目录。可通过 `REX_SSH_MCP_HOME` 指定其他目录；更改后需同步更新客户端的 MCP 配置。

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
| `ssh_reconnect` | 重载配置并重新连接 |

除查询服务器列表外，所有工具都通过准确的服务器别名指定目标。可直接对 Agent 说：“检查测试服务器的磁盘空间”。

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
