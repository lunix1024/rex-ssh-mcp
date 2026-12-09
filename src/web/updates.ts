import { readFileSync } from 'node:fs';

const metadata = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
const REGISTRY_URL = `https://registry.npmjs.org/${encodeURIComponent(metadata.name)}/latest`;
const MAX_RESPONSE_BYTES = 64 * 1024;
type UpdateStatus = 'idle' | 'checking' | 'available' | 'current' | 'unavailable';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  latestVersion?: string;
  checkedAt?: string;
  updateCommand?: string;
  releaseUrl?: string;
}

interface UpdateOptions {
  currentVersion?: string;
  request?: (url: string, options: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

/** 严格校验 SemVer，拒绝前导零及非版本文本；远端字符串不能直接进入链接或终端命令。 */
function parseVersion(value: string) {
  const match = value.length <= 128 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) throw new Error('Invalid version');
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) throw new Error('Invalid version');
  return { core: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)], prerelease };
}

/** 按数字分段及预发布优先级比较；不能用字符串比较，否则 2.10.0 会小于 2.9.0。 */
function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  for (let index = 0; index < 3; index++) if (a.core[index] !== b.core[index]) return a.core[index]! > b.core[index]!;
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return a.prerelease.length === 0 && b.prerelease.length > 0;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const left = a.prerelease[index]; const right = b.prerelease[index];
    if (left === right) continue;
    if (left === undefined || right === undefined) return right === undefined;
    const leftNumeric = /^\d+$/.test(left); const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return BigInt(left) > BigInt(right);
    if (leftNumeric !== rightNumeric) return !leftNumeric;
    return left > right;
  }
  return false;
}

/**
 * 仅 Web 后端使用的版本检查模块：启动异步检查一次，手动检查复用正在进行的请求。
 * 只访问 npm 官方固定端点，不读取 npm 镜像配置，不发送服务器配置或凭据，也不执行安装命令。
 */
export class UpdateChecker {
  private state: UpdateState;
  private pending?: Promise<UpdateState>;
  private controller?: AbortController;
  private stopped = false;
  private readonly request: NonNullable<UpdateOptions['request']>;
  private readonly timeoutMs: number;

  constructor(options: UpdateOptions = {}) {
    this.state = { status: 'idle', currentVersion: options.currentVersion ?? metadata.version };
    this.request = options.request ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /** 浏览器轮询只读取快照，刷新页面不会重复请求 npm。 */
  snapshot(): UpdateState { return { ...this.state }; }

  check(): Promise<UpdateState> {
    if (this.stopped) return Promise.resolve(this.snapshot());
    if (this.pending) return this.pending;
    this.state = { status: 'checking', currentVersion: this.state.currentVersion };
    this.pending = this.run().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  /** Web 退出时立即取消检查及其超时等待，版本网络请求不延迟隧道回收。 */
  close(): void { this.stopped = true; this.controller?.abort(); }

  private async run(): Promise<UpdateState> {
    const controller = new AbortController();
    this.controller = controller;
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('Update check cancelled')), { once: true });
    });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      // 超时覆盖响应体读取；Promise.race 也能取消不遵守 AbortSignal 的测试适配器。
      const latestVersion = await Promise.race([this.readLatest(controller.signal), aborted]);
      const available = isNewer(latestVersion, this.state.currentVersion);
      this.state = { currentVersion: this.state.currentVersion, status: available ? 'available' : 'current', latestVersion,
        checkedAt: new Date().toISOString(), ...(available ? {
          updateCommand: `npm install -g ${metadata.name}@${latestVersion} --registry=https://registry.npmjs.org`,
          releaseUrl: `https://github.com/lunix1024/rex-ssh-mcp/releases/tag/v${encodeURIComponent(latestVersion)}`,
        } : {}) };
    } catch {
      // 网络、解析和版本错误统一变为非阻断状态，绝不向页面传播第三方响应、异常或堆栈。
      this.state = { status: 'unavailable', currentVersion: this.state.currentVersion, checkedAt: new Date().toISOString() };
    } finally { clearTimeout(timer); this.controller = undefined; }
    return this.snapshot();
  }

  private async readLatest(signal: AbortSignal): Promise<string> {
    const response = await this.request(REGISTRY_URL, { signal, redirect: 'error', headers: { Accept: 'application/json' } });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Registry unavailable');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error('Registry response too large'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as { name?: unknown; version?: unknown } | null;
    if (!body || body.name !== metadata.name || typeof body.version !== 'string') throw new Error('Invalid registry response');
    parseVersion(body.version);
    return body.version;
  }
}
