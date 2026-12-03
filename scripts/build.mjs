import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const output = resolve(root, 'dist');

// 递归清理前核对绝对路径和真实路径，拒绝删除工作区外的目录或指向其他位置的联接点。
if (dirname(output) !== root || (existsSync(output) && realpathSync(output) !== join(realpathSync(root), 'dist'))) {
  throw new Error('构建目录不在预期的项目位置，未执行清理。');
}
rmSync(output, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });

// 直接通过 Node 运行本地编译器，不依赖 shell 参数解析，也不会临时下载编译工具。
const result = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.json')], {
  cwd: root, stdio: 'inherit', windowsHide: true,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);

// 编译成功后复制离线资源；整个 dist 已先清空，删除或重命名的旧页面不会残留在发布包中。
const assets = join(output, 'web/assets');
mkdirSync(assets, { recursive: true });
cpSync(join(root, 'src/web/assets'), assets, { recursive: true });
