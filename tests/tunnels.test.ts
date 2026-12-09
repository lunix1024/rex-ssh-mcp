import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer as createTcpServer, type Server, type Socket } from 'node:net';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { saveServersDocument } from '../src/config.js';
import type { SecretProtector } from '../src/dpapi.js';
import { TunnelControlClient, tunnelControlEndpoint } from '../src/tunnel-control.js';
import { TunnelManager, type TunnelView } from '../src/tunnels.js';
import { startWebServer } from '../src/web.js';
import { CodexIntegration } from '../src/web/codex.js';
import { offlineUpdates, startFixture } from './fixture.js';

const protector: SecretProtector = {
  encrypt: async (value) => `dpapi:v1:${Buffer.from(value).toString('base64')}`,
  decrypt: async (value) => Buffer.from(value.slice('dpapi:v1:'.length), 'base64').toString('utf8'),
};

/** 测试目录和真实用户数据完全隔离；清理前验证目录仍位于工作区测试根下。 */
async function directory(t: test.TestContext) {
  const root = resolve('.test-tmp');
  await mkdir(root, { recursive: true });
  const path = await mkdtemp(join(root, 'tunnels-'));
  t.after(async () => { assert.ok(resolve(path).startsWith(root + sep)); await rm(path, { recursive: true, force: true }); });
  return path;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

/** 使用真实 TCP 回显服务验证字节透传、背压及已连接客户端的清理。 */
async function environment(t: test.TestContext, options: { denyForwarding?: boolean; waitForEof?: boolean } = {}) {
  const path = await directory(t);
  const fixture = await startFixture(options);
  const sockets = new Set<Socket>();
  const echo = createTcpServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket));
    if (options.waitForEof) {
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.once('end', () => socket.end(Buffer.concat(chunks)));
    } else socket.pipe(socket);
  });
  const remotePort = await listen(echo);
  const encryptedPassword = await protector.encrypt(fixture.config.password);
  // SSHConfig 包含明文 password，保存配置时只投影允许字段，避免夹带未知字段。
  saveServersDocument({ version: 1, servers: [{ alias: '内网入口', host: fixture.config.host, port: fixture.config.port,
    username: fixture.config.username, encryptedPassword }] }, 'missing', join(path, 'servers.json'));
  const manager = new TunnelManager(path, protector);
  t.after(async () => {
    await manager.shutdown(); await fixture.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  });
  const input = { server: '内网入口', remoteHost: '127.0.0.1', remotePort, localPort: 0 };
  return { path, manager, fixture, input };
}

/** 等待可观察状态，避免使用固定的长延迟掩盖异步生命周期错误。 */
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待隧道状态超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function exchange(address: string, data: Buffer, endWrite = false): Promise<Buffer> {
  const port = Number(address.split(':').at(-1));
  const socket = createConnection(port, '127.0.0.1');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    socket.setTimeout(5000, () => socket.destroy(new Error('TCP 回显超时')));
    socket.on('error', reject);
    socket.once('connect', () => { if (endWrite) socket.end(data); else socket.write(data); });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk); size += chunk.length;
      if (size >= data.length) { socket.destroy(); resolve(Buffer.concat(chunks)); }
    });
    socket.once('close', () => { if (size < data.length) reject(new Error('TCP 回显提前关闭')); });
  });
}

test('隧道配置保存、并发启动复用、真实二进制转发及编辑后显式重启', { timeout: 20000 }, async (t) => {
  const { path, manager, fixture, input } = await environment(t);
  const saved = manager.save({ ...input, name: '测试数据库', revision: 'missing' });
  const id = saved.tunnel.tunnelId;
  assert.equal(saved.tunnel.status, 'stopped');
  const [first, second] = await Promise.all([manager.start({ tunnelId: id }), manager.start({ tunnelId: id })]);
  assert.equal(first.localAddress, second.localAddress);
  assert.equal(fixture.accepted, 1);
  const payload = Buffer.alloc(1024 * 1024 + 137); for (let index = 0; index < payload.length; index++) payload[index] = index % 256;
  const results = await Promise.all([exchange(first.localAddress!, payload), exchange(first.localAddress!, Buffer.from('中文\0二进制'))]);
  assert.deepEqual(results[0], payload);
  assert.deepEqual(results[1], Buffer.from('中文\0二进制'));
  assert.equal((await manager.open(input)).tunnelId, id);
  const fixedPort = Number(first.localAddress!.split(':').at(-1));
  manager.save({ ...input, localPort: fixedPort, name: '修改后', revision: saved.revision, tunnelId: id });
  assert.equal(manager.list().tunnels[0]!.pendingChanges, true);
  assert.equal(manager.list().tunnels[0]!.activeTarget, `127.0.0.1:${input.remotePort}`);
  assert.throws(() => manager.save({ ...input, name: '过期草稿', revision: saved.revision, tunnelId: id }), { code: 'tunnel_configuration_conflict' });
  manager.close({ tunnelId: id });
  assert.equal(manager.list().tunnels[0]!.status, 'stopped');
  const applied = await manager.start({ tunnelId: id });
  assert.equal(applied.localAddress, first.localAddress, '停止后应能立即重新绑定同一个固定端口');
  assert.deepEqual(await exchange(applied.localAddress!, Buffer.from('重启后')), Buffer.from('重启后'));
  manager.close({ tunnelId: id });
  const replacement = new TunnelManager(path, protector);
  assert.equal(replacement.list().tunnels[0]!.name, '修改后');
  assert.equal(replacement.list().tunnels[0]!.status, 'stopped');
  await replacement.shutdown();
  assert.equal((await readFile(join(path, 'tunnels.json'), 'utf8')).includes(fixture.config.password), false);
  assert.equal(manager.remove({ tunnelId: id, revision: manager.list().revision }).tunnels.length, 0);
});

test('TCP 半关闭后仍能接收目标响应，不因客户端发送 EOF 而截断回包', { timeout: 15000 }, async (t) => {
  const { manager, input } = await environment(t, { waitForEof: true });
  const tunnel = await manager.open(input);
  const data = Buffer.from('发送完请求后等待远端响应');
  assert.deepEqual(await exchange(tunnel.localAddress!, data, true), data);
});

test('端口冲突、拒绝转发、SSH 掉线及 Web 退出时释放所有活跃连接', { timeout: 20000 }, async (t) => {
  const { manager, fixture, input } = await environment(t);
  const occupied = createTcpServer(); const port = await listen(occupied);
  t.after(() => new Promise<void>((resolve) => occupied.close(() => resolve())));
  await assert.rejects(manager.open({ ...input, localPort: port }), { code: 'tunnel_listen_failed' });
  assert.equal(manager.list().tunnels[0]!.status, 'error');
  const tunnel = await manager.open(input);
  const held = createConnection(Number(tunnel.localAddress!.split(':').at(-1)), '127.0.0.1');
  held.on('error', () => {}); await once(held, 'connect');
  await until(() => manager.list().tunnels.find((item) => item.tunnelId === tunnel.tunnelId)!.connections > 0);
  fixture.drop();
  await until(() => manager.list().tunnels.find((item) => item.tunnelId === tunnel.tunnelId)!.status === 'error');
  await until(() => held.destroyed);
  const restarted = await manager.open(input);
  const active = createConnection(Number(restarted.localAddress!.split(':').at(-1)), '127.0.0.1');
  active.on('error', () => {}); await once(active, 'connect');
  await manager.shutdown(); await until(() => active.destroyed);
  const check = createTcpServer();
  await new Promise<void>((resolve, reject) => { check.once('error', reject); check.listen(Number(restarted.localAddress!.split(':').at(-1)), '127.0.0.1', resolve); });
  await new Promise<void>((resolve) => check.close(() => resolve()));
});

test('服务端拒绝端口转发只影响对应 TCP 请求，监听状态与目标可达性分开展示', { timeout: 15000 }, async (t) => {
  const { manager, input } = await environment(t, { denyForwarding: true });
  const tunnel = await manager.open(input);
  await assert.rejects(exchange(tunnel.localAddress!, Buffer.from('rejected')));
  assert.equal(manager.list().tunnels[0]!.status, 'listening');
  assert.match(manager.list().tunnels[0]!.lastError!, /禁止端口转发/);
});

test('启动期间停止或退出会取消迟到认证，服务器配置变化会关闭旧隧道', { timeout: 15000 }, async (t) => {
  const { path, manager, input } = await environment(t);
  const tunnel = await manager.open(input);
  const loaded = JSON.parse(await readFile(join(path, 'servers.json'), 'utf8'));
  loaded.servers[0].username = 'changed';
  await writeFile(join(path, 'servers.json'), JSON.stringify(loaded), 'utf8');
  assert.equal(manager.list().tunnels[0]!.status, 'error');
  let release!: (value: string) => void;
  const pendingManager = new TunnelManager(path, { encrypt: protector.encrypt, decrypt: () => new Promise((resolve) => { release = resolve; }) });
  const pending = pendingManager.start({ tunnelId: tunnel.tunnelId });
  pendingManager.close({ tunnelId: tunnel.tunnelId });
  const rejected = assert.rejects(pending, { code: 'tunnel_cancelled' });
  release('never-connect'); await rejected;
  assert.equal(pendingManager.list().tunnels[0]!.status, 'stopped');
  await pendingManager.shutdown();
});

test('Web 与真实 stdio MCP 互相管理，MCP 重启不影响隧道，关闭 Web 后全部回收', { timeout: 45000 }, async (t) => {
  const { path, manager, input } = await environment(t);
  const launch = { command: process.execPath, args: [fileURLToPath(new URL('../dist/cli.js', import.meta.url))], env: { REX_SSH_MCP_HOME: path } };
  const web = await startWebServer({ dataDirectory: path, tunnels: manager, updates: offlineUpdates(),
    codex: new CodexIntegration({ configPath: join(path, 'codex', 'config.toml'), launch, detectCli: () => false }) });
  t.after(() => web.close());
  const headers = { 'x-rex-token': web.token, 'content-type': 'application/json' };
  const api = async (action: string, body?: unknown) => {
    const response = await fetch(web.origin + `/api/tunnels${action}`, { headers, method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(response.status, 200); return response.json();
  };
  const connect = async () => {
    const client = new Client({ name: 'tunnel-stdio-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ ...launch, stderr: 'pipe' }));
    t.after(() => client.close().catch(() => {})); return client;
  };
  const client = await connect();
  const opened = await client.callTool({ name: 'ssh_tunnel_open', arguments: input });
  assert.equal(opened.isError, undefined);
  const tunnel = opened.structuredContent as unknown as TunnelView;
  assert.equal((await api('')).tunnels[0].tunnelId, tunnel.tunnelId);
  await client.close();
  assert.deepEqual(await exchange(tunnel.localAddress!, Buffer.from('MCP 已关闭')), Buffer.from('MCP 已关闭'));
  const replacement = await connect();
  const listed = await replacement.callTool({ name: 'ssh_tunnel_list', arguments: {} });
  assert.match(JSON.stringify(listed), /listening/);
  await api('/stop', { tunnelId: tunnel.tunnelId });
  assert.match(JSON.stringify(await replacement.callTool({ name: 'ssh_tunnel_list', arguments: {} })), /stopped/);
  await api('/start', { tunnelId: tunnel.tunnelId });
  assert.equal((await replacement.callTool({ name: 'ssh_tunnel_close', arguments: { tunnelId: tunnel.tunnelId } })).isError, undefined);
  assert.equal((await api('')).tunnels[0].status, 'stopped');
  const active = await api('/start', { tunnelId: tunnel.tunnelId });
  await web.close();
  const stopped = await replacement.callTool({ name: 'ssh_tunnel_list', arguments: {} });
  assert.equal(stopped.isError, true); assert.match(JSON.stringify(stopped), /web_not_running/);
  await assert.rejects(exchange(active.localAddress, Buffer.from('closed')));
});

test('本机控制接口的单实例、认证、过期凭据及数据目录隔离', { timeout: 25000 }, async (t) => {
  const path = await directory(t);
  const web = await startWebServer({ dataDirectory: path, updates: offlineUpdates() }); t.after(() => web.close());
  const runtime = await readFile(join(path, 'web-runtime.json'), 'utf8');
  await assert.rejects(startWebServer({ dataDirectory: path, updates: offlineUpdates() }), { code: 'web_already_running' });
  assert.equal(await readFile(join(path, 'web-runtime.json'), 'utf8'), runtime);
  const response = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(tunnelControlEndpoint(path)); let data = '';
    socket.on('error', reject); socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(`${JSON.stringify({ token: '0'.repeat(64), operation: 'list', args: {} })}\n`));
    socket.on('data', (chunk: string) => { data += chunk; }); socket.once('end', () => resolve(data));
  });
  assert.match(response, /control_authentication_failed/);
  const control = new TunnelControlClient(path);
  assert.deepEqual((await control.list() as { tunnels: unknown[] }).tunnels, []);
  await assert.rejects(new TunnelControlClient(join(path, 'other')).list(), { code: 'web_not_running' });
  await web.close();
  await writeFile(join(path, 'web-runtime.json'), runtime, 'utf8');
  await assert.rejects(control.list(), { code: 'web_not_running' });
  const restarted = await startWebServer({ dataDirectory: path, updates: offlineUpdates() }); t.after(() => restarted.close());
  assert.deepEqual((await control.list() as { tunnels: unknown[] }).tunnels, []);
});
