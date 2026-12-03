import { z } from 'zod';
import { loadServersDocument, normalizeAlias, parseServersDocument, saveServersDocument, type StoredServerProfile } from '../config.js';
import { WindowsDpapiProtector, type SecretProtector } from '../dpapi.js';
import { AppError } from '../errors.js';
import { SafeLogger } from '../logger.js';
import { SSHConnectionManager } from '../ssh.js';

const serverInput = z.object({
  revision: z.string().min(1).max(128),
  originalAlias: z.string().max(64).optional(),
  alias: z.string().trim().min(1).max(64),
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  username: z.string().trim().min(1).max(128),
  password: z.string().max(4096).optional(),
  hostFingerprint: z.string().trim().max(128).optional(),
}).strict();
const deleteInput = z.object({ revision: z.string().min(1).max(128), alias: z.string().min(1).max(64) }).strict();

/** Web 层只接收表单字段；密文永远不经过浏览器，也不允许由请求直接覆盖。 */
export class WebServers {
  constructor(
    private readonly configPath: string,
    private readonly protector: SecretProtector = new WindowsDpapiProtector(),
    private readonly testConnection: (profile: StoredServerProfile, password: string) => Promise<void> = testSshConnection,
  ) {}

  list() {
    const loaded = loadServersDocument(this.configPath);
    return {
      revision: loaded.revision,
      servers: loaded.document.servers.map(({ encryptedPassword: _secret, ...profile }) => profile),
    };
  }

  async save(body: unknown) {
    const { input, loaded, original, profile } = this.prepare(body);
    // 编辑时空密码表示保留已有密码；新增时必须录入，绝不把保存过的密码回显。
    if (input.password) profile.encryptedPassword = await this.protector.encrypt(input.password);
    else if (!original) throw new AppError('password_required', '新增服务器时请输入密码。');
    const servers = original ? loaded.document.servers.map((item) => item === original ? profile : item) : [...loaded.document.servers, profile];
    // 加密会异步调用 DPAPI，保存前再次检查 revision，避免覆盖其他标签页的新配置。
    saveServersDocument({ version: 1, servers }, input.revision, this.configPath);
    return this.list();
  }

  remove(body: unknown) {
    const result = deleteInput.safeParse(body);
    if (!result.success) throw new AppError('invalid_request', '删除请求无效，请刷新页面后重试。');
    const loaded = loadServersDocument(this.configPath);
    const servers = loaded.document.servers.filter((item) => normalizeAlias(item.alias) !== normalizeAlias(result.data.alias));
    if (servers.length === loaded.document.servers.length) throw new AppError('server_not_found', '服务器已被删除，请刷新列表。');
    saveServersDocument({ version: 1, servers }, result.data.revision, this.configPath);
    return this.list();
  }

  async test(body: unknown) {
    const { input, original, profile } = this.prepare(body);
    const password = input.password || (original ? await this.protector.decrypt(original.encryptedPassword) : '');
    if (!password) throw new AppError('password_required', '测试连接前请输入密码。');
    await this.testConnection(profile, password);
    return { message: 'SSH 连接成功。测试没有保存或修改服务器配置。' };
  }

  private prepare(body: unknown) {
    const result = serverInput.safeParse(body);
    if (!result.success) throw new AppError('invalid_request', '请检查服务器别名、主机、端口和登录用户。');
    const input = result.data;
    const loaded = loadServersDocument(this.configPath);
    if (input.revision !== loaded.revision) throw new AppError('server_configuration_conflict', '配置已被修改，请刷新列表后重试。');
    const original = input.originalAlias === undefined ? undefined : loaded.document.servers.find((item) => normalizeAlias(item.alias) === normalizeAlias(input.originalAlias!));
    if (input.originalAlias !== undefined && !original) throw new AppError('server_not_found', '服务器已被删除，请刷新列表。');
    const fingerprint = input.hostFingerprint === undefined ? original?.hostFingerprint : input.hostFingerprint || undefined;
    const profile: StoredServerProfile = {
      alias: input.alias, host: input.host, port: input.port, username: input.username,
      encryptedPassword: original?.encryptedPassword ?? 'dpapi:v1:cGVuZGluZw==',
      ...(fingerprint ? { hostFingerprint: fingerprint } : {}),
    };
    // 复用 MCP 的配置校验和别名唯一性规则，避免 Web 与原服务各自定义不同格式。
    parseServersDocument({ version: 1, servers: [...loaded.document.servers.filter((item) => item !== original), profile] });
    return { input, loaded, original, profile };
  }
}

/** 只测试 SSH 握手和认证，不执行远程命令；无论成功失败都会释放临时连接。 */
export async function testSshConnection(profile: StoredServerProfile, password: string): Promise<void> {
  const manager = new SSHConnectionManager({
    host: profile.host, port: profile.port, username: profile.username, password,
    ...(profile.hostFingerprint ? { hostFingerprint: profile.hostFingerprint } : {}),
  }, new SafeLogger(password, () => {}));
  try { await manager.connect(); }
  finally { manager.disconnect(); }
}
