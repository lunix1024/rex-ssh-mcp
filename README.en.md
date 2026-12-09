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
- Tunnel configuration: `%USERPROFILE%\.rex-ssh-mcp\tunnels.json`
- Logs: `%USERPROFILE%\.rex-ssh-mcp\logs\rex-ssh-mcp.log`

Data is stored separately from the program installation. Set `REX_SSH_MCP_HOME` to use another directory, and update the client's MCP configuration to match.

## Local TCP forwarding

Run `rex web` and select **隧道** (Tunnels). Choose a configured SSH server, enter the destination host/port and a local port, then save or save and start. For example, forward local `127.0.0.1:13306` to `10.0.0.8:3306` reachable from the SSH server, and connect your database client to the local address.

- Local listeners bind only to `127.0.0.1`. Local port `0` assigns an available port, displayed after startup.
- Destinations are reached from the SSH server; destination `127.0.0.1` means that server itself. The SSH account must permit TCP forwarding.
- **The `rex web` process owns every tunnel. Closing the browser or restarting MCP leaves tunnels running. Closing the `rex web` terminal or pressing Ctrl+C stops all tunnels.**
- Saved definitions survive shutdown and require manual startup next time. Editing a running tunnel applies on its next start; “重启并应用” restarts it immediately. Stopping, restarting, or deleting interrupts its client connections.
- MCP and Web manage the same tunnels and must use the same data directory and Windows user. Tunnel tools return `web_not_running` when the Web process is unavailable; regular SSH tools remain independent.
- Only one `rex web` instance may own a data directory. SSH disconnections stop affected tunnels with an error. A listening local port does not guarantee destination reachability.

For example, ask your agent: “Forward the development server's internal 10.0.0.8:3306 to local port 13306.” On Windows, local control uses a named pipe and a CurrentUser DPAPI-encrypted token. Credentials are never returned by tunnel tools or sent to the browser.

## Update checks

After `rex web` starts, it checks the official npm registry once in the background. The page shows the installed version and, when an update is available, a notification, release notes, and a copyable update command. You can also check again manually. Checks bypass locally configured npm mirrors; timeouts and offline connections do not block server management or tunnels.

Updates are never downloaded or installed automatically. Stop tunnels and exit `rex web` before running the update command, then restart Web and MCP. Update any version-pinned npx MCP configuration as well. Regular MCP startup, help, and version commands do not perform update checks.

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
| `ssh_tunnel_open` | Create or reuse and start a tunnel; requires `rex web` |
| `ssh_tunnel_list` | List saved tunnels and their live Web-owned state |
| `ssh_tunnel_close` | Stop a tunnel by `tunnelId`, preserving its configuration |

SSH operations and tunnel creation require an exact server alias. Tunnel listing optionally filters by server; closing a tunnel uses the returned `tunnelId`. For example, ask your agent: “Check disk space on the test server.”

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
