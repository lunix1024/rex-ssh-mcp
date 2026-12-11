import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse, stringify } from 'smol-toml';
import { loadServersDocument } from '../src/config.js';
import { WindowsDpapiProtector, type SecretProtector } from '../src/dpapi.js';
import { startWebServer } from '../src/web.js';
import { CodexIntegration, probeMcp, type McpLaunch } from '../src/web/codex.js';
import { WebServers } from '../src/web/servers.js';
import { offlineUpdates, startFixture } from './fixture.js';

/** 所有写入均隔离在仓库测试目录，绝不修改开发者真实 Codex 配置或服务器密码。 */
async function sandbox(t: test.TestContext) {
  const root = resolve('.test-tmp');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'web-'));
  t.after(async () => {
    assert.ok(resolve(directory).startsWith(root + sep));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

// 非 Windows 的 CI 使用显式测试替身；真实 DPAPI 往返和连接测试另有 Windows 专属用例。
const fakeProtector: SecretProtector = {
  encrypt: async (plain) => `dpapi:v1:${Buffer.from(plain).toString('base64')}`,
  decrypt: async (cipher) => Buffer.from(cipher.slice('dpapi:v1:'.length), 'base64').toString('utf8'),
};

function launch(directory: string): McpLaunch {
  return { command: process.execPath, args: [fileURLToPath(new URL('../dist/cli.js', import.meta.url))], env: { REX_SSH_MCP_HOME: directory } };
}

test('Web 服务器管理：新增、编辑保留密码、改密、别名唯一、并发冲突和删除', async (t) => {
  const directory = await sandbox(t);
  const configPath = join(directory, 'servers.json');
  const tested: string[] = [];
  const service = new WebServers(configPath, fakeProtector, async (_profile, password) => { tested.push(password); });
  const fields = { alias: '生产-148', host: '192.0.2.148', port: 22, username: 'operator', password: 'secret-$中文' };
  let result = await service.save({ ...fields, revision: service.list().revision });
  assert.equal(result.servers.length, 1);
  assert.equal(JSON.stringify(result).includes('secret-'), false);
  assert.equal(JSON.stringify(result).includes('encryptedPassword'), false);
  const stored = loadServersDocument(configPath).document.servers[0]!;
  const previousRevision = result.revision;
  result = await service.save({ ...fields, password: '', originalAlias: fields.alias, alias: '生产-新名称', revision: result.revision });
  assert.equal(loadServersDocument(configPath).document.servers[0]!.encryptedPassword, stored.encryptedPassword);
  await assert.rejects(service.save({ ...fields, alias: '过期草稿', revision: previousRevision }), /配置已被修改/);
  await assert.rejects(service.save({ ...fields, alias: '生产-新名称', revision: result.revision }), { code: 'duplicate_server_alias' });
  await service.test({ ...fields, alias: '生产-新名称', originalAlias: '生产-新名称', password: '', revision: result.revision });
  assert.deepEqual(tested, ['secret-$中文']);
  const beforeTest = await readFile(configPath, 'utf8');
  await service.test({ ...fields, alias: '草稿', password: 'draft-only', revision: result.revision });
  assert.equal(await readFile(configPath, 'utf8'), beforeTest);
  result = await service.save({ ...fields, originalAlias: '生产-新名称', password: 'new-secret', revision: result.revision });
  assert.notEqual(loadServersDocument(configPath).document.servers[0]!.encryptedPassword, stored.encryptedPassword);
  assert.equal(service.remove({ alias: fields.alias, revision: result.revision }).servers.length, 0);
});

test('Codex 只读检测与配置片段：用户手动配置后可检查，原文和其他设置保持不变', async (t) => {
  const directory = await sandbox(t);
  const configPath = join(directory, 'codex', 'config.toml');
  await mkdir(join(directory, 'codex'));
  const original = '# 中文注释与 CRLF 排版必须原样保留\r\nmodel = "test-model"\r\napi_key = "private-codex-secret"\r\n[features]\r\nexample = true\r\n[mcp_servers.other]\r\ncommand = "other-tool"\r\nargs = ["hello"]\r\n';
  await writeFile(configPath, original, 'utf8');
  const expected = launch(join(directory, '中文 数据目录'));
  const probes: McpLaunch[] = [];
  const codex = new CodexIntegration({ configPath, launch: expected, detectCli: () => false, probe: async (value) => { probes.push(value); return 10; } });
  const initial = codex.status();
  assert.equal(initial.detected, true);
  assert.equal(initial.configured, false);
  assert.match(initial.snippet, /\[mcp_servers\.rex\]/);
  assert.deepEqual(JSON.parse(JSON.stringify(parse(initial.snippet))).mcp_servers.rex, expected);
  assert.equal(JSON.stringify(initial).includes('private-codex-secret'), false);
  await assert.rejects(codex.check(), { code: 'codex_not_configured' });
  assert.equal(await readFile(configPath, 'utf8'), original);
  // 由测试模拟用户粘贴配置；被测服务只读取，不提供任何安装或删除方法。
  const manual = `${original}\r\n${initial.snippet}`;
  await writeFile(configPath, manual, 'utf8');
  assert.equal(codex.status().matches, true);
  assert.equal((await codex.check()).toolCount, 10);
  assert.deepEqual(probes, [expected]);
  assert.equal(await readFile(configPath, 'utf8'), manual);
  assert.deepEqual(await readdir(join(directory, 'codex')), ['config.toml']);
  await writeFile(configPath, stringify({ mcp_servers: { rex: { ...expected, enabled: false } } }), 'utf8');
  assert.equal(codex.status().enabled, false);
  assert.equal(codex.status().matches, false);
  await assert.rejects(codex.check(), { code: 'codex_not_configured' });
  await writeFile(configPath, '[mcp_servers.rex]\ncommand = "custom-command"\n', 'utf8');
  assert.equal(codex.status().configured, true);
  assert.equal(codex.status().matches, false);
  await assert.rejects(codex.check(), { code: 'codex_not_configured' });
  assert.equal(probes.length, 1, '不能执行不同配置中的任意启动命令');
  assert.equal(await readFile(configPath, 'utf8'), '[mcp_servers.rex]\ncommand = "custom-command"\n');
});

test('Codex 缺失或配置损坏时仍提供片段，检测不会创建目录或重写配置', async (t) => {
  const directory = await sandbox(t);
  const configPath = join(directory, '桌面版', 'config.toml');
  await mkdir(join(directory, '桌面版'));
  const codex = new CodexIntegration({ configPath, launch: launch(directory), detectCli: () => false });
  assert.equal(codex.status().detected, true);
  assert.equal(codex.status().configFound, false);
  assert.deepEqual(await readdir(join(directory, '桌面版')), []);
  await writeFile(configPath, 'broken = [', 'utf8');
  assert.throws(() => codex.status(), { code: 'invalid_codex_configuration' });
  assert.match(codex.configuration().snippet, /\[mcp_servers\.rex\]/);
  assert.equal(await readFile(configPath, 'utf8'), 'broken = [');
  const missing = new CodexIntegration({ configPath: join(directory, 'not-installed', 'config.toml'), launch: launch(directory), detectCli: () => false });
  assert.equal(missing.status().detected, false);
  assert.match(missing.status().snippet, /\[mcp_servers\.rex\]/);
  await assert.rejects(readFile(join(directory, 'not-installed'), 'utf8'), { code: 'ENOENT' });
});

test('HTTP 管理接口：静态资源、令牌、跨站与 Host 校验、错误脱敏及 Codex 配置隔离', async (t) => {
  const directory = await sandbox(t);
  const codexHome = join(directory, 'codex');
  await mkdir(codexHome);
  const configPath = join(codexHome, 'config.toml');
  const web = await startWebServer({
    updates: offlineUpdates(),
    dataDirectory: directory,
    servers: new WebServers(join(directory, 'servers.json'), fakeProtector, async () => { throw new Error('sensitive third-party detail'); }),
    codex: new CodexIntegration({ configPath, launch: launch(directory), detectCli: () => true, probe: async () => 10 }),
  });
  t.after(() => web.close());
  const headers = { 'x-rex-token': web.token, 'content-type': 'application/json', origin: web.origin };
  for (const path of ['/', '/app.js', '/style.css']) {
    const response = await fetch(web.origin + path);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
    assert.equal((await response.text()).includes(web.token), false);
  }
  assert.equal((await fetch(web.origin + '/api/state')).status, 403);
  assert.equal((await fetch(web.origin + '/api/state', { headers: { ...headers, origin: 'https://attacker.example' } })).status, 403);
  // fetch 会重写 Host，使用原生 HTTP 请求验证服务端真实收到伪造 Host 时的防护。
  const invalidHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(web.origin + '/api/state', { headers: { ...headers, host: 'attacker.example' } }, (response) => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.end();
  });
  assert.equal(invalidHostStatus, 403);
  assert.equal((await fetch(web.origin + '/api/state', { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(web.origin + '/api/unknown', { method: 'POST', headers, body: '{}' })).status, 404);
  const initial = await (await fetch(web.origin + '/api/state', { headers })).json();
  const fields = { alias: '<script>alert(1)</script>', host: '192.0.2.1', port: 22, username: 'tester', password: 'not-for-browser', revision: initial.revision };
  const saved = await fetch(web.origin + '/api/servers/save', { method: 'POST', headers, body: JSON.stringify(fields) });
  assert.equal(saved.status, 200);
  const savedText = await saved.text();
  assert.equal(savedText.includes('not-for-browser'), false);
  assert.equal(savedText.includes('encryptedPassword'), false);
  const next = JSON.parse(savedText);
  const tested = await fetch(web.origin + '/api/servers/test', { method: 'POST', headers, body: JSON.stringify({ ...fields, revision: next.revision, originalAlias: fields.alias }) });
  assert.equal(tested.status, 500);
  assert.equal((await tested.text()).includes('sensitive third-party detail'), false);
  const oversized = await fetch(web.origin + '/api/servers/save', { method: 'POST', headers, body: JSON.stringify({ data: 'x'.repeat(33 * 1024) }) });
  assert.equal(oversized.status, 400);
  for (const action of ['install', 'remove']) {
    const removedEndpoint = await fetch(web.origin + `/api/codex/${action}`, { method: 'POST', headers, body: JSON.stringify({ revision: 'missing' }) });
    assert.equal(removedEndpoint.status, 404);
  }
  assert.deepEqual(await readdir(codexHome), [], '旧写入接口不能创建配置或备份');
  // 用户手动粘贴页面提供的配置后，重新检测和连通性检查可以正常工作。
  await writeFile(configPath, initial.codex.snippet, 'utf8');
  const check = await fetch(web.origin + '/api/codex/check', { method: 'POST', headers, body: '{}' });
  assert.equal((await check.json()).toolCount, 10);
  assert.equal(await readFile(configPath, 'utf8'), initial.codex.snippet);
  await writeFile(configPath, 'invalid = [', 'utf8');
  const isolated = await (await fetch(web.origin + '/api/state', { headers })).json();
  assert.equal(isolated.servers.length, 1);
  assert.ok(isolated.codex.error);
  assert.match(isolated.codex.snippet, /\[mcp_servers\.rex\]/);
  assert.equal(await readFile(configPath, 'utf8'), 'invalid = [');
  assert.equal((await readdir(directory)).includes('servers.json'), true);
});

test('MCP 检查使用实际 stdio 入口并读取隔离数据目录，不需要 Web 常驻', { timeout: 20000 }, async (t) => {
  const directory = await sandbox(t);
  assert.equal(await probeMcp(launch(directory)), 17);
});

test('Web 默认配置服务遵循指定数据目录，不读取当前工作目录的服务器', async (t) => {
  const directory = await sandbox(t);
  const web = await startWebServer({
    updates: offlineUpdates(),
    dataDirectory: directory,
    codex: new CodexIntegration({ configPath: join(directory, 'codex', 'config.toml'), launch: launch(directory), detectCli: () => false }),
  });
  t.after(() => web.close());
  const response = await fetch(web.origin + '/api/state', { headers: { 'x-rex-token': web.token } });
  const state = await response.json();
  assert.deepEqual(state.servers, []);
  assert.equal(state.revision, 'missing');
  assert.equal(state.dataDirectory, directory);
});

test('Windows Web 配置使用真实 DPAPI 加密并完成真实 SSH 连接测试', { skip: process.platform !== 'win32', timeout: 30000 }, async (t) => {
  const directory = await sandbox(t);
  const fixture = await startFixture();
  t.after(() => fixture.close());
  const configPath = join(directory, 'servers.json');
  const service = new WebServers(configPath, new WindowsDpapiProtector());
  const fields = { alias: '本地测试', ...fixture.config, revision: 'missing' };
  const saved = await service.save(fields);
  assert.equal((await readFile(configPath, 'utf8')).includes(fixture.config.password), false);
  await service.test({ ...fields, password: '', originalAlias: fields.alias, revision: saved.revision });
  assert.equal(fixture.accepted, 1);
  assert.equal(fixture.executions, 0);
});
