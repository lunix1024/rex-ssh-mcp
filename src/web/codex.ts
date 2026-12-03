import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AppError, errorCode } from '../errors.js';

export interface McpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface CodexOptions {
  configPath?: string;
  launch: McpLaunch;
  detectCli?: () => boolean;
  probe?: (launch: McpLaunch) => Promise<number>;
}

/** 为用户生成稳定的启动参数；npx 入口使用固定版本，避免配置依赖临时缓存路径。 */
export function createMcpLaunch(dataDirectory: string): McpLaunch {
  // 开发时从 src 加载该模块也只推荐编译后的入口，避免把无法由 node 直接运行的源码写进配置。
  const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
  const env = { REX_SSH_MCP_HOME: resolve(dataDirectory) };
  if (cli.split(/[\\/]/u).includes('_npx')) {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
    return process.platform === 'win32'
      ? { command: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), args: ['/d', '/c', 'npx', '-y', `${pkg.name}@${pkg.version}`], env }
      : { command: 'npx', args: ['-y', `${pkg.name}@${pkg.version}`], env };
  }
  return { command: process.execPath, args: [cli], env };
}

/** 只检测命令文件，不执行不明脚本；桌面版没有 CLI 时使用已有配置目录作为检测依据。 */
function detectCodexCli(): boolean {
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.ps1'] : ['codex'];
  return (process.env.PATH || '').split(delimiter).filter(Boolean).some((entry) => names.some((name) => existsSync(join(entry.replace(/^"|"$/gu, ''), name))));
}

function table(value: unknown): value is TomlTable {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class CodexIntegration {
  readonly configPath: string;
  private readonly detectCli: () => boolean;
  private readonly probe: (launch: McpLaunch) => Promise<number>;

  constructor(private readonly options: CodexOptions) {
    this.configPath = options.configPath ?? join(resolve(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')), 'config.toml');
    this.detectCli = options.detectCli ?? detectCodexCli;
    this.probe = options.probe ?? probeMcp;
  }

  /**
   * 只生成配置片段，不打开或创建 Codex 配置文件。即使现有 TOML 损坏，也应允许
   * 用户复制推荐内容自行修复；序列化仅作用于本程序构造的 Rex 配置，不处理用户全文。
   */
  configuration() {
    return {
      configPath: this.configPath,
      launch: this.options.launch,
      snippet: stringify({ mcp_servers: { rex: { command: this.options.launch.command, args: [...this.options.launch.args], env: { ...this.options.launch.env } } } }),
    };
  }

  status() {
    const loaded = this.load();
    const cliDetected = this.detectCli();
    const homeDetected = existsSync(dirname(this.configPath));
    const servers = loaded.document.mcp_servers;
    const entry = table(servers) ? servers.rex : undefined;
    if (entry !== undefined && !table(entry)) throw new AppError('invalid_codex_configuration', 'Codex 中的 rex 配置格式无效，请手动检查配置。');
    const matches = table(entry) && entry.command === this.options.launch.command
      && isDeepStrictEqual(entry.args, this.options.launch.args)
      && table(entry.env) && Object.keys(entry.env).length === Object.keys(this.options.launch.env).length
      && Object.entries(this.options.launch.env).every(([key, value]) => table(entry.env) && entry.env[key] === value)
      && entry.enabled !== false && entry.url === undefined;
    return {
      ...this.configuration(),
      detected: cliDetected || homeDetected, cliDetected, configFound: loaded.raw !== undefined,
      revision: loaded.revision, configured: entry !== undefined,
      enabled: table(entry) && entry.enabled !== false, matches: Boolean(matches),
    };
  }

  async check() {
    const status = this.status();
    if (!status.matches) throw new AppError('codex_not_configured', '请先手动配置并启用 Rex，再重新检测。');
    const toolCount = await this.probe(this.options.launch);
    return { message: `MCP 检查通过：${toolCount} 个工具及服务器列表读取正常。请在 Codex 中刷新 MCP 或重启客户端完成加载。`, toolCount, revision: status.revision };
  }

  private load() {
    let raw: string;
    try { raw = readFileSync(this.configPath, 'utf8'); }
    catch (error) {
      if (errorCode(error) === 'ENOENT') return { raw: undefined, revision: 'missing', document: parse('') as TomlTable };
      throw new AppError('codex_configuration_unreadable', '无法读取 Codex 配置，请检查文件权限。');
    }
    try {
      const document = parse(raw, { integersAsBigInt: 'asNeeded' });
      if (document.mcp_servers !== undefined && !table(document.mcp_servers)) throw new Error();
      return { raw, revision: createHash('sha256').update(raw).digest('hex'), document };
    } catch { throw new AppError('invalid_codex_configuration', 'Codex 配置不是有效的 TOML，请手动修复配置。'); }
  }
}

/** 独立启动短生命周期的 MCP 子进程，只握手、列工具与读列表，不连接任何 SSH 主机。 */
export async function probeMcp(launch: McpLaunch): Promise<number> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const transport = new StdioClientTransport({ command: launch.command, args: launch.args, env: { ...env, ...launch.env }, stderr: 'pipe' });
  const client = new Client({ name: 'rex-web-check', version: '1.0.0' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      await client.connect(transport);
      // SDK 仅创建 stderr 管道，主动排空才能避免较多日志让检查子进程阻塞。
      transport.stderr?.on('data', () => {});
      const tools = await client.listTools();
      if (!tools.tools.some((tool) => tool.name === 'ssh_list_servers')) throw new Error();
      const list = await client.callTool({ name: 'ssh_list_servers', arguments: {} });
      if (list.isError) throw new Error();
      return tools.tools.length;
    })();
    return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error()), 15_000); })]);
  } catch { throw new AppError('mcp_check_failed', 'MCP 检查失败，请检查 Rex 安装、Node.js 和数据目录权限。'); }
  finally { clearTimeout(timer); await client.close().catch(() => {}); }
}
