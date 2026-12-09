import { randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import type { ClientChannel } from 'ssh2';
import { loadServersDocument, normalizeAlias, profileRevision, type StoredServerProfile } from './config.js';
import { WindowsDpapiProtector, type SecretProtector } from './dpapi.js';
import { AppError, errorCode } from './errors.js';
import { SafeLogger } from './logger.js';
import { SSHConnectionManager } from './ssh.js';
import { loadTunnels, saveTunnels, tunnelDeleteSchema, tunnelIdSchema, tunnelOpenSchema, tunnelSaveSchema, type TunnelProfile } from './tunnel-config.js';

type TunnelStatus = 'stopped' | 'opening' | 'listening' | 'error';
interface Runtime {
  profile: TunnelProfile;
  status: TunnelStatus;
  closed: boolean;
  manager?: SSHConnectionManager;
  listener?: Server;
  starting?: Promise<TunnelView>;
  localPort?: number;
  serverRevision?: string;
  lastError?: string;
  sockets: Map<Socket, ClientChannel | undefined>;
}
export interface TunnelView extends TunnelProfile {
  status: TunnelStatus;
  localAddress: string | null;
  connections: number;
  lastError?: string;
  pendingChanges: boolean;
  activeTarget?: string;
}

/** 比较连接字段；只改显示名称不需要中断已有转发，其他修改等下一次启动生效。 */
function sameTarget(a: TunnelProfile, b: TunnelProfile): boolean {
  return normalizeAlias(a.server) === normalizeAlias(b.server) && a.localPort === b.localPort
    && a.remoteHost === b.remoteHost && a.remotePort === b.remotePort;
}

/**
 * Web 进程是全部隧道的唯一所有者。每条隧道独立管理 SSH 连接与 TCP 通道，
 * MCP 和浏览器跨过同一个管理接口，因此不依赖 MCP 连接池的短期租约。
 */
export class TunnelManager {
  private readonly configPath: string;
  private readonly serversPath: string;
  private readonly runtimes = new Map<string, Runtime>();
  private stopped = false;

  constructor(dataDirectory: string, private readonly protector: SecretProtector = new WindowsDpapiProtector()) {
    this.configPath = join(dataDirectory, 'tunnels.json');
    this.serversPath = join(dataDirectory, 'servers.json');
  }

  /** 列表总是从磁盘读配置；运行端点则来自真实监听器，不能由配置文件推断。 */
  list(server?: string) {
    const loaded = loadTunnels(this.configPath);
    this.reconcileServers();
    // 外部删除配置时一并停止对应运行实例，避免留下无法从页面管理的隧道。
    const ids = new Set(loaded.document.tunnels.map((profile) => profile.tunnelId));
    for (const [id, runtime] of this.runtimes) if (!ids.has(id)) { this.dispose(runtime); this.runtimes.delete(id); }
    return { revision: loaded.revision, tunnels: loaded.document.tunnels
      .filter((profile) => !server || normalizeAlias(profile.server) === normalizeAlias(server))
      .map((profile) => this.view(profile)) };
  }

  /** 保存草稿时不更改正在运行的连接；版本号来自打开编辑框时的快照。 */
  save(body: unknown) {
    this.assertRunning();
    const result = tunnelSaveSchema.safeParse(body);
    if (!result.success) throw new AppError('invalid_tunnel_input', '请检查隧道名称、服务器、目标地址和端口。');
    const { revision, tunnelId, ...fields } = result.data;
    const server = this.findServer(fields.server);
    const loaded = loadTunnels(this.configPath);
    if (tunnelId && !loaded.document.tunnels.some((profile) => profile.tunnelId === tunnelId)) throw new AppError('unknown_tunnel', '隧道不存在，请刷新列表。');
    const profile = { ...fields, server: server.alias, tunnelId: tunnelId ?? randomUUID() };
    const profiles = tunnelId ? loaded.document.tunnels.map((item) => item.tunnelId === tunnelId ? profile : item) : [...loaded.document.tunnels, profile];
    saveTunnels(this.configPath, profiles, revision);
    return { ...this.list(), tunnel: this.view(profile) };
  }

  /** 删除配置同时关闭运行实例；先验证并保存版本，防止过期页面误停隧道。 */
  remove(body: unknown) {
    this.assertRunning();
    const result = tunnelDeleteSchema.safeParse(body);
    if (!result.success) throw new AppError('invalid_tunnel_input', '删除隧道请求无效。');
    const loaded = loadTunnels(this.configPath);
    const profiles = loaded.document.tunnels.filter((item) => item.tunnelId !== result.data.tunnelId);
    if (profiles.length === loaded.document.tunnels.length) throw new AppError('unknown_tunnel', '隧道不存在，请刷新列表。');
    saveTunnels(this.configPath, profiles, result.data.revision);
    const runtime = this.runtimes.get(result.data.tunnelId);
    if (runtime) this.dispose(runtime);
    this.runtimes.delete(result.data.tunnelId);
    return this.list();
  }

  /** MCP 用相同目标再次开启会复用已保存的隧道，避免 Agent 重试产生重复监听器。 */
  async open(body: unknown): Promise<TunnelView> {
    this.assertRunning();
    const result = tunnelOpenSchema.safeParse(body);
    if (!result.success) throw new AppError('invalid_tunnel_input', '隧道参数无效。');
    const input = result.data;
    const server = this.findServer(input.server);
    const loaded = loadTunnels(this.configPath);
    const candidate = { ...input, server: server.alias, name: input.name ?? `${server.alias}:${input.remotePort}`.slice(0, 64), tunnelId: randomUUID() };
    const existing = loaded.document.tunnels.find((item) => sameTarget(item, candidate));
    if (!existing) saveTunnels(this.configPath, [...loaded.document.tunnels, candidate], loaded.revision);
    return this.start({ tunnelId: (existing ?? candidate).tunnelId });
  }

  /** 启动 Promise 按隧道复用；先登记 opening 状态，停止请求可取消尚未完成的认证。 */
  start(body: unknown): Promise<TunnelView> {
    this.assertRunning();
    const id = this.parseId(body);
    const profile = this.findTunnel(id);
    this.reconcileServers();
    const previous = this.runtimes.get(id);
    if (previous?.starting && !previous.closed) return previous.starting;
    if (previous?.status === 'listening') return Promise.resolve(this.view(profile));
    if ([...this.runtimes.values()].filter((item) => !item.closed).length >= 32) throw new AppError('tunnel_limit_reached', '最多同时运行 32 条隧道。');
    const runtime: Runtime = { profile, status: 'opening', closed: false, sockets: new Map() };
    this.runtimes.set(id, runtime);
    const promise = this.startRuntime(runtime).finally(() => { runtime.starting = undefined; });
    runtime.starting = promise;
    return promise;
  }

  /** 停止操作幂等；配置保留，下次可再次启动，不影响其他隧道和 MCP 的 SSH 连接。 */
  close(body: unknown): TunnelView {
    this.assertRunning();
    const id = this.parseId(body);
    const profile = loadTunnels(this.configPath).document.tunnels.find((item) => item.tunnelId === id);
    const runtime = this.runtimes.get(id);
    if (!profile && !runtime) throw new AppError('unknown_tunnel', '隧道不存在，请刷新列表。');
    if (runtime) { this.dispose(runtime); runtime.lastError = undefined; }
    return this.view(profile ?? runtime!.profile);
  }

  /** Web 正常退出、启动失败共用此清理入口；取消迟到回调，避免关闭后又绑定端口。 */
  async shutdown(): Promise<void> {
    this.stopped = true;
    const starting: Promise<unknown>[] = [];
    for (const runtime of this.runtimes.values()) {
      if (runtime.starting) starting.push(runtime.starting);
      this.dispose(runtime);
    }
    await Promise.allSettled(starting);
  }

  /** 服务器删除、改名或凭据更新后，关闭受影响隧道，不让旧认证连接无限存活。 */
  reconcileServers(): void {
    const profiles = loadServersDocument(this.serversPath).document.servers;
    for (const runtime of this.runtimes.values()) {
      if (runtime.closed || !runtime.serverRevision) continue;
      const current = profiles.find((profile) => normalizeAlias(profile.alias) === normalizeAlias(runtime.profile.server));
      if (!current || profileRevision(current) !== runtime.serverRevision) this.fail(runtime, '服务器配置已变化，请重新启动隧道。');
    }
  }

  private async startRuntime(runtime: Runtime): Promise<TunnelView> {
    try {
      const server = this.findServer(runtime.profile.server);
      runtime.serverRevision = profileRevision(server);
      const password = await this.protector.decrypt(server.encryptedPassword);
      this.checkCancelled(runtime);
      const manager = new SSHConnectionManager({ host: server.host, port: server.port, username: server.username, password,
        ...(server.hostFingerprint ? { hostFingerprint: server.hostFingerprint } : {}) }, new SafeLogger(password, () => {}));
      runtime.manager = manager;
      const connection = await manager.connect();
      this.checkCancelled(runtime);
      const lost = () => { if (!runtime.closed) this.fail(runtime, 'SSH 连接已断开，请重新启动隧道。'); };
      connection.once('close', lost).once('end', lost).once('error', lost);
      // 一个本机连接对应一个 SSH direct-tcpip 通道；全程使用流背压，不缓存完整负载。
      const listener = createServer({ allowHalfOpen: true }, (socket) => {
        socket.on('error', () => socket.destroy());
        if (runtime.closed || runtime.sockets.size >= 64) { socket.destroy(); return; }
        runtime.sockets.set(socket, undefined);
        let channel: ClientChannel | undefined;
        socket.once('close', () => { clearTimeout(timer); runtime.sockets.delete(socket); channel?.destroy(); });
        const timer = setTimeout(() => { runtime.lastError = '连接目标服务超时。'; socket.destroy(); }, 15_000);
        try { connection.forwardOut(socket.remoteAddress ?? '127.0.0.1', socket.remotePort ?? 0,
          runtime.profile.remoteHost, runtime.profile.remotePort, (error, stream) => {
            clearTimeout(timer);
            if (error) { runtime.lastError = '目标服务不可达或 SSH 服务器禁止端口转发。'; socket.destroy(); return; }
            stream.on('error', () => socket.destroy());
            if (runtime.closed || socket.destroyed) { stream.destroy(); return; }
            channel = stream;
            runtime.lastError = undefined;
            runtime.sockets.set(socket, stream);
            stream.once('close', () => socket.destroy());
            socket.pipe(stream).pipe(socket);
          }); } catch {
          // SSH 恰在 accept 与开通道之间断开时，ssh2 可能同步抛错；不能让单次转发拖垮 Web。
          clearTimeout(timer);
          runtime.lastError = 'SSH 连接已断开，无法连接目标服务。';
          socket.destroy();
        }
      });
      runtime.listener = listener;
      listener.on('error', (error) => {
        if (!runtime.closed) this.fail(runtime, errorCode(error) === 'EADDRINUSE' ? '本地端口已被占用，请更换端口。' : '无法监听本地端口。');
      });
      await new Promise<void>((resolve, reject) => {
        const failed = () => { listener.off('listening', ready); reject(new AppError('tunnel_listen_failed', runtime.lastError ?? '无法监听本地端口。')); };
        const ready = () => { listener.off('error', failed); listener.off('close', failed); resolve(); };
        listener.once('error', failed).once('close', failed).once('listening', ready);
        // 直接让操作系统绑定 0 端口，避免先探测再绑定产生端口竞争。
        listener.listen(runtime.profile.localPort, '127.0.0.1');
      });
      this.checkCancelled(runtime);
      const address = listener.address();
      if (!address || typeof address === 'string') throw new AppError('tunnel_listen_failed', '无法获取本地监听地址。');
      runtime.localPort = address.port;
      runtime.status = 'listening';
      return this.view(this.findTunnel(runtime.profile.tunnelId));
    } catch (error) {
      const safe = error instanceof AppError ? error : new AppError('tunnel_start_failed', '无法启动隧道。');
      if (!runtime.closed) this.fail(runtime, safe.message);
      throw safe;
    }
  }

  /** destroy 会主动关闭所有活跃流；只调用 listener.close 会被长期数据库连接阻塞。 */
  private dispose(runtime: Runtime): void {
    runtime.closed = true;
    runtime.status = 'stopped';
    runtime.listener?.close(() => { /* 未开始监听或已关闭时也可重复清理，不把关闭错误当作运行失败。 */ });
    for (const [socket, channel] of runtime.sockets) { socket.destroy(); channel?.destroy(); }
    runtime.sockets.clear();
    runtime.manager?.disconnect();
  }

  private fail(runtime: Runtime, message: string): void {
    this.dispose(runtime);
    runtime.status = 'error';
    runtime.lastError = message;
  }

  private view(profile: TunnelProfile): TunnelView {
    const runtime = this.runtimes.get(profile.tunnelId);
    return { ...profile, status: runtime?.status ?? 'stopped', localAddress: runtime?.status === 'listening' ? `127.0.0.1:${runtime.localPort}` : null,
      connections: runtime?.sockets.size ?? 0, ...(runtime?.lastError ? { lastError: runtime.lastError } : {}),
      pendingChanges: Boolean(runtime && !runtime.closed && !sameTarget(profile, runtime.profile)),
      ...(!runtime?.closed && runtime ? { activeTarget: `${runtime.profile.remoteHost}:${runtime.profile.remotePort}` } : {}) };
  }

  private findServer(alias: string): StoredServerProfile {
    const profile = loadServersDocument(this.serversPath).document.servers.find((item) => normalizeAlias(item.alias) === normalizeAlias(alias));
    if (!profile) throw new AppError('unknown_server', 'SSH 服务器不存在，请先在 rex web 中配置，并使用准确别名。');
    return profile;
  }

  private findTunnel(id: string): TunnelProfile {
    const profile = loadTunnels(this.configPath).document.tunnels.find((item) => item.tunnelId === id);
    if (!profile) throw new AppError('unknown_tunnel', '隧道不存在，请刷新列表。');
    return profile;
  }

  private parseId(body: unknown): string {
    const parsed = tunnelIdSchema.safeParse(body);
    if (!parsed.success) throw new AppError('invalid_tunnel_input', '请使用列表返回的准确隧道 ID。');
    return parsed.data.tunnelId;
  }

  private assertRunning(): void {
    if (this.stopped) throw new AppError('web_stopping', 'rex web 正在退出。');
  }

  private checkCancelled(runtime: Runtime): void {
    if (this.stopped || runtime.closed) throw new AppError('tunnel_cancelled', '隧道启动已取消。');
  }
}
