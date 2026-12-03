import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

/**
 * Web、MCP、源码和安装版统一使用用户目录，配置不再跟随仓库、安装目录或 npx 缓存。
 * 显式指定 REX_SSH_MCP_HOME 时才使用其他目录；旧仓库配置由 Web 首次启动时迁移。
 * 自定义目录统一转成绝对路径，确保本次运行中的配置和日志使用同一位置。
 */
export const DATA_DIRECTORY = resolve(
  process.env.REX_SSH_MCP_HOME?.trim() || join(homedir(), '.rex-ssh-mcp'),
);
