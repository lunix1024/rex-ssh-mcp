import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const temporaryRoot = join(root, '.test-tmp');
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, '请通过 npm run check:package 运行发布包检查。');
mkdirSync(temporaryRoot, { recursive: true });
assert.equal(realpathSync(temporaryRoot), join(realpathSync(root), '.test-tmp'), '测试目录不能指向工作区外的位置。');
const scratch = mkdtempSync(join(temporaryRoot, 'package-'));

/** 所有外部命令使用参数数组，避免 Windows shell 提前解析路径里的空格和特殊字符。 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || '发布包检查命令执行失败。');
  return result.stdout;
}

try {
  // 忽略生命周期以避免再次构建或递归触发检查；CI 和发布前钩子已先完成构建与测试。
  const [packed] = JSON.parse(run(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', scratch]));
  const files = new Set(packed.files.map((file) => file.path));
  const metadata = new Set(['package.json', 'README.md', 'README.en.md', 'LICENSE', 'SECURITY.md']);
  const assets = new Set(['dist/web/assets/index.html', 'dist/web/assets/style.css']);
  const screenshots = new Set(['docs/images/server-management.png', 'docs/images/codex-cli-example.png']);
  for (const path of files) {
    assert.ok(metadata.has(path) || assets.has(path) || screenshots.has(path) || /^dist\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.js$/u.test(path), `包中存在非发布文件：${path}`);
    assert.ok(!/(?:^|\/)(?:config-cli|tui-prompts)\.js$/u.test(path), '包中仍包含已删除的终端配置实现。');
  }
  for (const path of [...metadata, ...assets, ...screenshots, 'dist/cli.js', 'dist/index.js', 'dist/web.js', 'dist/web/assets/app.js']) {
    assert.ok(files.has(path), `发布包缺少文件：${path}`);
  }

  // 从刚生成的真实 tarball 解包验证，避免仅验证仓库中的 dist 而漏掉 files 白名单问题。
  const extracted = join(scratch, 'extracted');
  mkdirSync(extracted);
  const archive = join(scratch, packed.filename);
  assert.equal(dirname(archive), scratch, '打包产物必须位于本次测试目录。');
  run('tar', ['-xzf', archive, '-C', extracted]);
  const packageRoot = join(extracted, 'package');
  const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.bin, { rex: 'dist/cli.js', 'rex-ssh-mcp': 'dist/cli.js' });
  const entry = join(packageRoot, pkg.bin.rex);
  const dataDirectory = join(scratch, 'data');
  const env = { ...process.env, REX_SSH_MCP_HOME: dataDirectory };
  assert.equal(run(process.execPath, [entry, '--version'], { env }).trim(), pkg.version);
  const help = run(process.execPath, [entry, '--help'], { env });
  assert.match(help, /rex web/u);
  assert.ok(help.includes(join(dataDirectory, 'servers.json')));
  assert.ok(!existsSync(dataDirectory), '帮助和版本命令不应创建配置目录。');

  const { CodexIntegration, probeMcp } = await import(pathToFileURL(join(packageRoot, 'dist/web/codex.js')).href);
  const launch = { command: process.execPath, args: [entry], env: { REX_SSH_MCP_HOME: dataDirectory } };
  const toolCount = await probeMcp(launch);
  const { startWebServer } = await import(pathToFileURL(join(packageRoot, 'dist/web.js')).href);
  const { UpdateChecker } = await import(pathToFileURL(join(packageRoot, 'dist/web/updates.js')).href);
  const codex = new CodexIntegration({ configPath: join(scratch, 'codex/config.toml'), launch, detectCli: () => false });
  // 检查真实发布包的版本模块，但使用离线响应，避免打包验证依赖 npm 官方网络状态。
  const updates = new UpdateChecker({ request: async () => Response.json({ name: pkg.name, version: pkg.version }) });
  const web = await startWebServer({ dataDirectory, codex, updates });
  try {
    for (const path of ['/', '/app.js', '/style.css']) {
      const response = await fetch(web.origin + path);
      assert.equal(response.status, 200, `发布包无法提供静态资源：${path}`);
      assert.ok((await response.text()).length > 0);
    }
    const response = await fetch(web.origin + '/api/state', { headers: { 'x-rex-token': web.token } });
    assert.equal(response.status, 200);
    const state = await response.json();
    assert.deepEqual(state.servers, []);
    assert.equal(state.dataDirectory, dataDirectory);
    assert.ok(state.codex.snippet.includes('[mcp_servers.rex]'));
    const version = await (await fetch(web.origin + '/api/updates', { headers: { 'x-rex-token': web.token } })).json();
    assert.equal(version.currentVersion, pkg.version);
    assert.ok(!existsSync(join(scratch, 'codex')), '检测不应创建 Codex 配置目录。');
  } finally { await web.close(); }

  console.log(`发布包检查通过：${pkg.name}@${pkg.version}，${files.size} 个文件；CLI、${toolCount} 个 MCP 工具与 Web 资源均正常。`);
} finally {
  // 仅删除本次 mkdtemp 创建的工作区内目录；源配置、用户目录和 npm 缓存均不在清理范围内。
  assert.equal(dirname(scratch), temporaryRoot);
  assert.ok(realpathSync(scratch).startsWith(realpathSync(temporaryRoot) + sep));
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
