#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIRECTORY } from './paths.js';
import { AppError } from './errors.js';

/**
 * npm/npx 与源码脚本共用命令入口。路径规则由 paths 模块统一提供；业务模块
 * 按需加载，帮助和版本命令不会启动后台、读取密码或执行旧配置迁移。
 * 默认启动分支不向 stdout 输出提示，保持 stdio MCP 协议通道干净。
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (args.length > 1 || (command !== undefined && !['web', '--help', '-h', '--version', '-v'].includes(command))) {
    console.error(command === 'config' ? '终端配置已由 Web 管理替代，请运行 rex web。' : '用法：rex [web | --help | --version]');
    process.exitCode = 1;
    return;
  }
  if (command === '--version' || command === '-v') {
    // 从随包发布的元数据读取版本，避免 CLI 与 package.json 的版本号不一致。
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    console.log(pkg.version);
    return;
  }
  const dataDirectory = DATA_DIRECTORY;
  if (command === '--help' || command === '-h') {
    console.log(`Rex SSH MCP

用法：
  rex web                打开本机管理页面：服务器、隧道管理与 MCP 配置检测
  rex --version          显示版本
  rex --help             显示帮助

不带参数的入口由 Agent 启动 stdio MCP 服务，无需手动运行。
兼容命令名：rex-ssh-mcp

配置文件：${join(dataDirectory, 'servers.json')}
隧道配置：${join(dataDirectory, 'tunnels.json')}
日志文件：${join(dataDirectory, 'logs', 'rex-ssh-mcp.log')}
关闭 rex web 终端会停止全部隧道；关闭浏览器或重启 MCP 不影响隧道。
可使用环境变量 REX_SSH_MCP_HOME 指定数据目录。`);
    return;
  }
  if (command === 'web') {
    const { runWeb } = await import('./web.js');
    await runWeb();
  } else {
    await import('./index.js');
  }
}

// 启动失败时不输出未经清洗的第三方异常或堆栈，沿用现有入口的安全错误策略。
void main().catch((error: unknown) => {
  console.error(error instanceof AppError ? error.message : '无法启动 Rex SSH MCP，请检查安装及数据目录权限。');
  process.exitCode = 1;
});
