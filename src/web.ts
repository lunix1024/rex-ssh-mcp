import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { AppError } from './errors.js';
import { DATA_DIRECTORY } from './paths.js';
import { CodexIntegration, createMcpLaunch } from './web/codex.js';
import { WebServers } from './web/servers.js';
import { migrateDefaultLegacyConfiguration } from './migration.js';
import { TunnelManager } from './tunnels.js';
import { startTunnelControl } from './tunnel-control.js';
import { UpdateChecker } from './web/updates.js';

interface WebOptions {
  servers?: WebServers;
  codex?: CodexIntegration;
  dataDirectory?: string;
  port?: number;
  tunnels?: TunnelManager;
  updates?: UpdateChecker;
}

const assets: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

/** 管理接口不记录请求内容；只返回固定错误文案，防止底层异常携带密码或配置全文。 */
const messages: Record<string, string> = {
  invalid_server_configuration: '服务器字段无效，请检查主机、用户名及主机指纹。',
  duplicate_server_alias: '服务器别名已存在，请使用不同的别名。',
  server_configuration_conflict: '配置已被其他页面修改。请先关闭编辑窗口并刷新列表，再重新编辑。',
  server_configuration_unreadable: '无法读取服务器配置，请检查文件权限。',
  server_configuration_write_failed: '无法保存服务器配置，请检查目录权限。',
  credential_encryption_failed: '密码加密失败，请确认当前 Windows 用户可使用 DPAPI。',
  credential_decryption_failed: '密码解密失败，请在当前 Windows 用户下重新输入密码。',
  dpapi_unavailable: '服务器密码管理目前只支持 Windows。',
  ssh_connection_failed: '无法连接服务器，请检查主机、端口及网络。',
  ssh_authentication_failed: 'SSH 认证失败，请检查登录用户和密码。',
  ssh_host_key_mismatch: '主机指纹不匹配，请核对服务器身份。',
};

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

/** 限制请求大小和读取时间；令牌只放在自定义请求头里，避免进入 URL 和访问日志。 */
async function readBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new AppError('invalid_request', '请求必须使用 JSON 格式。');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.length;
    if (size > 32 * 1024) { request.resume(); throw new AppError('request_too_large', '请求内容过大。'); }
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new AppError('invalid_request', '请求不是有效的 JSON。'); }
}

/** Web 持有全部隧道；普通 MCP SSH 操作仍独立运行，隧道工具通过本机管道请求此进程。 */
export async function startWebServer(options: WebOptions = {}) {
  const token = randomBytes(32).toString('hex');
  const dataDirectory = options.dataDirectory ?? DATA_DIRECTORY;
  const servers = options.servers ?? new WebServers(join(dataDirectory, 'servers.json'));
  const codex = options.codex ?? new CodexIntegration({ launch: createMcpLaunch(dataDirectory) });
  const tunnels = options.tunnels ?? new TunnelManager(dataDirectory);
  const control = await startTunnelControl(tunnels, dataDirectory);
  const updates = options.updates ?? new UpdateChecker();
  let origin = '';
  const http = createServer((request, response) => {
    // 管理页面不引入 CDN、远程字体或任意脚本；所有内容随 npm 包一起发布。
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    void (async () => {
      // 精确校验 Host 防 DNS rebinding；Origin 与令牌共同阻止其他网页跨站修改本机配置。
      if (request.headers.host !== new URL(origin).host) { json(response, 403, { message: '无效的本机访问地址。' }); return; }
      const path = request.url || '/';
      if (path.startsWith('/api/')) {
        const supplied = request.headers['x-rex-token'];
        const suppliedBytes = Buffer.from(typeof supplied === 'string' ? supplied : '');
        const expectedBytes = Buffer.from(token);
        if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)
          || (request.headers.origin !== undefined && request.headers.origin !== origin)
          || request.headers['sec-fetch-site'] === 'cross-site') {
          json(response, 403, { message: '访问凭据无效，请从终端重新打开管理页面。' }); return;
        }
        if (request.method === 'GET' && path === '/api/state') {
          // Codex 配置损坏时仍允许管理 SSH 服务器，两个页面的失败互不连带。
          let codexStatus;
          try { codexStatus = codex.status(); }
          catch (error) {
            codexStatus = { ...codex.configuration(), error: error instanceof AppError ? error.message : '无法检测 Codex 配置。' };
          }
          json(response, 200, { ...servers.list(), dataDirectory, platformSupported: process.platform === 'win32', codex: codexStatus }); return;
        }
        if (request.method === 'GET' && path === '/api/tunnels') { json(response, 200, tunnels.list()); return; }
        if (request.method === 'GET' && path === '/api/updates') { json(response, 200, updates.snapshot()); return; }
        if (request.method !== 'POST') { json(response, 405, { message: '不支持的请求方式。' }); return; }
        const body = await readBody(request);
        if (path === '/api/updates/check') {
          // 检查接口不接收 URL 或安装指令，所有请求始终由后端发往固定的 npm 官方地址。
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) throw new AppError('invalid_request', '检查更新不需要额外参数。');
          void updates.check(); json(response, 200, updates.snapshot()); return;
        }
        if (path === '/api/servers/save') { const result = await servers.save(body); tunnels.reconcileServers(); json(response, 200, result); return; }
        if (path === '/api/servers/delete') { const result = servers.remove(body); tunnels.reconcileServers(); json(response, 200, result); return; }
        if (path === '/api/servers/test') { json(response, 200, await servers.test(body)); return; }
        if (path === '/api/codex/check') { json(response, 200, await codex.check()); return; }
        if (path === '/api/tunnels/save') { json(response, 200, tunnels.save(body)); return; }
        if (path === '/api/tunnels/start') { json(response, 200, await tunnels.start(body)); return; }
        if (path === '/api/tunnels/stop') { json(response, 200, tunnels.close(body)); return; }
        if (path === '/api/tunnels/delete') { json(response, 200, tunnels.remove(body)); return; }
        json(response, 404, { message: '接口不存在。' }); return;
      }
      const asset = assets[path];
      if (request.method !== 'GET' || !asset) { json(response, 404, { message: '页面不存在。' }); return; }
      const content = await readFile(new URL(`./web/assets/${asset.file}`, import.meta.url));
      response.writeHead(200, { 'Content-Type': asset.type });
      response.end(content);
    })().catch((error: unknown) => {
      const code = error instanceof AppError ? error.code : 'internal_error';
      const status = code.endsWith('_conflict') ? 409 : code === 'internal_error' ? 500 : 400;
      if (!response.headersSent && !response.destroyed) json(response, status, {
        code, message: messages[code] ?? (error instanceof AppError ? error.message : '操作失败，请检查本机文件权限后重试。'),
      });
    });
  });
  http.requestTimeout = 10_000;
  http.headersTimeout = 10_000;
  http.maxRequestsPerSocket = 100;
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(options.port ?? 0, '127.0.0.1', () => { http.off('error', reject); resolve(); });
    });
  } catch {
    await control.close();
    await tunnels.shutdown();
    throw new AppError('web_listen_failed', '无法启动 Web 管理服务。');
  }
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Expected local HTTP listener');
  origin = `http://127.0.0.1:${address.port}`;
  // 检查不进入启动关键路径；页面、SSH 和隧道在断网时也能立即使用。
  void updates.check();
  let closing: Promise<void> | undefined;
  return {
    origin, token, url: `${origin}/#${token}`,
    // 先撤销控制入口并关闭隧道，再结束 HTTP；重复关闭共享 Promise，避免重复删除运行凭据。
    close: () => closing ??= (async () => {
      updates.close();
      await control.close();
      await tunnels.shutdown();
      await new Promise<void>((resolve, reject) => {
        http.close((error) => error ? reject(error) : resolve());
        http.closeAllConnections();
      });
    })(),
  };
}

/** URL 由本程序生成，不接受 shell 文本；Windows 后台调用系统 URL 打开器。 */
export function openWebBrowser(url: string): void {
  const command = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe') : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => console.error('未能自动打开浏览器，请复制上方完整地址访问。'));
  child.unref();
}

export async function runWeb(): Promise<void> {
  const migration = migrateDefaultLegacyConfiguration();
  if (migration === 'migrated') console.log('已将旧服务器配置迁移到用户目录，原文件保留。');
  const web = await startWebServer();
  console.log(`Rex 本机管理后台\n\n${web.url}\n\n关闭网页不影响隧道。关闭此终端或按 Ctrl+C 将停止全部隧道。\nMCP 的普通 SSH 操作不受影响。`);
  openWebBrowser(web.url);
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void web.close().then(() => { process.exitCode = 0; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
