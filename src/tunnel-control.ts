import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { WindowsDpapiProtector, type SecretProtector } from './dpapi.js';
import { AppError, errorCode } from './errors.js';
import { DATA_DIRECTORY } from './paths.js';
import { tunnelListSchema, type TunnelOpenInput } from './tunnel-config.js';
import { TunnelManager } from './tunnels.js';

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CONTROL_TIMEOUT_MS = 60_000;
const runtimeSchema = z.object({ version: z.literal(1), encryptedToken: z.string().min(1).max(8192) }).strict();
const requestSchema = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/), operation: z.enum(['list', 'open', 'close']), args: z.unknown() }).strict();

/** Windows 使用命名管道，Unix 测试环境使用用户作用域的 socket；哈希避免目录中字符进入管道名。 */
export function tunnelControlEndpoint(dataDirectory: string): string {
  const directory = resolve(dataDirectory);
  const identity = process.platform === 'win32' ? directory.toLocaleLowerCase('en-US') : directory;
  const digest = createHash('sha256').update(`${homedir()}\0${identity}`).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? `\\\\.\\pipe\\rex-web-${digest}` : join(tmpdir(), `rex-web-${digest}.sock`);
}

/**
 * Windows 控制令牌使用 CurrentUser DPAPI，磁盘上不保存明文 bearer token。
 * Unix 仅为跨平台测试及只读页面提供兼容路径，令牌文件和 socket 都限制为当前用户访问。
 */
class ControlProtector implements SecretProtector {
  private readonly windows = new WindowsDpapiProtector();
  async encrypt(value: string): Promise<string> { return process.platform === 'win32' ? this.windows.encrypt(value) : `local:v1:${value}`; }
  async decrypt(value: string): Promise<string> {
    if (process.platform === 'win32') return this.windows.decrypt(value);
    if (!/^local:v1:[a-f0-9]{64}$/.test(value)) throw new AppError('web_control_unavailable', '本机隧道控制凭据无效，请重新启动 rex web。');
    return value.slice('local:v1:'.length);
  }
}

/**
 * 管道本身占据单实例锁；只有成功绑定后才发布凭据，因此第二个 rex web 不能覆盖第一个的状态。
 * 浏览器不接触此令牌，IPC 也不提供退出 Web 或读取服务器密码的操作。
 */
export async function startTunnelControl(manager: TunnelManager, dataDirectory: string, protector: SecretProtector = new ControlProtector()) {
  const token = randomBytes(32).toString('hex');
  const endpoint = tunnelControlEndpoint(dataDirectory);
  const runtimePath = join(dataDirectory, 'web-runtime.json');
  const sockets = new Set<Socket>();
  let ready = false;
  let published = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(CONTROL_TIMEOUT_MS, () => socket.destroy());
    let size = 0;
    let buffer = '';
    let received = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (received) return;
      size += Buffer.byteLength(chunk);
      if (size > MAX_REQUEST_BYTES) { socket.destroy(); return; }
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      received = true;
      void (async () => {
        try {
          const request = requestSchema.safeParse(JSON.parse(buffer.slice(0, end)) as unknown);
          if (!ready || !request.success) throw new AppError('invalid_control_request', '本机隧道控制请求无效。');
          const provided = Buffer.from(request.data.token);
          const expected = Buffer.from(token);
          if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) throw new AppError('control_authentication_failed', '本机隧道控制认证失败，请重新启动 rex web。');
          const { operation, args } = request.data;
          let result: unknown;
          if (operation === 'open') result = await manager.open(args);
          else if (operation === 'close') result = manager.close(args);
          else {
            const input = tunnelListSchema.safeParse(args);
            if (!input.success) throw new AppError('invalid_tunnel_input', '查询隧道参数无效。');
            result = manager.list(input.data.server);
          }
          if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: true, result })}\n`);
        } catch (error) {
          const safe = error instanceof AppError ? error : new AppError('tunnel_control_failed', '无法完成隧道管理操作。');
          if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: false, error: { code: safe.code, message: safe.message } })}\n`);
        }
      })();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: unknown) => { server.off('listening', done); reject(error); };
      const done = () => { server.off('error', failed); resolve(); };
      server.once('error', failed).once('listening', done).listen(endpoint);
    });
  } catch (error) {
    throw new AppError(errorCode(error) === 'EADDRINUSE' ? 'web_already_running' : 'web_control_unavailable',
      errorCode(error) === 'EADDRINUSE' ? '此数据目录已有 rex web 正在运行，请使用原管理窗口。' : '无法启动本机隧道控制接口。');
  }
  // 长期保留 error 监听，底层迟到错误不得成为未处理异常。
  server.on('error', () => { ready = false; });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    ready = false;
    for (const socket of sockets) socket.destroy();
    // 凭据必须在释放单实例管道之前删除，防止误删紧接着启动的新实例发布的文件。
    if (published) {
      try { unlinkSync(runtimePath); } catch { /* 强制退出可能留下旧文件，下一次启动会覆盖；连接失败不会把旧文件当作存活证据。 */ }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  })();
  try {
    if (process.platform !== 'win32') chmodSync(endpoint, 0o600);
    const encryptedToken = await protector.encrypt(token);
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    const temporary = `${runtimePath}.tmp-${randomBytes(8).toString('hex')}`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ version: 1, encryptedToken })}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(temporary, runtimePath);
    } finally { try { unlinkSync(temporary); } catch { /* 已重命名或尚未创建。 */ } }
    published = true;
    ready = true;
    return { close };
  } catch {
    await close();
    throw new AppError('web_control_unavailable', '无法发布本机隧道控制凭据，请检查数据目录及当前用户的加密能力。');
  }
}

/** MCP 只持有短生命周期控制连接；隧道及 SSH 连接始终属于 rex web。 */
export class TunnelControlClient {
  constructor(private readonly dataDirectory = DATA_DIRECTORY, private readonly protector: SecretProtector = new ControlProtector()) {}

  list(args: { server?: string } = {}): Promise<unknown> { return this.call('list', args); }
  open(args: TunnelOpenInput): Promise<unknown> { return this.call('open', args); }
  close(args: { tunnelId: string }): Promise<unknown> { return this.call('close', args); }

  private async call(operation: string, args: unknown): Promise<unknown> {
    let token: string;
    try {
      const runtime = runtimeSchema.parse(JSON.parse(readFileSync(join(this.dataDirectory, 'web-runtime.json'), 'utf8')) as unknown);
      token = await this.protector.decrypt(runtime.encryptedToken);
      if (!/^[a-f0-9]{64}$/.test(token)) throw new Error();
    } catch { throw new AppError('web_not_running', '请先运行 rex web。隧道由该终端进程持有，关闭终端会停止全部隧道。'); }
    return new Promise((resolve, reject) => {
      const socket = createConnection(tunnelControlEndpoint(this.dataDirectory));
      let complete = false;
      let size = 0;
      let buffer = '';
      const finish = (error?: AppError, value?: unknown) => {
        if (complete) return;
        complete = true;
        socket.destroy();
        if (error) reject(error); else resolve(value);
      };
      socket.setTimeout(CONTROL_TIMEOUT_MS, () => finish(new AppError('tunnel_control_timeout', '隧道管理请求超时，请在 rex web 中检查实际状态。')));
      socket.on('error', () => finish(new AppError('web_not_running', '无法连接 rex web，请先启动管理终端。')));
      socket.once('close', () => { if (!complete) finish(new AppError('web_not_running', 'rex web 已退出，隧道管理连接已关闭。')); });
      socket.once('connect', () => socket.write(`${JSON.stringify({ token, operation, args })}\n`));
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        size += Buffer.byteLength(chunk);
        if (size > MAX_RESPONSE_BYTES) { finish(new AppError('tunnel_control_failed', '隧道管理返回超过大小限制。')); return; }
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        try {
          const response = JSON.parse(buffer.slice(0, end)) as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
          if (response.ok === true) finish(undefined, response.result);
          else if (response.error && typeof response.error.code === 'string' && typeof response.error.message === 'string') finish(new AppError(response.error.code, response.error.message));
          else throw new Error();
        } catch { finish(new AppError('tunnel_control_failed', '本机隧道控制返回无效。')); }
      });
    });
  }
}
