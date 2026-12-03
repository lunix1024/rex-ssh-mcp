import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseServersDocument } from './config.js';
import { AppError, errorCode } from './errors.js';
import { DATA_DIRECTORY } from './paths.js';

export type MigrationResult = 'skipped' | 'missing' | 'existing' | 'migrated';

/**
 * 迁移只复制经过校验的完整配置，不解密密码、不改变源文件，也不覆盖目标文件。
 * 优先以同目录硬链接一次性发布；不支持硬链接的文件系统回退到独占复制。
 * 两条路径都拒绝覆盖并发创建的目标文件，DPAPI 密文按原字节保留。
 */
export function migrateLegacyConfiguration(legacyPath: string, targetPath: string): MigrationResult {
  if (resolve(legacyPath) === resolve(targetPath)) return 'skipped';
  if (!existsSync(legacyPath)) return 'missing';
  if (existsSync(targetPath)) return 'existing';
  let temporary: string | undefined;
  try {
    const raw = readFileSync(legacyPath, 'utf8');
    parseServersDocument(JSON.parse(raw) as unknown);
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    temporary = `${targetPath}.tmp-${randomUUID()}`;
    writeFileSync(temporary, raw, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      try { linkSync(temporary, targetPath); }
      catch (error) {
        // 受限 Windows 环境、部分同步盘或文件系统可能禁止硬链接，不能因此丢掉迁移能力。
        if (!['EPERM', 'ENOTSUP', 'EXDEV'].includes(String(errorCode(error)))) throw error;
        copyFileSync(temporary, targetPath, constants.COPYFILE_EXCL);
      }
    }
    catch (error) {
      if (errorCode(error) === 'EEXIST') return 'existing';
      throw error;
    }
    return 'migrated';
  } catch {
    throw new AppError('legacy_migration_failed', '旧服务器配置无法迁移，请检查配置格式和用户目录权限。原文件未被修改。');
  } finally {
    if (temporary && existsSync(temporary)) {
      try { unlinkSync(temporary); } catch { /* 清理失败不影响已完整发布的配置，也不输出文件内容。 */ }
    }
  }
}

/** 显式指定目录表示用户已选定数据源，禁止擅自把仓库配置导入该目录。 */
export function migrateDefaultLegacyConfiguration(): MigrationResult {
  if (process.env.REX_SSH_MCP_HOME?.trim()) return 'skipped';
  const legacyPath = fileURLToPath(new URL('../servers.json', import.meta.url));
  return migrateLegacyConfiguration(legacyPath, join(DATA_DIRECTORY, 'servers.json'));
}
