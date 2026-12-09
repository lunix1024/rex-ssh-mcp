import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { AppError, errorCode } from './errors.js';

/** 隧道目标由 SSH 服务器解析，禁止空白、控制字符和 URL，保留域名及 IPv6 地址。 */
const host = z.string().trim().min(1).max(253).refine((value) => !/[\s\u0000-\u001f\u007f/\\]/u.test(value));
const alias = z.string().trim().min(1).max(64).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
export const tunnelFields = z.object({
  name: alias,
  server: alias.describe('Exact configured SSH server alias returned by ssh_list_servers.'),
  remoteHost: host.describe('Destination hostname or IP, resolved and reached from the SSH server.'),
  remotePort: z.number().int().min(1).max(65535),
  localPort: z.number().int().min(0).max(65535).default(0).describe('Local loopback port; 0 assigns an available port.'),
}).strict();
export const tunnelProfileSchema = tunnelFields.extend({ tunnelId: z.string().uuid() }).strict();
export const tunnelIdSchema = z.object({ tunnelId: z.string().uuid() }).strict();
export const tunnelOpenSchema = tunnelFields.extend({ name: alias.optional() }).strict();
export const tunnelListSchema = z.object({ server: alias.optional() }).strict();
export const tunnelSaveSchema = tunnelFields.extend({ tunnelId: z.string().uuid().optional(), revision: z.string().min(1).max(128) }).strict();
export const tunnelDeleteSchema = tunnelIdSchema.extend({ revision: z.string().min(1).max(128) }).strict();
export type TunnelProfile = z.infer<typeof tunnelProfileSchema>;
export type TunnelOpenInput = z.input<typeof tunnelOpenSchema>;
interface TunnelDocument { version: 1; tunnels: TunnelProfile[] }
const documentSchema = z.object({ version: z.literal(1), tunnels: z.array(tunnelProfileSchema).max(1000) }).strict();

/** 配置只保存端口和服务器引用；密码仍由 servers.json 的 DPAPI 密文管理。 */
export function loadTunnels(path: string): { document: TunnelDocument; revision: string } {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if (errorCode(error) === 'ENOENT') return { document: { version: 1, tunnels: [] }, revision: 'missing' };
    throw new AppError('tunnel_configuration_unreadable', '无法读取隧道配置。');
  }
  try {
    const document = documentSchema.parse(JSON.parse(raw) as unknown);
    if (new Set(document.tunnels.map((item) => item.tunnelId)).size !== document.tunnels.length) throw new Error();
    return { document, revision: createHash('sha256').update(raw).digest('hex') };
  } catch { throw new AppError('invalid_tunnel_configuration', '隧道配置无效，请检查 tunnels.json。'); }
}

/** 与服务器配置相同，使用版本校验及同目录原子替换，防止不同页面覆盖彼此的修改。 */
export function saveTunnels(path: string, profiles: TunnelProfile[], expectedRevision: string): void {
  if (loadTunnels(path).revision !== expectedRevision) throw new AppError('tunnel_configuration_conflict', '隧道配置已修改，请刷新列表后重试。');
  const parsed = documentSchema.safeParse({ version: 1, tunnels: profiles });
  if (!parsed.success) throw new AppError('invalid_tunnel_configuration', '隧道配置无效或数量已超过上限。');
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify(parsed.data, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    try { unlinkSync(temporary); } catch { /* 临时文件可能尚未创建。 */ }
    throw new AppError('tunnel_configuration_write_failed', '无法保存隧道配置。');
  }
}
