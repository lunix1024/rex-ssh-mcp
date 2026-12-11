import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { truncateSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { extract as extractTar } from 'tar';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SafeLogger } from '../src/logger.js';
import { ServerConnectionPool } from '../src/pool.js';
import { createServer } from '../src/server.js';
import { SSHConnectionManager } from '../src/ssh.js';
import { RemoteFiles, type UploadCheckpoint } from '../src/tools/files.js';
import { createDirectoryArchive, extractionCommand, uploadDirectory } from '../src/tools/archive.js';
import { TransferControl, type TransferProgress } from '../src/transfers.js';
import { uploadDirectorySchema, uploadFileSchema } from '../src/schemas.js';
import { startFixture } from './fixture.js';

const silent = new SafeLogger('', () => {});

/** 所有测试数据都在 mkdtemp 目录中；递归清理前核对真实绝对路径与命名父目录。 */
async function scratch(t: test.TestContext) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'rex-transfer-test-'));
  t.after(async () => {
    assert.equal(dirname(directory), parent);
    assert.equal(await realpath(directory), directory);
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  return directory;
}

function nativeTar(args: string[]) {
  const result = spawnSync('tar', args, { windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('大于 5 MiB 的二进制并发上传下载内容一致，并报告最终进度', { timeout: 30000 }, async (t) => {
  const directory = await scratch(t);
  const local = join(directory, 'source.bin');
  const destination = join(directory, 'download.bin');
  const content = Buffer.alloc(5 * 1024 * 1024 + 123, 0xa5);
  content[0] = 0; content[content.length - 1] = 0xff;
  await writeFile(local, content);
  const fixture = await startFixture({ writeDelayMs: 2 });
  const ssh = new SSHConnectionManager(fixture.config, silent);
  t.after(async () => { ssh.disconnect(); await fixture.close(); });
  const files = new RemoteFiles(ssh);
  const progress: TransferProgress[] = [];
  const upload = await files.uploadFile(local, '/large.bin', false, 20, { concurrency: 16, onProgress: (value) => progress.push(value) });
  assert.equal(upload.bytesTransferred, content.length);
  assert.deepEqual(fixture.nodes.get('/large.bin')?.data, content);
  assert.ok(fixture.peakWrites > 1, '服务端必须观察到多个未确认写请求');
  await files.downloadFile('/large.bin', destination, false, 20, { concurrency: 16 });
  assert.deepEqual(await readFile(destination), content);
  assert.equal(progress.at(-1)?.stage, 'completed');
  assert.equal(progress.at(-1)?.bytesTransferred, content.length);
  assert.equal([...fixture.nodes.keys()].some((path) => path.includes('.tmp-')), false);
});

test('上传源截短和下载源截短都拒绝发布，保留原目标并清理临时文件', { timeout: 15000 }, async (t) => {
  const directory = await scratch(t);
  const local = join(directory, 'changing.bin');
  const target = join(directory, 'kept.bin');
  await writeFile(local, Buffer.alloc(1024 * 1024, 65));
  await writeFile(target, 'original-local');
  let changed = false;
  let fixture: Awaited<ReturnType<typeof startFixture>>;
  fixture = await startFixture({
    onWrite: () => { if (!changed) { changed = true; truncateSync(local, 1024); } },
    onRead: (path) => { if (path === '/changing.bin') fixture.nodes.get(path)!.data = Buffer.alloc(1024, 66); },
  });
  fixture.nodes.set('/changing.bin', { data: Buffer.alloc(128 * 1024, 66), mode: 0o100600, uid: 1000, gid: 1000 });
  const ssh = new SSHConnectionManager(fixture.config, silent);
  t.after(async () => { ssh.disconnect(); await fixture.close(); });
  const files = new RemoteFiles(ssh);
  await assert.rejects(files.uploadFile(local, '/not-published.bin', false, 10), { code: 'source_changed' });
  assert.equal(fixture.nodes.has('/not-published.bin'), false);
  await assert.rejects(files.downloadFile('/changing.bin', target, true, 10), { code: 'source_changed' });
  assert.equal(await readFile(target, 'utf8'), 'original-local');
  assert.equal([...fixture.nodes.keys()].some((path) => path.includes('.tmp-')), false);
  assert.deepEqual((await readdir(directory)).sort(), ['changing.bin', 'kept.bin']);
});

test('总超时、空闲超时和取消会关闭在途请求，并通过新 SFTP 通道清理远端临时文件', { timeout: 20000 }, async (t) => {
  const directory = await scratch(t);
  const local = join(directory, 'source.bin');
  await writeFile(local, Buffer.alloc(128 * 1024, 65));
  const fixture = await startFixture({ writeDelayMs: 1600 });
  const ssh = new SSHConnectionManager(fixture.config, silent);
  t.after(async () => { ssh.disconnect(); await fixture.close(); });
  const files = new RemoteFiles(ssh);
  await assert.rejects(files.uploadFile(local, '/total.bin', false, 1, { idleTimeout: 60 }), { code: 'transfer_timeout' });
  await assert.rejects(files.uploadFile(local, '/idle.bin', false, 0, { idleTimeout: 1 }), { code: 'transfer_idle_timeout' });
  const controller = new AbortController();
  const uploading = files.uploadFile(local, '/cancel.bin', false, 20, { signal: controller.signal, onProgress: (progress) => { if (progress.stage === 'uploading') controller.abort(); } });
  await assert.rejects(uploading, { code: 'transfer_cancelled' });
  await assert.rejects(files.uploadFile(local, '/hello.txt', true, 1), { code: 'transfer_timeout' });
  assert.equal([...fixture.nodes.keys()].some((path) => path.includes('.tmp-')), false);
  assert.equal([...fixture.nodes.keys()].some((path) => path.includes('.bak-')), false);
  const cancelledDownload = join(directory, 'kept.bin');
  await writeFile(cancelledDownload, 'original');
  const downloadingController = new AbortController();
  await assert.rejects(files.downloadFile('/hello.txt', cancelledDownload, true, 10, {
    signal: downloadingController.signal,
    onProgress: (progress) => { if (progress.stage === 'publishing') downloadingController.abort(); },
  }), { code: 'transfer_cancelled' });
  assert.equal(await readFile(cancelledDownload, 'utf8'), 'original');
  for (const path of ['/total.bin', '/idle.bin', '/cancel.bin']) assert.equal(fixture.nodes.has(path), false);
});

test('失败上传从连续确认前缀续传，拒绝被篡改的远端前缀', { timeout: 20000 }, async (t) => {
  const directory = await scratch(t);
  const local = join(directory, 'source.bin');
  const data = Buffer.alloc(1024 * 1024, 71);
  await writeFile(local, data);
  let fail = true;
  let readPrefix = 0;
  const resumedOffsets: number[] = [];
  const fixture = await startFixture({
    onWrite: (_path, offset) => { if (fail && offset >= 65536) return false; if (!fail) resumedOffsets.push(offset); },
    onRead: () => { readPrefix++; },
  });
  const ssh = new SSHConnectionManager(fixture.config, silent);
  t.after(async () => { ssh.disconnect(); await fixture.close(); });
  const files = new RemoteFiles(ssh);
  const checkpoint: UploadCheckpoint = { confirmed: 0 };
  await assert.rejects(files.uploadFile(local, '/resume.bin', false, 10, { checkpoint, concurrency: 2 }));
  assert.ok(checkpoint.tempPath);
  assert.equal(checkpoint.confirmed, 65536);
  const retained = fixture.nodes.get(checkpoint.tempPath!)!;
  retained.data[0] ^= 1;
  fail = false;
  await assert.rejects(files.uploadFile(local, '/resume.bin', false, 10, { checkpoint, concurrency: 2 }), { code: 'resume_mismatch' });
  assert.equal(fixture.nodes.has('/resume.bin'), false);
  retained.data[0] ^= 1;
  const result = await files.uploadFile(local, '/resume.bin', false, 10, { checkpoint, concurrency: 2 });
  assert.equal(result.bytesTransferred, data.length);
  assert.ok(readPrefix > 0);
  assert.ok(resumedOffsets.length > 0 && Math.min(...resumedOffsets) >= 65536);
  assert.deepEqual(fixture.nodes.get('/resume.bin')?.data, data);
  assert.equal(checkpoint.tempPath, undefined);
});

test('同一目标的目录别名共享锁，无关文件可同时传输，空文件正常发布', { timeout: 15000 }, async (t) => {
  const directory = await scratch(t);
  const local = join(directory, 'empty.bin');
  await writeFile(local, '');
  const fixture = await startFixture({ writeDelayMs: 10 });
  const ssh = new SSHConnectionManager(fixture.config, silent);
  t.after(async () => { ssh.disconnect(); await fixture.close(); });
  const files = new RemoteFiles(ssh);
  assert.equal((await files.uploadFile(local, '/empty.bin', false, 10)).bytesTransferred, 0);
  assert.equal(fixture.nodes.get('/empty.bin')?.data.length, 0);
  await writeFile(local, Buffer.alloc(65536, 65));
  await Promise.all([files.uploadFile(local, '/a.bin', false, 10), files.uploadFile(local, '/b.bin', false, 10)]);
  assert.deepEqual(fixture.nodes.get('/a.bin')?.data, fixture.nodes.get('/b.bin')?.data);
  fixture.nodes.set('/alias', { data: Buffer.from('/'), mode: 0o120777, uid: 1000, gid: 1000 });
  const aliases = await Promise.allSettled([files.writeFile('/alias/shared', 'first', false), files.writeFile('/shared', 'second', false)]);
  assert.equal(aliases[0]?.status, 'fulfilled');
  assert.equal(aliases[1]?.status, 'rejected');
  if (aliases[1]?.status === 'rejected') assert.equal(aliases[1].reason.code, 'atomic_replace_failed');
  assert.equal(fixture.nodes.get('/shared')?.data.toString(), 'first');
});

test('目录归档保留中文、空格、引号、长路径和空目录，支持 gzip 与只打包', { timeout: 15000 }, async (t) => {
  const directory = await scratch(t);
  const source = join(directory, 'source');
  await mkdir(join(source, 'empty'), { recursive: true });
  const name = "中文 空格'😀$.txt";
  await writeFile(join(source, name), '内容\n');
  const nested = '长'.repeat(40);
  await mkdir(join(source, nested));
  await writeFile(join(source, nested, 'file.txt'), 'nested');
  for (const compression of ['gzip', 'none'] as const) {
    const control = new TransferControl({}, 10);
    const archive = await createDirectoryArchive(source, compression, control).finally(() => control.close());
    const destination = join(directory, compression);
    await mkdir(destination);
    // Windows 内置 bsdtar 的 Unicode 崩溃也影响解包；Linux CI 仍用真实 GNU tar 验证互通。
    if (process.platform === 'win32') await extractTar({ file: archive.path, cwd: destination, strict: true });
    else nativeTar(['-xf', archive.path, '-C', destination]);
    assert.equal(await readFile(join(destination, name), 'utf8'), '内容\n');
    assert.equal(await readFile(join(destination, nested, 'file.txt'), 'utf8'), 'nested');
    assert.equal((await lstat(join(destination, 'empty'))).isDirectory(), true);
    assert.equal(archive.files, 2);
    assert.equal(archive.directories, 2);
    assert.equal(archive.sha256, createHash('sha256').update(await readFile(archive.path)).digest('hex'));
    assert.equal(dirname(archive.scratch), archive.parent);
    assert.equal(await realpath(archive.scratch), archive.scratch);
    await rm(archive.scratch, { recursive: true, force: true });
  }
  const parsed = uploadDirectorySchema.parse({ server: 's', localPath: source, remotePath: '/release' });
  assert.equal(parsed.background, true);
  assert.equal(parsed.replaceExisting, false);
  assert.equal(uploadDirectorySchema.safeParse({ server: 's', localPath: source, remotePath: '/' }).success, false);
  assert.equal(uploadFileSchema.safeParse({ server: 's', localPath: source, remotePath: '/f', concurrency: 65 }).success, false);
  await t.test('拒绝本地目录联接或符号链接', async (subtest) => {
    try { await symlink(join(source, 'empty'), join(source, 'junction'), process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { subtest.skip('当前 Windows 沙箱禁止创建目录联接'); return; }
      throw error;
    }
    const control = new TransferControl({}, 10);
    try { await assert.rejects(createDirectoryArchive(source, 'gzip', control), { code: 'unsupported_directory_entry' }); }
    finally { control.close(); }
  });
});

test('取消大型目录归档会停止流式写入并清理本次暂存目录', { timeout: 15000 }, async (t) => {
  const directory = await scratch(t);
  const source = join(directory, 'source');
  await mkdir(source);
  // 稀疏大文件无需把内容装进测试进程内存，也能让取消发生在实际归档期间。
  const handle = await import('node:fs/promises').then((fs) => fs.open(join(source, 'large.bin'), 'wx'));
  await handle.truncate(128 * 1024 * 1024);
  await handle.close();
  const parent = await realpath(tmpdir());
  const before = new Set(await readdir(parent));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const control = new TransferControl({ signal: controller.signal, onProgress: (progress) => {
    if (progress.stage === 'packing') timer = setTimeout(() => controller.abort(), 20);
  } }, 10);
  try { await assert.rejects(createDirectoryArchive(source, 'gzip', control), { code: 'transfer_cancelled' }); }
  finally { clearTimeout(timer); control.close(); }
  assert.deepEqual((await readdir(parent)).filter((name) => name.startsWith('rex-directory-') && !before.has(name)), []);
});

test('目录上传远端校验后发布，显式替换保留整目录备份，失败不改旧目标', { timeout: 20000 }, async (t) => {
  const directory = await scratch(t);
  const source = join(directory, 'source');
  await mkdir(source);
  await writeFile(join(source, 'a.txt'), 'new');
  let extractFailure = false;
  let publishFailure = false;
  const fixture = await startFixture({ onRename: (from, to) => publishFailure && from.endsWith('/content') && to === '/release' ? false : undefined, exec: async (command, nodes) => {
    if (command.startsWith('rm -rf -- ')) {
      for (const path of [...nodes.keys()]) if (path.includes('.upload-')) nodes.delete(path);
      return { exitCode: 0 };
    }
    if (extractFailure) return { exitCode: 42 };
    const [path, archive] = [...nodes].find(([path]) => path.endsWith('/payload.tar'))!;
    const digest = createHash('sha256').update(archive.data).digest('hex');
    assert.equal(command, extractionCommand(path, dirname(path).replaceAll('\\', '/') + '/content', digest));
    // 实际 tar 由本机执行；服务端壳只模拟验证后的文件落地，仍走真实 SSH/SFTP 传输和 rename。
    const payload = join(directory, 'received.tar');
    const extracted = join(directory, 'extracted-' + basename(dirname(path)));
    await writeFile(payload, archive.data); await mkdir(extracted);
    nativeTar(['-xf', payload, '-C', extracted]);
    const content = await readFile(join(extracted, 'a.txt'));
    nodes.set(dirname(path).replaceAll('\\', '/') + '/content/a.txt', { data: content, mode: 0o100644, uid: 1000, gid: 1000 });
    return { exitCode: 0 };
  } });
  const ssh = new SSHConnectionManager(fixture.config, silent);
  t.after(async () => { ssh.disconnect(); await fixture.close(); });
  const files = new RemoteFiles(ssh);
  const options = { compression: 'gzip' as const, replaceExisting: false };
  const first = await uploadDirectory(ssh, files, source, '/release', 15, options);
  assert.equal(first.success, true);
  assert.equal(fixture.nodes.get('/release/a.txt')?.data.toString(), 'new');
  await assert.rejects(uploadDirectory(ssh, files, source, '/release', 15, options), { code: 'remote_directory_exists' });
  await writeFile(join(source, 'a.txt'), 'second');
  let child: Promise<unknown> | undefined;
  const second = await uploadDirectory(ssh, files, source, '/release', 15, {
    ...options, replaceExisting: true,
    onProgress: (progress) => {
      if (progress.stage === 'packing' && !child) child = files.uploadFile(join(source, 'a.txt'), '/release/child.txt', false, 10);
    },
  });
  await child;
  assert.equal(fixture.nodes.get('/release/child.txt')?.data.toString(), 'second', '目录发布与子文件上传必须互斥');
  assert.equal(fixture.nodes.get(second.backupPath + '/a.txt')?.data.toString(), 'new');
  assert.equal(fixture.nodes.get('/release/a.txt')?.data.toString(), 'second');
  publishFailure = true;
  await assert.rejects(uploadDirectory(ssh, files, source, '/release', 15, { ...options, replaceExisting: true }), { code: 'directory_upload_failed' });
  assert.equal(fixture.nodes.get('/release/a.txt')?.data.toString(), 'second', '发布失败后应恢复整个旧目录');
  publishFailure = false;
  extractFailure = true;
  await assert.rejects(uploadDirectory(ssh, files, source, '/release', 15, { ...options, replaceExisting: true }), { code: 'archive_checksum_mismatch' });
  assert.equal(fixture.nodes.get('/release/a.txt')?.data.toString(), 'second');
  assert.equal([...fixture.nodes.keys()].some((path) => path.includes('.upload-')), false);
});

test('后台 MCP 上传返回任务 ID，可查询、失败续传和取消，无需长期占用工具调用', { timeout: 20000 }, async (t) => {
  const directory = await scratch(t);
  const source = join(directory, 'data.bin');
  await writeFile(source, Buffer.alloc(256 * 1024, 72));
  let fail = true;
  const fixture = await startFixture({ writeDelayMs: 5, onWrite: (_path, offset) => fail && offset >= 65536 ? false : undefined });
  const protector = { encrypt: async (value: string) => value, decrypt: async (value: string) => value };
  const pool = new ServerConnectionPool(silent, protector, () => ({ revision: 'test', document: { version: 1, servers: [{ alias: 'test', ...fixture.config, encryptedPassword: fixture.config.password }] } }));
  const catalog = createServer(pool, silent);
  const client = new Client({ name: 'transfer-tests', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await catalog.server.connect(remote); await client.connect(local);
  t.after(async () => { await catalog.transfers.close(); pool.disconnect(); await client.close(); await catalog.server.close(); await fixture.close(); });
  const launched = await client.callTool({ name: 'ssh_upload_file', arguments: { server: 'test', localPath: source, remotePath: '/job.bin', background: true, concurrency: 2 } });
  const id = (launched.structuredContent as { transferId: string }).transferId;
  assert.ok(id);
  const wait = async (state: string, transferId = id) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await client.callTool({ name: 'ssh_transfer_status', arguments: { transferId } });
      const status = result.structuredContent as Record<string, unknown>;
      if (status.state === state) return status;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail('后台任务没有进入预期状态');
  };
  assert.equal((await wait('failed')).canResume, true);
  fail = false;
  await client.callTool({ name: 'ssh_transfer_resume', arguments: { transferId: id } });
  assert.equal((await wait('completed')).canResume, false);
  assert.deepEqual(fixture.nodes.get('/job.bin')?.data, await readFile(source));
  const unknown = await client.callTool({ name: 'ssh_transfer_status', arguments: { transferId: '00000000-0000-4000-8000-000000000000' } });
  assert.equal(unknown.isError, true);
  const cancelled = await client.callTool({ name: 'ssh_upload_file', arguments: { server: 'test', localPath: source, remotePath: '/cancelled.bin', background: true } });
  const cancelledId = (cancelled.structuredContent as { transferId: string }).transferId;
  await client.callTool({ name: 'ssh_transfer_cancel', arguments: { transferId: cancelledId } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(catalog.transfers.status(cancelledId).state, 'cancelled');
  assert.equal(fixture.nodes.has('/cancelled.bin'), false);
  fail = true;
  const discarded = await client.callTool({ name: 'ssh_upload_file', arguments: { server: 'test', localPath: source, remotePath: '/discard.bin', background: true, concurrency: 2 } });
  const discardedId = (discarded.structuredContent as { transferId: string }).transferId;
  assert.equal((await wait('failed', discardedId)).canResume, true);
  await client.callTool({ name: 'ssh_transfer_cancel', arguments: { transferId: discardedId } });
  assert.equal([...fixture.nodes.keys()].some((path) => path.includes('.tmp-')), false);
  fail = false;
  const notifications: number[] = [];
  const inline = await client.callTool({ name: 'ssh_upload_file', arguments: { server: 'test', localPath: source, remotePath: '/inline.bin' } }, undefined, {
    onprogress: (progress) => notifications.push(progress.progress),
  });
  assert.equal(inline.isError, undefined);
  assert.ok(notifications.length > 0);
  assert.ok(notifications.every((value, index) => index === 0 || value >= notifications[index - 1]!));
});
