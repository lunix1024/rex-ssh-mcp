import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { startWebServer } from '../src/web.js';
import { CodexIntegration } from '../src/web/codex.js';
import { UpdateChecker } from '../src/web/updates.js';

const packageName = '@lunix1024/rex-ssh-mcp';
const response = (version: string) => Response.json({ name: packageName, version });

test('按 SemVer 判断更新，正确处理多位数字、预发布和构建标识', async () => {
  const cases: Array<[string, string, boolean]> = [
    ['2.9.0', '2.10.0', true], ['2.10.0', '2.9.0', false], ['2.1.0', '2.1.0', false],
    ['2.1.0', '3.0.0', true], ['2.1.0+local', '2.1.0+registry', false],
    ['2.1.0-beta.1', '2.1.0', true], ['2.1.0', '2.1.0-beta.9', false],
    ['2.1.0-beta.2', '2.1.0-beta.10', true], ['2.1.0-beta.10', '2.1.0-beta.2', false],
    ['2.1.0-alpha', '2.1.0-alpha.1', true], ['2.1.0-alpha.1', '2.1.0-alpha', false],
    ['2.1.0-alpha.9', '2.1.0-alpha.beta', true], ['2.1.0-alpha.beta', '2.1.0-alpha.9', false],
  ];
  for (const [currentVersion, latest, available] of cases) {
    const checker = new UpdateChecker({ currentVersion, request: async (url, options) => {
      assert.equal(url, 'https://registry.npmjs.org/%40lunix1024%2Frex-ssh-mcp/latest');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(options.headers, { Accept: 'application/json' });
      return response(latest);
    } });
    const result = await checker.check();
    assert.equal(result.status, available ? 'available' : 'current', `${currentVersion} → ${latest}`);
    assert.equal(result.latestVersion, latest);
    if (available) {
      assert.equal(result.updateCommand, `npm install -g ${packageName}@${latest} --registry=https://registry.npmjs.org`);
      assert.equal(result.releaseUrl, `https://github.com/lunix1024/rex-ssh-mcp/releases/tag/v${encodeURIComponent(latest)}`);
    } else { assert.equal(result.updateCommand, undefined); assert.equal(result.releaseUrl, undefined); }
    checker.close();
  }
});

test('并发检查复用请求，读取快照不联网，手动重查可获取后续新版本', async () => {
  let count = 0;
  let release!: (value: Response) => void;
  const checker = new UpdateChecker({ currentVersion: '2.1.0', request: async () => {
    count++;
    return count === 1 ? new Promise<Response>((resolve) => { release = resolve; }) : response('2.3.0');
  } });
  const first = checker.check(); const concurrent = checker.check();
  assert.equal(checker.snapshot().status, 'checking'); assert.equal(count, 1);
  checker.snapshot(); checker.snapshot(); assert.equal(count, 1);
  release(response('2.2.0'));
  const [a, b] = await Promise.all([first, concurrent]);
  assert.deepEqual(a, b); assert.equal(a.status, 'available');
  assert.equal((await checker.check()).latestVersion, '2.3.0'); assert.equal(count, 2);
  checker.close();
});

test('网络错误、非法版本、错误包名和超大响应均降级为安全的不可用状态', async () => {
  const failures: Array<() => Promise<Response>> = [
    async () => { throw new Error('private-network-detail'); },
    async () => new Response('private-response-detail', { status: 500 }),
    async () => new Response('{invalid-json'),
    async () => Response.json({ name: 'other-package', version: '9.0.0' }),
    async () => response('2.2.0;echo private-command-detail'),
    async () => response('02.2.0'), async () => response('2.2.0-01'),
    async () => response('2.2.0-' + 'a'.repeat(130)),
    async () => Response.json({ name: packageName, version: '2.2.0', data: 'x'.repeat(70 * 1024) }),
  ];
  for (const request of failures) {
    const checker = new UpdateChecker({ currentVersion: '2.1.0', request });
    const result = await checker.check();
    assert.equal(result.status, 'unavailable');
    assert.equal(result.currentVersion, '2.1.0');
    assert.equal(result.updateCommand, undefined);
    assert.equal(result.releaseUrl, undefined);
    assert.equal(JSON.stringify(result).includes('private-'), false);
    checker.close();
  }
});

test('检查超时覆盖连接和响应体，退出立即取消，取消后不再发起请求', async () => {
  let signal: AbortSignal | undefined;
  const slow = new UpdateChecker({ timeoutMs: 20, request: async (_url, options) => {
    signal = options.signal!; return new Promise<Response>(() => {});
  } });
  assert.equal((await slow.check()).status, 'unavailable'); assert.equal(signal?.aborted, true);
  slow.close();

  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const slowBody = new UpdateChecker({ timeoutMs: 20, request: async () => new Response(new ReadableStream({ start(controller) { streamController = controller; } })) });
  assert.equal((await slowBody.check()).status, 'unavailable');
  streamController.close(); slowBody.close();

  let count = 0;
  const cancelled = new UpdateChecker({ request: async () => { count++; return new Promise<Response>(() => {}); } });
  const pending = cancelled.check(); cancelled.close();
  assert.equal((await pending).status, 'unavailable');
  await cancelled.check(); assert.equal(count, 1);
});

/** 等待可观察状态，避免用长延迟掩盖后台检查或接口阻塞的问题。 */
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待版本状态超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('Web 启动不等待 npm、状态读取不重复联网，更新接口复用本机认证并支持手动重查', { timeout: 15000 }, async (t) => {
  const root = resolve('.test-tmp'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'updates-'));
  t.after(async () => { assert.ok(resolve(directory).startsWith(root + sep)); await rm(directory, { recursive: true, force: true }); });
  const responses: Array<(value: Response) => void> = [];
  let signal: AbortSignal | undefined;
  const updates = new UpdateChecker({ currentVersion: '2.1.0', timeoutMs: 10_000, request: async (_url, options) => {
    signal = options.signal!; return new Promise<Response>((resolve) => responses.push(resolve));
  } });
  const codex = new CodexIntegration({ configPath: join(directory, 'codex', 'config.toml'), launch: { command: process.execPath, args: [], env: {} }, detectCli: () => false });
  const web = await startWebServer({ dataDirectory: directory, updates, codex }); t.after(() => web.close());
  const headers = { 'x-rex-token': web.token, 'content-type': 'application/json' };
  const get = async () => (await fetch(web.origin + '/api/updates', { headers })).json();
  assert.equal(updates.snapshot().status, 'checking'); assert.equal(responses.length, 1);
  assert.equal((await fetch(web.origin + '/api/state', { headers })).status, 200, '网络等待期间管理页面仍可使用');
  assert.equal((await fetch(web.origin + '/api/updates')).status, 403);
  assert.equal((await fetch(web.origin + '/api/updates', { headers: { ...headers, origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await get()).status, 'checking'); await get(); assert.equal(responses.length, 1);
  const post = (body: unknown) => fetch(web.origin + '/api/updates/check', { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post({ url: 'https://attacker.example' })).status, 400);
  assert.equal((await (await post({})).json()).status, 'checking'); assert.equal(responses.length, 1);
  responses[0]!(response('2.2.0')); await until(() => updates.snapshot().status === 'available');
  assert.equal((await get()).latestVersion, '2.2.0');
  assert.equal((await (await post({})).json()).status, 'checking'); assert.equal(responses.length, 2);
  responses[1]!(response('2.1.0')); await until(() => updates.snapshot().status === 'current');
  assert.equal((await get()).updateCommand, undefined, '没有新版本时应清除上次的更新命令');
  await post({}); await web.close(); assert.equal(signal?.aborted, true);
});
