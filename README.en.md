# Rex SSH MCP

English | [简体中文](README.md)

[![CI](https://github.com/lunix1024/rex-ssh-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/lunix1024/rex-ssh-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Manage SSH servers through a local web UI and let Codex or other MCP clients run remote commands, edit files, and transfer files.

![Rex server management page with three fictional demo hosts](https://raw.githubusercontent.com/lunix1024/rex-ssh-mcp/main/docs/images/server-management.png)

*Server management page. Hosts, addresses, and usernames are demo data.*

## Requirements

- Local machine: Windows 10/11 or Windows Server, Node.js 22 or newer.
- Remote servers: Linux with SSH password authentication and SFTP enabled.

## Quick start

```bat
npm install -g @lunix1024/rex-ssh-mcp
rex web
```

The management page opens automatically. The web UI is currently in Chinese:

1. Add a server with an alias, address, username, and password. Test the connection and save.
2. Click the **Codex status** at the top of the page and copy the MCP configuration.
3. Add it to the Codex configuration file shown in the panel. Replace any existing `rex` entry to avoid duplicates.
4. Select **重新检测** (Detect again) and **检查 MCP** (Check MCP), then restart Codex to load the configuration.

Rex provides configuration and checks without modifying Codex configuration. Once configured, the client starts MCP automatically. You can close the management page and run `rex web` whenever you need to manage servers.

![Illustrative Codex CLI session discovering a server and checking disk space through Rex MCP](https://raw.githubusercontent.com/lunix1024/rex-ssh-mcp/main/docs/images/codex-cli-example.png)

*Codex CLI mockup: `ssh_list_servers` confirms the alias before `ssh_exec`. All hosts and command output are fictional.*

## Servers and data

Server cards support adding, editing, deleting, and testing connections. Leave the password blank when editing to keep it. Host-key fingerprints are optional.

- Configuration: `%USERPROFILE%\.rex-ssh-mcp\servers.json`
- Logs: `%USERPROFILE%\.rex-ssh-mcp\logs\rex-ssh-mcp.log`

Data is stored separately from the program installation. Set `REX_SSH_MCP_HOME` to use another directory, and update the client's MCP configuration to match.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `ssh_list_servers` | List servers and connection status |
| `ssh_exec` | Execute a non-interactive command |
| `ssh_read_file` | Read a text file |
| `ssh_write_file` | Write a text file with optional backup |
| `ssh_list_dir` | List a directory |
| `ssh_stat` | Inspect file or directory metadata |
| `ssh_tail_file` | Read the end of a log |
| `ssh_upload_file` | Upload a local file |
| `ssh_download_file` | Download a remote file |
| `ssh_reconnect` | Reload configuration and reconnect |

Every tool except `ssh_list_servers` requires an exact server alias. For example, ask your agent: “Check disk space on the test server.”

## Security

- Passwords are encrypted with Windows DPAPI and tied to the current Windows user. Re-enter them after changing users or machines.
- Use a least-privileged SSH account and configure host-key fingerprints. Dangerous-command filtering is not a complete security sandbox.
- The management page is local-only. Do not share its full URL, and review logs for sensitive content before sharing.

See the [security policy](SECURITY.md).

## Local development

```bat
git clone https://github.com/lunix1024/rex-ssh-mcp.git
cd rex-ssh-mcp
npm ci
npm run web
```

Run `npm test` and `npm run check:package` before submitting changes. See [CONTRIBUTING.md](https://github.com/lunix1024/rex-ssh-mcp/blob/main/CONTRIBUTING.md) for contribution guidelines.

## License

[MIT](LICENSE)
