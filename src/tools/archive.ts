import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdtemp, open, opendir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import type { SFTPWrapper, Stats } from 'ssh2';
import { AppError, errorCode, localFileError } from '../errors.js';
import { shellEscape } from '../safety.js';
import type { SSHConnectionManager } from '../ssh.js';
import { limitTransfers, serializeTarget, TransferControl, type TransferOptions } from '../transfers.js';
import type { RemoteFiles } from './files.js';
import { BoundedOutput } from '../output.js';

interface Archive {
  path: string;
  scratch: string;
  parent: string;
  files: number;
  directories: number;
  sourceBytes: number;
  rootMode: number;
  sha256: string;
  archiveBytes: number;
}
export interface DirectoryUploadOptions extends TransferOptions {
  compression: 'gzip' | 'none';
  replaceExisting: boolean;
}

function complete(invoke: (done: (error?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => invoke((error) => error ? reject(error) : resolve()));
}
function request<T>(invoke: (done: (error: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => invoke((error, value) => error ? reject(error) : resolve(value)));
}
async function maybeStat(sftp: SFTPWrapper, path: string): Promise<Stats | undefined> {
  try { return await request<Stats>((done) => sftp.lstat(path, done)); }
  catch (error) { if (errorCode(error) === 2) return undefined; throw error; }
}

/** 只允许删除 mkdtemp 创建的绝对路径，并再次检查真实路径，避免跟随意外联接点。 */
async function removeScratch(scratch: string, parent: string): Promise<void> {
  if (dirname(scratch) !== parent || !basename(scratch).startsWith('rex-directory-') || await realpath(scratch) !== scratch) {
    throw new AppError('archive_cleanup_failed', 'The local archive scratch directory failed its cleanup path check.');
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/** 原生 tar 使用参数数组启动，源目录作为 -C 参数传入，文件名不经过 PowerShell 或 shell。 */
async function pack(args: string[], control: TransferControl): Promise<void> {
  control.check();
  await new Promise<void>((resolve, reject) => {
    const stderr = new BoundedOutput(8192);
    const child = spawn('tar', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TAR_OPTIONS: '' } });
    child.stderr.on('data', (chunk: Buffer) => stderr.append(chunk));
    const cancelled = () => { child.kill(); };
    control.signal.addEventListener('abort', cancelled, { once: true });
    child.once('error', (error) => {
      control.signal.removeEventListener('abort', cancelled);
      reject(errorCode(error) === 'ENOENT'
        ? new AppError('archive_tool_unavailable', 'Directory upload requires a local tar executable on PATH.')
        : new AppError('archive_creation_failed', 'Unable to start the local archive process.'));
    });
    child.once('close', (code) => {
      control.signal.removeEventListener('abort', cancelled);
      if (control.signal.aborted) reject(control.signal.reason);
      else if (code !== 0) {
        const failure = new AppError('archive_creation_failed', 'Local archiving failed. The source may have changed during packing.');
        // 第三方诊断仅作为内部 cause 保留，不进入 details；MCP 返回仍只含经过审核的固定消息。
        Object.defineProperty(failure, 'cause', { value: new Error(stderr.text()) });
        reject(failure);
      }
      else resolve();
    });
    if (control.signal.aborted) cancelled();
  });
}

/**
 * 源元数据落到临时文件，目录再大也不把所有路径或文件内容装进内存。
 * 拒绝符号链接、联接点和特殊文件；归档前后逐项核对元数据，避免发布混合版本。
 */
export async function createDirectoryArchive(localDirectory: string, compression: 'gzip' | 'none', control: TransferControl): Promise<Archive> {
  const rootAttrs = await lstat(localDirectory).catch((error: unknown) => { throw localFileError(error, localDirectory); });
  if (!rootAttrs.isDirectory() || rootAttrs.isSymbolicLink()) throw new AppError('local_not_directory', 'The local source must be a directory, not a symlink.');
  const sourceRoot = await realpath(localDirectory);
  const parent = await realpath(tmpdir());
  const scratch = await mkdtemp(join(parent, 'rex-directory-'));
  const archivePath = join(scratch, compression === 'gzip' ? 'payload.tar.gz' : 'payload.tar');
  let files = 0;
  let directories = 0;
  let sourceBytes = 0;
  const signature = (attrs: Awaited<ReturnType<typeof lstat>>) => [attrs.dev, attrs.ino, attrs.mode, attrs.size, attrs.mtimeMs, attrs.ctimeMs];
  try {
    await chmod(scratch, 0o700);
    const within = relative(sourceRoot, scratch);
    if (within === '' || (!isAbsolute(within) && within !== '..' && !within.startsWith('..' + sep))) throw new AppError('archive_temp_inside_source', 'The archive temporary directory is inside the source. Choose a narrower source directory or configure TEMP outside it.');
    control.report('packing');
    const metadata = await open(join(scratch, 'metadata'), 'wx', 0o600);
    try {
      const visit = async (absolute: string): Promise<void> => {
        control.check();
        if (absolute === scratch) return;
        const attrs = await lstat(absolute);
        if (attrs.isSymbolicLink() || (!attrs.isDirectory() && !attrs.isFile())) throw new AppError('unsupported_directory_entry', 'Directory upload accepts regular files and directories only. Symlinks and special files are refused.');
        await metadata.writeFile(JSON.stringify({ path: absolute, signature: signature(attrs) }) + '\n', 'utf8');
        if (attrs.isFile()) { files++; sourceBytes += attrs.size; return; }
        directories++;
        const entries = await opendir(absolute);
        for await (const entry of entries) await visit(join(absolute, entry.name));
      };
      await visit(sourceRoot);
    } finally { await metadata.close(); }
    await limitTransfers('local-archive-processes', () => pack([
      compression === 'gzip' ? '-czf' : '-cf', archivePath,
      // 使用 Windows bsdtar 和 GNU tar 都支持的常规递归调用，避免各版本清单参数差异。
      // 元数据包含全部目录，打包期间新增、删除、替换条目也会在后续复核中被发现。
      '--format=pax', '-C', sourceRoot, '.',
    ], control), control.signal);
    const lines = createInterface({ input: createReadStream(join(scratch, 'metadata')), crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        control.check();
        const record = JSON.parse(line) as { path: string; signature: unknown[] };
        if (JSON.stringify(signature(await lstat(record.path))) !== JSON.stringify(record.signature)) throw new AppError('source_changed', 'The directory source changed during packing. Nothing was uploaded.');
      }
    } finally { lines.close(); }
    const hash = createHash('sha256');
    const stream = createReadStream(archivePath, { signal: control.signal });
    for await (const chunk of stream) { control.check(); hash.update(chunk); }
    const attrs = await lstat(archivePath);
    return { path: archivePath, scratch, parent, files, directories: directories - 1, sourceBytes, rootMode: rootAttrs.mode & 0o755, sha256: hash.digest('hex'), archiveBytes: attrs.size };
  } catch (error) {
    await removeScratch(scratch, parent);
    if (control.signal.aborted) throw control.signal.reason;
    if (error instanceof AppError) throw error;
    throw localFileError(error, localDirectory);
  }
}

/** 固定脚本只把路径作为位置参数，路径中的引号、空格、换行和 $ 均不会成为 shell 代码。 */
export function extractionCommand(archive: string, content: string, sha256: string): string {
  const script = 'set -eu\numask 022\nactual=$(sha256sum -- "$1")\nactual=${actual%% *}\n[ "$actual" = "$3" ] || exit 42\ntar --extract --file="$1" --directory="$2" --no-same-owner --no-same-permissions --keep-old-files';
  return `sh -c ${shellEscape(script)} -- ${shellEscape(archive)} ${shellEscape(content)} ${shellEscape(sha256)}`;
}

/** 目录替换必须显式开启：先保存整个旧目录，再发布新目录；不隐式合并或删除旧内容。 */
export async function uploadDirectory(ssh: SSHConnectionManager, files: RemoteFiles, localDirectory: string, remoteDirectory: string, timeout: number, options: DirectoryUploadOptions) {
  const control = new TransferControl(options, timeout);
  let archive: Archive | undefined;
  let workingRoot: string | undefined;
  let backupPath: string | null = null;
  let published = false;
  let publishing = false;
  let outcome: Record<string, unknown> | undefined;
  let failure: AppError | undefined;
  try {
    const host = ssh.transferIdentity(false);
    const parent = await limitTransfers(host, () => ssh.withSftp((sftp) => request<string>((done) => sftp.realpath(posix.dirname(remoteDirectory), done)), 30, control.signal), control.signal);
    const target = posix.join(parent, posix.basename(remoteDirectory));
    if (target === '/' || ['.', '..'].includes(posix.basename(remoteDirectory))) throw new AppError('invalid_remote_directory', 'The remote target must name a directory below an existing parent.');
    return await serializeTarget(`${ssh.transferIdentity(false)}\0${target}`, async () => {
      const original = await limitTransfers(host, () => ssh.withSftp((sftp) => maybeStat(sftp, target), 30, control.signal), control.signal);
      if (original && (!original.isDirectory() || original.isSymbolicLink())) throw new AppError('not_directory', 'The existing remote target must be a directory, not a symlink.');
      if (original && !options.replaceExisting) throw new AppError('remote_directory_exists', 'The remote directory exists. Use replaceExisting=true to retain it as a backup and replace it.');
      archive = await createDirectoryArchive(localDirectory, options.compression, control);
      const root = posix.join(parent, `.${posix.basename(target)}.upload-${randomUUID()}`);
      await ssh.withSftp(async (sftp) => {
        await complete((done) => sftp.mkdir(root, { mode: 0o700 }, done));
        workingRoot = root;
        await complete((done) => sftp.mkdir(posix.join(root, 'content'), { mode: 0o700 }, done));
      }, 30, control.signal);
      const remoteArchive = posix.join(root, 'payload.tar');
      await files.uploadFile(archive.path, remoteArchive, false, 0, {
        concurrency: options.concurrency, idleTimeout: options.idleTimeout, signal: control.signal,
        onProgress: (progress) => control.report(progress.stage === 'completed' ? 'extracting' : progress.stage, progress.bytesTransferred, progress.totalBytes),
      });
      control.report('extracting', archive.archiveBytes, archive.archiveBytes);
      const result = await ssh.exec(extractionCommand(remoteArchive, posix.join(root, 'content'), archive.sha256), 0, control.signal);
      if (result.exitCode !== 0) throw new AppError(result.exitCode === 42 ? 'archive_checksum_mismatch' : 'archive_extraction_failed', 'Remote archive verification or extraction failed. The target directory was not replaced. The remote server requires tar and sha256sum.');
      control.report('publishing', archive.archiveBytes, archive.archiveBytes);
      try {
        await ssh.withSftp(async (sftp) => {
          const current = await maybeStat(sftp, target);
          if (Boolean(current) !== Boolean(original) || (current && original && (!current.isDirectory() || current.isSymbolicLink() || current.mtime !== original.mtime))) throw new AppError('target_changed', 'The remote target changed while the archive was being prepared.');
          await complete((done) => sftp.chmod(posix.join(root, 'content'), archive!.rootMode, done));
          control.check();
          if (original) {
            backupPath = `${target}.bak-${randomUUID()}`;
            await complete((done) => sftp.rename(target, backupPath!, done));
          }
          control.check();
          publishing = true;
          await complete((done) => sftp.rename(posix.join(root, 'content'), target, done));
          published = true;
        }, 30, control.signal);
      } catch (error) {
        // 在外层等待回滚完成：即使备份 rename 的确认因断线丢失，也尝试恢复旧目录。
        // 标准 rename 不覆盖已有目标，因此不会覆盖一个其实已经发布成功的新目录。
        if (backupPath) await ssh.withSftp((cleanup) => complete((done) => cleanup.rename(backupPath!, target, done)), 5, AbortSignal.timeout(5000)).then(() => { backupPath = null; }, () => {});
        throw error;
      }
      control.report('completed', archive.archiveBytes, archive.archiveBytes);
      const uploaded = { success: true, localPath: localDirectory, remotePath: target, compression: options.compression, files: archive.files, directories: archive.directories, sourceBytes: archive.sourceBytes, bytesTransferred: archive.archiveBytes, sha256: archive.sha256, backupPath };
      outcome = uploaded;
      return uploaded;
    }, control.signal, true);
  } catch (error) {
    const safe = control.signal.aborted ? control.signal.reason : error instanceof AppError ? error : new AppError('directory_upload_failed', 'Unable to complete the directory upload.');
    failure = new AppError(safe.code, safe.message, { ...safe.details, backupPath, published, publicationUncertain: publishing && !published });
    throw failure;
  } finally {
    control.close();
    if (workingRoot) {
      // 远端仅清理本次 mkdir 成功创建的随机私有目录；从不递归删除用户指定的目标或备份。
      const result = await ssh.exec(`rm -rf -- ${shellEscape(workingRoot)}`, 5, AbortSignal.timeout(5000)).catch(() => undefined);
      if (result?.exitCode !== 0) Object.assign(outcome ?? failure?.details ?? {}, { cleanupPending: true, temporaryDirectory: workingRoot });
    }
    // 发布已经成功时，临时目录清理失败只附加警告；不能让调用方误以为目标没有更新。
    if (archive) await removeScratch(archive.scratch, archive.parent).catch(() => { Object.assign(outcome ?? failure?.details ?? {}, { localCleanupPending: true, localTemporaryDirectory: archive!.scratch }); });
  }
}
