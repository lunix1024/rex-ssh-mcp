import { isAbsolute } from 'node:path';
import { z } from 'zod';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
// 远端路径采用 Linux POSIX 语义；禁止 NUL，保留空格、单引号和换行等合法字符。
const remotePath = z.string().min(1).max(4096).refine((value) => !value.includes('\0'), 'Remote path must not contain NUL.');
// MCP 进程的工作目录由客户端决定，本机路径必须使用绝对路径以免文件落到意外位置。
const localPath = z.string().min(1).max(32768)
  .refine((value) => !value.includes('\0'), 'Local path must not contain NUL.')
  .refine((value) => isAbsolute(value), 'Local path must be absolute.');
const transferTimeout = z.number().int().min(0).max(86400).default(300)
  .describe('Total transfer timeout in seconds, default 300; 0 disables the total deadline. Use background=true for large files.');
const transferSettings = {
  concurrency: z.number().int().min(1).max(64).default(16).describe('Maximum in-flight 32 KiB chunks per file, default 16.'),
  idleTimeout: z.number().int().min(1).max(3600).default(60).describe('Fail after this many seconds without completed transfer I/O, default 60.'),
  background: z.boolean().default(false).describe('Return a transferId immediately; poll ssh_transfer_status. Recommended for large files.'),
};
const server = z.string().trim().min(1).max(64)
  .describe('Exact configured server alias returned by ssh_list_servers.');
export const execSchema = z.object({
  server,
  command: z.string().trim().min(1).max(65536).refine((value) => !value.includes('\0'), 'Command must not contain NUL.'),
  timeout: z.number().int().min(1).max(300).default(30).describe('Command timeout in seconds (1–300), default 30.'),
}).strict();
export const readFileSchema = z.object({
  server,
  path: remotePath,
  maxBytes: z.number().int().min(1).max(MAX_FILE_BYTES).default(1024 * 1024),
}).strict();
export const writeFileSchema = z.object({
  server,
  path: remotePath,
  content: z.string().max(MAX_FILE_BYTES).refine((value) => Buffer.byteLength(value, 'utf8') <= MAX_FILE_BYTES, 'UTF-8 content must not exceed 5 MiB.'),
  createBackup: z.boolean().default(true),
}).strict();
export const pathSchema = z.object({ server, path: remotePath }).strict();
export const tailFileSchema = z.object({
  server,
  path: remotePath,
  lines: z.number().int().min(1).max(5000).default(100),
}).strict();
export const uploadFileSchema = z.object({
  server,
  localPath,
  remotePath,
  createBackup: z.boolean().default(true),
  timeout: transferTimeout,
  ...transferSettings,
}).strict();
export const downloadFileSchema = z.object({
  server,
  remotePath,
  localPath,
  overwrite: z.boolean().default(false),
  timeout: transferTimeout,
  ...transferSettings,
}).strict();
export const uploadDirectorySchema = z.object({
  server,
  localPath,
  remotePath: remotePath.refine((value) => value.startsWith('/') && value.replace(/\/+$/, '') !== '', 'The remote directory must be absolute and cannot be root.'),
  compression: z.enum(['gzip', 'none']).default('gzip'),
  replaceExisting: z.boolean().default(false).describe('Retain an existing directory as a backup, then replace it. Directory replacement has a brief rename gap; it does not merge.'),
  timeout: transferTimeout.default(3600),
  ...transferSettings,
  background: z.boolean().default(true),
}).strict();
export const transferIdSchema = z.object({ transferId: z.string().uuid() }).strict();
export const reconnectSchema = z.object({ server }).strict();
export const listServersSchema = z.object({
  query: z.string().trim().min(1).max(253).optional()
    .describe('Optional alias, host/IP fragment, or username used to filter configured servers.'),
}).strict();
