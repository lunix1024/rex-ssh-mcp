import { randomUUID } from 'node:crypto';
import { chmod, lstat, link, mkdir, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import { AppError, errorCode, fileError, localFileError } from '../errors.js';
import type { SSHConnectionManager } from '../ssh.js';
import { copyChunks, limitTransfers, serializeTarget, TransferControl, type TransferOptions } from '../transfers.js';

/** 续传信息仅由后台任务持有，绝不接受调用方传入任意远端临时路径。 */
export interface UploadCheckpoint {
  tempPath?: string;
  fingerprint?: string;
  target?: string;
  confirmed: number;
  publicationUncertain?: boolean;
}
export interface UploadOptions extends TransferOptions { checkpoint?: UploadCheckpoint }

export interface RemoteFileInfo {
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  permissions: string;
  modifyTime: string;
}

/** 将 ssh2 的回调 API 转换成 Promise，原始异常只在内部流转。 */
function request<T>(invoke: (done: (error: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => invoke((error, value) => error ? reject(error) : resolve(value)));
}
function complete(invoke: (done: (error?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => invoke((error) => error ? reject(error) : resolve()));
}

export function describeFile(attrs: Stats): RemoteFileInfo {
  return {
    type: attrs.isFile() ? 'file' : attrs.isDirectory() ? 'directory' : attrs.isSymbolicLink() ? 'symlink' : 'other',
    size: attrs.size,
    permissions: (attrs.mode & 0o7777).toString(8).padStart(4, '0'),
    modifyTime: new Date(attrs.mtime * 1000).toISOString(),
  };
}

/** UTF-8 文本检测：NUL 或大量异常控制字符通常意味着二进制文件。 */
export function decodeText(data: Buffer, truncated = false): string {
  const controls = data.reduce((count, byte) => count + Number(byte < 32 && ![9, 10, 13, 27].includes(byte)), 0);
  if (data.includes(0) || controls > Math.max(1, data.length * 0.01)) {
    throw new AppError('binary_file', 'This file contains binary content and is not suitable for read_file.');
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: truncated }); }
  catch { throw new AppError('unsupported_encoding', 'This file is binary or is not valid UTF-8 text and is not suitable for read_file.'); }
}

async function maybeStat(sftp: SFTPWrapper, path: string): Promise<Stats | undefined> {
  try { return await request<Stats>((done) => sftp.lstat(path, done)); }
  catch (error) { if (errorCode(error) === 2) return undefined; throw error; }
}

function requireRegular(attrs: Stats): void {
  if (!attrs.isFile()) throw new AppError('not_regular_file', 'The remote path must be a regular file. Symlinks cannot be replaced by write_file.');
}

function requireLocalRegular(attrs: Awaited<ReturnType<typeof lstat>>, path: string): void {
  if (!attrs.isFile()) throw new AppError('local_not_regular_file', `The local path must be a regular file: ${path}`);
}

export class RemoteFiles {
  constructor(private readonly ssh: SSHConnectionManager) {}

  async readFile(path: string, maxBytes: number) {
    try {
      return await this.ssh.withSftp(async (sftp) => {
        // 先 stat，避免主动打开设备或 FIFO；打开后再 fstat 验证真实句柄。
        requireRegular(await request<Stats>((done) => sftp.stat(path, done)));
        const handle = await request<Buffer>((done) => sftp.open(path, 'r', done));
        try {
          const attrs = await request<Stats>((done) => sftp.fstat(handle, done));
          requireRegular(attrs);
          // 多读一个字节判断截断，不信任可能过时的 stat.size，内存始终有上界。
          const data = Buffer.alloc(maxBytes + 1);
          let used = 0;
          while (used < data.length) {
            const bytes = await request<number>((done) => sftp.read(handle, data, used, Math.min(65536, data.length - used), used, (error, count) => done(error, count)));
            if (bytes === 0) break;
            used += bytes;
          }
          const truncated = used > maxBytes;
          const bytesRead = Math.min(used, maxBytes);
          return { path, content: decodeText(data.subarray(0, bytesRead), truncated), size: attrs.size, bytesRead, truncated };
        } finally { await complete((done) => sftp.close(handle, done)); }
      });
    } catch (error) { throw fileError(error, path); }
  }

  async listDir(path: string) {
    try {
      return await this.ssh.withSftp(async (sftp) => {
        // 用 opendir/readdir(handle) 逐批读取，避免超大目录在内存中无限累积。
        const handle = await request<Buffer>((done) => sftp.opendir(path, done));
        const entries: Array<RemoteFileInfo & { name: string }> = [];
        let truncated = false;
        try {
          for (;;) {
            const batch = await request<false | Array<{ filename: string; attrs: Stats }>>((done) => sftp.readdir(handle, done)).catch((error: unknown) => {
              // ssh2 在句柄读取到 EOF 时可能返回状态码 1，而不是 false。
              if (errorCode(error) === 1) return false as const;
              throw error;
            });
            if (batch === false || batch.length === 0) break;
            for (const entry of batch) {
              if (entry.filename === '.' || entry.filename === '..') continue;
              if (entries.length === 10000) { truncated = true; break; }
              entries.push({ name: entry.filename, ...describeFile(entry.attrs) });
            }
            if (truncated) break;
          }
        } finally { await complete((done) => sftp.close(handle, done)); }
        return { path, entries, truncated };
      });
    } catch (error) { throw fileError(error, path); }
  }

  async stat(path: string) {
    try {
      return await this.ssh.withSftp(async (sftp) => ({ path, ...describeFile(await request<Stats>((done) => sftp.lstat(path, done))) }));
    } catch (error) { throw fileError(error, path); }
  }

  writeFile(path: string, content: string, createBackup: boolean) {
    return this.writeQueued(path, async (canonical) => ({ ...await this.writeOnce(canonical, content, createBackup), path }));
  }

  uploadFile(localPath: string, remotePath: string, createBackup: boolean, timeout: number, options: UploadOptions = {}) {
    return this.writeQueued(remotePath, (canonical) => this.uploadOnce(localPath, canonical, createBackup, timeout, options), options.signal);
  }

  downloadFile(remotePath: string, localPath: string, overwrite: boolean, timeout: number, options: TransferOptions = {}) {
    return this.downloadQueued(remotePath, localPath, overwrite, timeout, options);
  }

  private async writeQueued<T>(path: string, operation: (canonical: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (path.endsWith('/') || ['.', '..'].includes(posix.basename(path))) throw new AppError('invalid_remote_path', 'The remote file path must name a file, not a directory.');
    // 只解析父目录，最后一段仍由 lstat 检查，不能把目标符号链接解析成可覆盖的普通文件。
    const host = this.ssh.transferIdentity(false);
    // 路径预检也占用主机名额，避免大量并发调用先打开过多 SFTP 子通道。
    const parent = await limitTransfers(host, () => this.ssh.withSftp((sftp) => request<string>((done) => sftp.realpath(posix.dirname(path), done)), 30, signal), signal).catch((error: unknown) => { throw fileError(error, path); });
    const canonical = posix.join(parent, posix.basename(path));
    return serializeTarget(`${host}\0${canonical}`, () => limitTransfers(host, () => operation(canonical), signal), signal);
  }

  private async downloadQueued(remotePath: string, localPath: string, overwrite: boolean, timeout: number, options: TransferOptions) {
    const directory = dirname(localPath);
    await mkdir(directory, { recursive: true }).catch((error: unknown) => { throw localFileError(error, directory); });
    const parent = await realpath(directory);
    const canonical = join(parent, basename(localPath));
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    return serializeTarget(`local\0${key}`, () => limitTransfers(this.ssh.transferIdentity(false), () => this.downloadOnce(remotePath, localPath, overwrite, timeout, options), options.signal), options.signal);
  }

  private async writeOnce(path: string, content: string, createBackup: boolean) {
    const buffer = Buffer.from(content, 'utf8');
    const result = await this.replaceRemoteFile(path, createBackup, 30, async (sftp, handle) => {
      await this.writeRemoteBuffer(sftp, handle, buffer);
      return buffer.length;
    });
    return { success: true, path: result.path, backupPath: result.backupPath };
  }

  private async uploadOnce(localPath: string, remotePath: string, createBackup: boolean, timeout: number, options: UploadOptions) {
    const control = new TransferControl(options, timeout);
    let source: FileHandle | undefined;
    try {
      control.check();
      const localAttrs = await lstat(localPath).catch((error: unknown) => { throw localFileError(error, localPath); });
      requireLocalRegular(localAttrs, localPath);
      source = await open(localPath, 'r').catch((error: unknown) => { throw localFileError(error, localPath); });
      const openedAttrs = await source.stat().catch((error: unknown) => { throw localFileError(error, localPath); });
      requireLocalRegular(openedAttrs, localPath);
      const fingerprint = JSON.stringify([localPath, openedAttrs.dev, openedAttrs.ino, openedAttrs.size, openedAttrs.mtimeMs, openedAttrs.ctimeMs]);
      const checkpoint = options.checkpoint;
      const targetIdentity = `${this.ssh.transferIdentity()}\0${remotePath}`;
      if (checkpoint?.tempPath && (checkpoint.fingerprint !== fingerprint || checkpoint.target !== targetIdentity)) {
        throw new AppError('source_changed', 'The upload source or target changed. Start a new upload instead of resuming.', { temporaryPath: checkpoint.tempPath });
      }
      if (checkpoint) { checkpoint.fingerprint = fingerprint; checkpoint.target = targetIdentity; }
      const result = await this.replaceRemoteFile(remotePath, createBackup, 0, async (sftp, handle) => {
        const start = checkpoint?.confirmed ?? 0;
        if (start > 0) {
          // 不盲信临时文件长度：逐字节验证已确认前缀，防止续传到被外部修改的文件。
          control.report('verifying', 0, start);
          const remote = Buffer.alloc(32768);
          const local = Buffer.alloc(32768);
          for (let position = 0; position < start;) {
            const length = Math.min(remote.length, start - position);
            const bytes = await control.wait(request<number>((done) => sftp.read(handle, remote, 0, length, position, (error, count) => done(error, count))));
            if (bytes <= 0) throw new AppError('resume_mismatch', 'The retained upload is incomplete. Start a new upload.');
            let used = 0;
            while (used < bytes) {
              const { bytesRead } = await control.wait(source!.read(local, used, bytes - used, position + used));
              if (bytesRead === 0) throw new AppError('source_changed', 'The upload source changed while verifying the retained prefix.');
              used += bytesRead;
            }
            if (!remote.subarray(0, bytes).equals(local.subarray(0, bytes))) throw new AppError('resume_mismatch', 'The retained upload differs from the source. Start a new upload.');
            position += bytes;
            control.report('verifying', position, start);
          }
        }
        // 乱序完成的块不能作为续传偏移；只推进连续确认前缀，集合最多受在途窗口约束。
        const completed: Array<{ start: number; end: number }> = [];
        await copyChunks(openedAttrs.size,
          async (buffer, offset, length, position) => (await source!.read(buffer, offset, length, position).catch((error: unknown) => { throw localFileError(error, localPath); })).bytesRead,
          (buffer, length, position) => complete((done) => sftp.write(handle, buffer, 0, length, position, done)),
          control, 'uploading', start, (position, length) => {
            if (!checkpoint) return;
            completed.push({ start: position, end: position + length });
            completed.sort((a, b) => a.start - b.start);
            // 合并相邻完成区间，避免一个慢块让后续已完成块的记录随文件大小无限增长。
            for (let index = completed.length - 1; index > 0; index--) {
              if (completed[index - 1]!.end === completed[index]!.start) {
                completed[index - 1]!.end = completed[index]!.end;
                completed.splice(index, 1);
              }
            }
            if (completed[0]?.start === checkpoint.confirmed) checkpoint.confirmed = completed.shift()!.end;
          });
        const after = await source!.stat();
        if (JSON.stringify([localPath, after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs]) !== fingerprint) throw new AppError('source_changed', 'The upload source changed during transfer. The target was not published.');
        const attrs = await request<Stats>((done) => sftp.fstat(handle, done));
        if (attrs.size !== openedAttrs.size) throw new AppError('transfer_size_mismatch', 'The remote temporary file size does not match the source.');
        return openedAttrs.size;
      }, control, checkpoint);
      control.report('completed', result.bytesTransferred, openedAttrs.size);
      return { success: true, localPath, remotePath, bytesTransferred: result.bytesTransferred, backupPath: result.backupPath };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw localFileError(error, localPath);
    } finally {
      await source?.close().catch(() => {});
      control.close();
    }
  }

  private async replaceRemoteFile(
    path: string,
    createBackup: boolean,
    timeout: number,
    writeContent: (sftp: SFTPWrapper, handle: Buffer) => Promise<number>,
    control?: TransferControl,
    checkpoint?: UploadCheckpoint,
  ) {
    let cleanupPath: string | undefined;
    let cleanupBackup: string | undefined;
    let completedBackup: string | null = null;
    try {
      return await this.ssh.withSftp(async (sftp) => {
        control?.check();
        const existing = await maybeStat(sftp, path);
        if (existing) requireRegular(existing);
        const tempPath = checkpoint?.tempPath ?? posix.join(posix.dirname(path), `.${posix.basename(path)}.tmp-${randomUUID()}`);
        let tempCreated = false;
        let backupPath: string | null = null;
        let bytesTransferred = 0;
        try {
          if (existing && createBackup) {
            backupPath = await this.backup(sftp, path, control, (temporary) => { cleanupBackup = temporary; });
            completedBackup = backupPath;
          }
          // wx 使用排他创建，防止覆盖同名文件或跟随预先放置的符号链接。
          if (checkpoint?.tempPath) requireRegular(await request<Stats>((done) => sftp.lstat(tempPath, done)));
          const handle = await request<Buffer>((done) => checkpoint?.tempPath ? sftp.open(tempPath, 'r+', done) : sftp.open(tempPath, 'wx', 0o600, done));
          tempCreated = true;
          cleanupPath = tempPath;
          if (checkpoint) checkpoint.tempPath = tempPath;
          try {
            requireRegular(await request<Stats>((done) => sftp.fstat(handle, done)));
            bytesTransferred = await writeContent(sftp, handle);
            control?.check();
            if (existing) {
              // 先恢复所有者，再恢复权限；chown 可能清除 setuid/setgid 位。
              await complete((done) => sftp.fsetstat(handle, { uid: existing.uid, gid: existing.gid }, done));
              await complete((done) => sftp.fsetstat(handle, { mode: existing.mode & 0o7777 }, done));
            }
          } finally { await complete((done) => sftp.close(handle, done)).catch((error: unknown) => { if (!control?.signal.aborted) throw error; }); }

          control?.report('publishing', bytesTransferred, bytesTransferred);
          control?.check();
          if (checkpoint) checkpoint.publicationUncertain = true;
          if (existing) {
            try { await complete((done) => sftp.ext_openssh_rename(tempPath, path, done)); }
            catch { throw new AppError('atomic_replace_failed', 'Unable to atomically replace the remote file. The original file was retained. The server must support posix-rename@openssh.com.'); }
          } else {
            // 标准 SFTP rename 不覆盖已存在目标，避免覆盖创建期间出现的新文件。
            await complete((done) => sftp.rename(tempPath, path, done));
          }
          tempCreated = false;
          cleanupPath = undefined;
          if (checkpoint) { delete checkpoint.tempPath; checkpoint.confirmed = 0; checkpoint.publicationUncertain = false; }
          return { path, backupPath, bytesTransferred };
        } catch (error) {
          const safe = fileError(error, path);
          throw new AppError(safe.code, safe.message, { ...safe.details, backupPath });
        } finally {
          // 只删除本次排他创建的临时文件；清理失败不覆盖真正的业务错误。
          if (tempCreated && !checkpoint && !control?.signal.aborted) {
            await complete((done) => sftp.unlink(tempPath, done)).then(() => { cleanupPath = undefined; }, () => {});
          }
        }
      }, timeout, control?.signal);
    } catch (error) {
      const safe = fileError(error, path);
      if (completedBackup) safe.details.backupPath = completedBackup;
      if (cleanupBackup && !await this.removeTemporaryFile(cleanupBackup)) Object.assign(safe.details, { incompleteBackupPath: cleanupBackup, cleanupPending: true });
      // 原子提交的确认可能因断线丢失，标记结果不确定，禁止自动把原目标再覆盖一次。
      if (cleanupPath && (!checkpoint || safe.code === 'transfer_cancelled' || safe.code === 'source_changed')) {
        const cleaned = await this.removeTemporaryFile(cleanupPath);
        if (cleaned && checkpoint) { delete checkpoint.tempPath; checkpoint.confirmed = 0; }
        if (!cleaned) throw new AppError(safe.code, safe.message, { ...safe.details, temporaryPath: cleanupPath, cleanupPending: true });
      }
      throw new AppError(safe.code, safe.message, { ...safe.details, ...(checkpoint?.tempPath ? { temporaryPath: checkpoint.tempPath, confirmedBytes: checkpoint.confirmed } : {}) });
    }
  }

  private async writeRemoteBuffer(sftp: SFTPWrapper, handle: Buffer, buffer: Buffer): Promise<void> {
    for (let offset = 0; offset < buffer.length; offset += 65536) {
      const length = Math.min(65536, buffer.length - offset);
      await complete((done) => sftp.write(handle, buffer, offset, length, offset, done));
    }
  }

  private async downloadOnce(remotePath: string, localPath: string, overwrite: boolean, timeout: number, options: TransferOptions) {
    const control = new TransferControl(options, timeout);
    try { return await this.downloadControlled(remotePath, localPath, overwrite, control); }
    finally { control.close(); }
  }

  private async downloadControlled(remotePath: string, localPath: string, overwrite: boolean, control: TransferControl) {
    control.check();
    const localDirectory = dirname(localPath);
    await mkdir(localDirectory, { recursive: true }).catch((error: unknown) => { throw localFileError(error, localDirectory); });
    const existing = await lstat(localPath).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw localFileError(error, localPath);
    });
    if (existing) {
      requireLocalRegular(existing, localPath);
      if (!overwrite) throw new AppError('local_file_exists', `Local path already exists: ${localPath}`);
    }

    const tempPath = join(localDirectory, `.${basename(localPath)}.tmp-${randomUUID()}`);
    let target: FileHandle | undefined;
    let tempCreated = false;
    try {
      target = await open(tempPath, 'wx', 0o600).catch((error: unknown) => { throw localFileError(error, tempPath); });
      tempCreated = true;
      const transfer = await this.ssh.withSftp(async (sftp) => {
        requireRegular(await request<Stats>((done) => sftp.stat(remotePath, done)));
        const remoteHandle = await request<Buffer>((done) => sftp.open(remotePath, 'r', done));
        try {
          const attrs = await request<Stats>((done) => sftp.fstat(remoteHandle, done));
          requireRegular(attrs);
          const bytesTransferred = await copyChunks(attrs.size,
            (buffer, offset, length, position) => request<number>((done) => sftp.read(remoteHandle, buffer, offset, length, position, (error, count) => done(error, count))),
            async (buffer, bytesRead, position) => {
              let written = 0;
              while (written < bytesRead) {
                control.check();
                const result = await target!.write(buffer, written, bytesRead - written, position + written)
                  .catch((error: unknown) => { throw localFileError(error, tempPath); });
                written += result.bytesWritten;
                if (result.bytesWritten === 0) throw new AppError('local_write_failed', 'The local destination stopped accepting data.');
              }
            }, control, 'downloading');
          const after = await request<Stats>((done) => sftp.fstat(remoteHandle, done));
          if (after.size !== attrs.size || after.mtime !== attrs.mtime) throw new AppError('source_changed', 'The remote source changed during transfer. The local target was not published.');
          return { size: attrs.size, bytesTransferred };
        } finally {
          await complete((done) => sftp.close(remoteHandle, done));
        }
      }, 0, control.signal).catch((error: unknown) => { throw fileError(error, remotePath); });

      // Windows 在仍持有文件句柄时不能可靠地重命名，因此先关闭并清空引用。
      await target.close().catch((error: unknown) => { throw localFileError(error, tempPath); });
      target = undefined;
      control.report('publishing', transfer.bytesTransferred, transfer.size);
      control.check();
      if (existing) {
        // 覆盖现有文件时沿用其权限位，避免下载后悄悄改变本机访问权限。
        await chmod(tempPath, existing.mode & 0o7777).catch((error: unknown) => { throw localFileError(error, tempPath); });
        control.check();
        await rename(tempPath, localPath).catch((error: unknown) => { throw localFileError(error, localPath); });
        tempCreated = false;
      } else {
        // 硬链接以排他方式发布新文件：若检查后目标被其它进程创建，不会意外覆盖它。
        await link(tempPath, localPath).catch((error: unknown) => { throw localFileError(error, localPath); });
        await unlink(tempPath).catch((error: unknown) => { throw localFileError(error, tempPath); });
        tempCreated = false;
      }
      control.report('completed', transfer.bytesTransferred, transfer.size);
      return { success: true, remotePath, localPath, size: transfer.size, bytesTransferred: transfer.bytesTransferred, overwritten: Boolean(existing) };
    } finally {
      await target?.close().catch(() => {});
      if (tempCreated) await unlink(tempPath).catch(() => {});
    }
  }

  /** 超时会关闭原通道，所以必须用独立、短时限通道清理本次创建的文件。 */
  async removeTemporaryFile(path: string): Promise<boolean> {
    try { await this.ssh.withSftp((sftp) => complete((done) => sftp.unlink(path, done)), 5, AbortSignal.timeout(5000)); return true; }
    catch (error) { return errorCode(error) === 2; }
  }

  private async backup(sftp: SFTPWrapper, path: string, control?: TransferControl, temporary?: (path: string | undefined) => void): Promise<string> {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    let backupPath = `${path}.bak-${stamp}`;
    // 同一秒内重复保存时添加随机后缀，永远不覆盖之前的备份。
    if (await maybeStat(sftp, backupPath)) backupPath += `-${randomUUID()}`;
    const source = await request<Buffer>((done) => sftp.open(path, 'r', done));
    let created = false;
    try {
      const initial = await request<Stats>((done) => sftp.fstat(source, done));
      requireRegular(initial);
      const target = await request<Buffer>((done) => sftp.open(backupPath, 'wx', 0o600, done));
      created = true;
      temporary?.(backupPath);
      try {
        control?.report('backup', 0, initial.size);
        // 支持 copy-data 时在服务器内部复制，不再把旧文件读回本机再上传。
        let copied = false;
        if (typeof sftp.ext_copy_data === 'function') {
          try { await complete((done) => sftp.ext_copy_data(source, 0, initial.size, target, 0, done)); copied = true; }
          catch (error) {
            // 仅扩展不支持时回退；权限、磁盘或连接错误不能悄悄重试复制。
            if (errorCode(error) !== 8 && !(error instanceof Error && error.message === 'Server does not support this extended request')) throw error;
          }
        }
        // 文本写入沿用顺序复制；文件上传使用有界并发，且共享取消与空闲检测。
        if (!copied && control) {
          await copyChunks(initial.size,
            (buffer, offset, length, position) => request<number>((done) => sftp.read(source, buffer, offset, length, position, (error, count) => done(error, count))),
            (buffer, length, position) => complete((done) => sftp.write(target, buffer, 0, length, position, done)), control, 'backup');
        }
        if (!copied && !control) {
          const buffer = Buffer.alloc(65536);
          let offset = 0;
          for (;;) {
            const bytes = await request<number>((done) => sftp.read(source, buffer, 0, buffer.length, offset, (error, count) => done(error, count)));
            if (bytes === 0) break;
            await complete((done) => sftp.write(target, buffer, 0, bytes, offset, done));
            offset += bytes;
          }
        }
        const after = await request<Stats>((done) => sftp.fstat(source, done));
        const targetAttrs = await request<Stats>((done) => sftp.fstat(target, done));
        if (after.size !== initial.size || after.mtime !== initial.mtime || targetAttrs.size !== initial.size) throw new AppError('source_changed', 'The existing remote file changed while its backup was created.');
      } finally { await complete((done) => sftp.close(target, done)); }
      temporary?.(undefined);
      return backupPath;
    } catch (error) {
      if (created) await complete((done) => sftp.unlink(backupPath, done)).then(() => temporary?.(undefined), () => {});
      throw error;
    } finally { await complete((done) => sftp.close(source, done)); }
  }
}
