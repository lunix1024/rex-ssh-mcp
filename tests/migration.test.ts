import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { migrateDefaultLegacyConfiguration, migrateLegacyConfiguration } from '../src/migration.js';

/** 迁移测试只使用隔离的测试文件，密文为格式正确的占位值，不解密也不访问真实服务器。 */
async function sandbox(t: test.TestContext) {
  const root = resolve('.test-tmp');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'migration-'));
  t.after(async () => {
    assert.ok(resolve(directory).startsWith(root + sep));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

const original = JSON.stringify({ version: 1, servers: [{ alias: '迁移测试', host: '192.0.2.1', port: 22, username: 'tester', encryptedPassword: 'dpapi:v1:Y2lwaGVy' }] }, null, 4) + '\r\n';

test('旧配置仅在目标缺失时原样迁移，源文件保留且重复迁移不覆盖用户修改', async (t) => {
  const directory = await sandbox(t);
  const legacy = join(directory, 'servers.json');
  const target = join(directory, 'user', 'servers.json');
  await writeFile(legacy, original, 'utf8');
  assert.equal(migrateLegacyConfiguration(legacy, target), 'migrated');
  assert.equal(await readFile(target, 'utf8'), original);
  assert.equal(await readFile(legacy, 'utf8'), original);
  assert.deepEqual(await readdir(join(directory, 'user')), ['servers.json']);
  const changed = '{"version":1,"servers":[]}\n';
  await writeFile(target, changed, 'utf8');
  assert.equal(migrateLegacyConfiguration(legacy, target), 'existing');
  assert.equal(await readFile(target, 'utf8'), changed);
  assert.equal(await readFile(legacy, 'utf8'), original);
});

test('损坏的旧配置不会复制到目标，相同目录或没有旧文件时不创建文件', async (t) => {
  const directory = await sandbox(t);
  const legacy = join(directory, 'servers.json');
  const target = join(directory, 'user', 'servers.json');
  assert.equal(migrateLegacyConfiguration(legacy, target), 'missing');
  assert.equal(migrateLegacyConfiguration(legacy, legacy), 'skipped');
  await writeFile(legacy, '{bad json', 'utf8');
  assert.throws(() => migrateLegacyConfiguration(legacy, target), { code: 'legacy_migration_failed' });
  assert.equal(await readFile(legacy, 'utf8'), '{bad json');
  await assert.rejects(readFile(target, 'utf8'), { code: 'ENOENT' });
});

test('显式指定数据目录时不自动导入仓库配置', () => {
  // 保存并恢复环境变量；即使仓库内有真实旧配置，该分支也不会读取或复制它。
  const previous = process.env.REX_SSH_MCP_HOME;
  try {
    process.env.REX_SSH_MCP_HOME = resolve('.test-tmp/explicit-home');
    assert.equal(migrateDefaultLegacyConfiguration(), 'skipped');
  } finally {
    if (previous === undefined) delete process.env.REX_SSH_MCP_HOME;
    else process.env.REX_SSH_MCP_HOME = previous;
  }
});
