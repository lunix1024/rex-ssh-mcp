// 令牌通过 URL fragment 首次交付，不会发送给 HTTP 服务器；只保存在当前标签页会话中。
const $ = (selector) => document.querySelector(selector);
const fromHash = location.hash.slice(1);
if (/^[a-f0-9]{64}$/.test(fromHash)) sessionStorage.setItem('rex-token', fromHash);
if (fromHash) history.replaceState(null, '', location.pathname);
const token = sessionStorage.getItem('rex-token') || '';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let state;
let editing;
let editingRevision;
let formBusy = false;
let codexBusy = false;
let probeResult;
const results = new Map();
const cardNodes = new Map();
let toastTimer;
let tunnelState;
let editingTunnel;
let tunnelRevision;
let tunnelFormBusy = false;
let refreshingTunnels = false;
const tunnelCards = new Map();
const tunnelPending = new Set();
let updateState;
let updatePoll;
let updateRequest = 0;

function notice(target, message, kind = 'success') {
  target.textContent = message;
  // 保留调用方的定位类名；隧道卡片会重复刷新，覆盖 className 会让下一次找不到错误节点。
  target.classList.remove('success', 'error', 'info');
  target.classList.add('notice', kind);
  target.hidden = !message;
}

function toast(message, error = false) {
  const element = $('#toast');
  element.textContent = message;
  element.className = `toast${error ? ' error' : ''}`;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, 6000);
}

async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-rex-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || '操作失败，请重试。');
  return result;
}

// 动态数据一律通过 textContent 渲染，服务器别名、主机或路径均不能插入 HTML。
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(label, callback, className = '') {
  const button = element('button', label, `button jelly ${className}`);
  button.type = 'button';
  button.addEventListener('click', callback);
  return button;
}

/** SVG 仅引用随包发布的固定图标，服务器名称等用户内容仍只使用 textContent。 */
function icon(name) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('class', 'icon');
  node.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#icon-${name}`);
  node.append(use);
  return node;
}

/** 危险操作使用同一套可键盘操作的确认面板；Esc 与取消等价，不提前发送请求。 */
function ask(title, message, confirmText) {
  const dialog = $('#confirm-dialog');
  if (dialog.open) return Promise.resolve(false);
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-accept').textContent = confirmText;
  return new Promise((resolve) => {
    const finish = (accepted) => {
      dialog.close();
      $('#confirm-accept').removeEventListener('click', accept);
      $('#confirm-cancel').removeEventListener('click', cancel);
      dialog.removeEventListener('cancel', escape);
      resolve(accepted);
    };
    const accept = () => finish(true);
    const cancel = () => finish(false);
    const escape = (event) => { event.preventDefault(); finish(false); };
    $('#confirm-accept').addEventListener('click', accept);
    $('#confirm-cancel').addEventListener('click', cancel);
    dialog.addEventListener('cancel', escape);
    dialog.showModal();
  });
}

async function refresh() {
  try {
    const next = await api('/api/state');
    if (state && state.revision !== next.revision) results.clear();
    // 用户在外部修改 Codex 配置后，旧检查结果立即失效，避免残留“检查通过”的提示。
    if (state && (state.codex.revision !== next.codex.revision || state.codex.error !== next.codex.error)) notice($('#codex-feedback'), '');
    if (probeResult?.revision !== next.codex.revision) probeResult = undefined;
    state = next;
    $('#loading').hidden = true;
    $('#add-server').disabled = !state.platformSupported;
    $('#empty-add').disabled = !state.platformSupported;
    notice($('#page-alert'), state.platformSupported ? '' : '当前系统不支持 Windows DPAPI。请在 Windows 上管理服务器密码。', 'info');
    renderServers();
    renderCodex();
    renderTunnels();
    return true;
  } catch (error) {
    $('#loading').hidden = true;
    notice($('#page-alert'), error.message, 'error');
    return false;
  }
}

function renderServers() {
  if (!state) return;
  const query = $('#search').value.trim().toLocaleLowerCase();
  const profiles = state.servers.filter((profile) => `${profile.alias} ${profile.host} ${profile.username}`.toLocaleLowerCase().includes(query));
  $('#server-count').textContent = query ? `${profiles.length} / ${state.servers.length}` : state.servers.length;
  const grid = $('#server-grid');
  const visible = new Set(profiles.map((profile) => profile.alias));
  for (const card of [...grid.children]) if (!visible.has(card.dataset.alias)) card.remove();
  const configured = new Set(state.servers.map((profile) => profile.alias));
  for (const alias of cardNodes.keys()) if (!configured.has(alias)) cardNodes.delete(alias);
  profiles.forEach((profile, index) => {
    let card = cardNodes.get(profile.alias);
    if (!card) {
      card = createServerCard(profile.alias);
      cardNodes.set(profile.alias, card);
    }
    const tested = results.get(profile.alias);
    card.querySelector('.server-alias').textContent = profile.alias;
    card.querySelector('.server-alias').title = profile.alias;
    card.querySelector('.server-host').textContent = `${profile.host}:${profile.port}`;
    card.querySelector('.server-user span').textContent = profile.username;
    const fingerprint = card.querySelector('.fingerprint');
    fingerprint.hidden = !profile.hostFingerprint;
    const status = card.querySelector('.connection-status');
    status.className = `connection-status tag ${tested?.kind || ''}`;
    status.textContent = tested?.label || '未测试';
    status.title = tested?.message || '';
    const testButton = card.querySelector('[data-action="test"]');
    // 连接期间使用 aria-disabled 保留键盘焦点，重复提交仍由 testSaved 的 pending 守卫拦截。
    testButton.disabled = !state.platformSupported;
    testButton.setAttribute('aria-disabled', String(Boolean(tested?.pending) || !state.platformSupported));
    testButton.classList.toggle('is-busy', Boolean(tested?.pending));
    testButton.querySelector('span').textContent = tested?.pending ? '连接中' : '测试连接';
    card.classList.toggle('is-testing', Boolean(tested?.pending));
    // 保留已有卡片节点，只移动顺序发生变化的节点，连接状态更新时不会丢失键盘焦点。
    if (grid.children[index] !== card) {
      if (!card.isConnected && !reducedMotion.matches) card.classList.add('arriving');
      grid.insertBefore(card, grid.children[index] || null);
    }
  });
  $('#empty').hidden = profiles.length > 0;
  grid.hidden = profiles.length === 0;
  $('#empty-title').textContent = query ? '没有找到匹配的服务器' : '添加第一台服务器';
  $('#empty-description').textContent = query ? '试试其他别名、主机或登录用户。' : '配置连接，交给 Agent。';
  $('#empty-add').hidden = Boolean(query);
}

/** 卡片只负责展示与动作入口，真实配置始终取自 API 返回的最新列表。 */
function createServerCard(alias) {
  const card = element('article', undefined, 'server-card');
  card.dataset.alias = alias;
  card.setAttribute('aria-label', alias);
  const head = element('div', undefined, 'card-heading');
  const serverIcon = element('span', undefined, 'server-icon');
  serverIcon.append(icon('server'));
  const status = element('span', undefined, 'connection-status tag');
  status.setAttribute('role', 'status');
  head.append(serverIcon, status);
  const name = element('h2', undefined, 'server-alias');
  const host = element('p', undefined, 'server-host');
  const meta = element('div', undefined, 'card-meta');
  const user = element('div', undefined, 'server-user');
  user.append(icon('user'), element('span'));
  const fingerprint = element('span', undefined, 'fingerprint');
  fingerprint.append(icon('lock'));
  fingerprint.title = '已配置主机指纹';
  fingerprint.setAttribute('aria-label', '已配置主机指纹');
  meta.append(user, fingerprint);
  const current = () => state.servers.find((profile) => profile.alias === alias);
  const controls = element('div', undefined, 'card-actions');
  const test = action('', () => { const profile = current(); if (profile) void testSaved(profile); }, 'test-connection');
  test.dataset.action = 'test';
  test.append(icon('plug'), element('span', '测试连接'));
  const edit = action('', () => { const profile = current(); if (profile) openEditor(profile); }, 'icon-button quiet');
  edit.append(icon('edit'));
  edit.setAttribute('aria-label', `编辑 ${alias}`);
  edit.title = '编辑';
  const remove = action('', () => { const profile = current(); if (profile) void removeServer(profile); }, 'icon-button quiet danger-text');
  remove.append(icon('trash'));
  remove.setAttribute('aria-label', `删除 ${alias}`);
  remove.title = '删除';
  controls.append(test, edit, remove);
  card.append(head, name, host, meta, controls);
  card.addEventListener('animationend', (event) => { if (event.target === card) card.classList.remove('arriving'); });
  return card;
}

function openEditor(profile) {
  if (!state) return;
  editing = profile;
  // 草稿绑定打开时的版本，刷新列表不更新草稿版本，防止覆盖其他标签页的修改。
  editingRevision = state.revision;
  $('#server-form').reset();
  $('#editor-title').textContent = profile ? '编辑服务器' : '添加服务器';
  for (const name of ['alias', 'host', 'port', 'username']) $(`#field-${name}`).value = profile?.[name] ?? (name === 'port' ? 22 : '');
  $('#field-fingerprint').value = profile?.hostFingerprint || '';
  $('#field-password').required = !profile;
  $('#field-password').placeholder = profile ? '留空则保留原密码' : '请输入 SSH 密码';
  $('#password-label').textContent = profile ? '新密码（选填）' : 'SSH 密码';
  notice($('#form-feedback'), '');
  $('#save-server').disabled = !state.platformSupported;
  $('#test-draft').disabled = !state.platformSupported;
  $('#server-dialog').showModal();
}

function closeEditor() {
  if (formBusy) return;
  // 主动清除密码输入，即使用户取消也不将明文留在隐藏的 DOM 中。
  $('#field-password').value = '';
  $('#server-dialog').close();
}

function draft() {
  return {
    revision: editingRevision,
    ...(editing ? { originalAlias: editing.alias } : {}),
    alias: $('#field-alias').value, host: $('#field-host').value,
    port: Number($('#field-port').value), username: $('#field-username').value,
    password: $('#field-password').value, hostFingerprint: $('#field-fingerprint').value,
  };
}

async function submitDraft(testOnly) {
  if (formBusy || !$('#server-form').reportValidity()) return;
  formBusy = true;
  const button = testOnly ? $('#test-draft') : $('#save-server');
  const label = button.querySelector('span') || button;
  const oldText = label.textContent;
  // 请求期间冻结表单，避免用户看到的字段与实际提交内容不一致。
  for (const node of $('#server-form').querySelectorAll('input, button')) node.disabled = true;
  label.textContent = testOnly ? '连接中…' : '保存中…';
  button.classList.add('is-busy');
  notice($('#form-feedback'), testOnly ? '正在验证 SSH 连接，请稍候…' : '正在加密并保存…', 'info');
  let saved = false;
  try {
    const result = await api(`/api/servers/${testOnly ? 'test' : 'save'}`, draft());
    if (testOnly) notice($('#form-feedback'), result.message);
    else { saved = true; toast('服务器已保存。'); }
  } catch (error) { notice($('#form-feedback'), error.message, 'error'); }
  finally {
    formBusy = false;
    for (const node of $('#server-form').querySelectorAll('input, button')) node.disabled = false;
    label.textContent = oldText;
    button.classList.remove('is-busy');
    $('#save-server').disabled = !state.platformSupported;
    $('#test-draft').disabled = !state.platformSupported;
  }
  if (saved) { closeEditor(); await refresh(); }
}

async function testSaved(profile) {
  if (results.get(profile.alias)?.pending) return;
  const revision = state.revision;
  results.set(profile.alias, { label: '连接中…', kind: '', pending: true });
  renderServers();
  try {
    await api('/api/servers/test', { ...profile, originalAlias: profile.alias, revision });
    if (state.revision === revision) results.set(profile.alias, { label: '连接成功', kind: 'success' });
    toast(`${profile.alias}：连接成功。`);
  } catch (error) {
    if (state.revision === revision) results.set(profile.alias, { label: '连接失败', kind: 'error', message: error.message });
    toast(error.message, true);
  }
  renderServers();
}

async function removeServer(profile) {
  if (!await ask(`删除“${profile.alias}”？`, '删除后，Agent 将无法再通过此别名连接，关联的运行中隧道也会停止。', '删除服务器')) return;
  try { await api('/api/servers/delete', { alias: profile.alias, revision: state.revision }); toast('服务器已删除。'); await refresh(); }
  catch (error) { toast(error.message, true); }
}

function renderCodex() {
  const codex = state?.codex;
  if (!codex) return;
  const checked = codex.matches && probeResult?.revision === codex.revision;
  const summary = codex.error ? '配置异常' : codex.matches ? checked ? 'MCP 正常' : '已配置' : codex.configured ? codex.enabled ? '配置不同' : '已禁用' : codex.detected ? '待配置' : '未检测到';
  const kind = codex.error ? 'error' : codex.matches ? 'success' : 'warning';
  for (const selector of ['#codex-badge', '#codex-summary']) {
    const badge = $(selector);
    badge.textContent = summary;
    badge.className = `tag ${kind}`;
  }
  $('#open-codex').disabled = false;
  $('#open-codex').classList.toggle('is-connected', Boolean(codex.matches));
  $('#open-codex').classList.toggle('is-checking', codexBusy);
  $('#codex-detection').textContent = codex.cliDetected ? '已检测到 CLI' : codex.detected ? '已检测到配置目录' : '未检测到';
  $('#codex-config-status').textContent = codex.error ? '配置异常' : codex.matches ? '与推荐配置一致' : codex.configured ? codex.enabled ? '与推荐配置不同' : '已禁用' : '尚未配置';
  $('#codex-probe-status').textContent = codexBusy ? '处理中…' : checked ? `${probeResult.toolCount} 个工具 · 检查通过` : '尚未检查';
  $('#codex-probe-status').classList.toggle('success-text', Boolean(checked));
  $('#codex-config-path').textContent = codex.configPath;
  const description = codex.error || (codex.configured && !codex.enabled ? '请在 Codex 配置中启用 Rex。' : codex.configured && !codex.matches ? '请核对启动命令和数据目录。' : !codex.detected ? '请先安装并运行一次 Codex，再添加以下配置。' : '');
  $('#codex-description').textContent = description;
  $('#codex-description').hidden = !description;
  $('#codex-snippet').textContent = codex.snippet || '';
  $('#copy-codex').disabled = !codex.snippet;
  $('#check-codex').disabled = codexBusy || !codex.matches;
  $('#refresh-codex').disabled = codexBusy;
  $('#refresh-servers').disabled = codexBusy;
}

/** 用户明确点击后才做独立连通性检查，始终不修改 Codex 配置。 */
async function checkCodex() {
  if (codexBusy) return;
  codexBusy = true;
  const button = $('#check-codex');
  button.classList.add('is-busy');
  renderCodex();
  notice($('#codex-feedback'), '正在检查 MCP…', 'info');
  try {
    const result = await api('/api/codex/check', {});
    probeResult = { revision: result.revision, toolCount: result.toolCount };
    notice($('#codex-feedback'), result.message);
    await refresh();
  } catch (error) {
    probeResult = undefined;
    // 用户可能刚在外部编辑配置；失败后重读状态，避免继续展示上一次的匹配结果。
    await refresh();
    notice($('#codex-feedback'), error.message, 'error');
  }
  finally { codexBusy = false; button.classList.remove('is-busy'); renderCodex(); }
}

/** 复制只写剪贴板；浏览器限制剪贴板时选中片段，允许用户通过系统快捷键复制。 */
async function copySnippet(snippet, selector, successMessage) {
  if (!snippet) return;
  try {
    await navigator.clipboard.writeText(snippet);
    toast(successMessage);
  } catch {
    const content = $(selector);
    const range = document.createRange();
    range.selectNodeContents(content);
    content.parentElement.focus();
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    toast('已选中内容，请按 Ctrl+C 复制。');
  }
}

function copyCodexConfiguration() { return copySnippet(state?.codex.snippet, '#codex-snippet', 'MCP 配置已复制。'); }

/** 版本检查使用独立请求；服务器配置异常或 npm 不可达都不影响其他页面功能。 */
async function refreshUpdates(manual = false) {
  const request = ++updateRequest;
  clearTimeout(updatePoll);
  if (manual) { updateState = { ...updateState, status: 'checking' }; renderUpdates(); }
  try {
    const next = await api(manual ? '/api/updates/check' : '/api/updates', manual ? {} : undefined);
    if (request !== updateRequest) return;
    updateState = next;
  } catch {
    if (request !== updateRequest) return;
    updateState = { status: 'unavailable', currentVersion: updateState?.currentVersion };
  }
  renderUpdates();
  // 只在后台检查未结束时读取状态；页面刷新、轮询本身不会再次请求 npm。
  if (updateState.status === 'checking' && !document.hidden) updatePoll = setTimeout(() => { void refreshUpdates(); }, 700);
}

function renderUpdates() {
  if (!updateState) return;
  const { status, currentVersion, latestVersion, checkedAt, updateCommand, releaseUrl } = updateState;
  const labels = { idle: '检查更新', checking: '检查中', available: '有更新', current: '无需更新', unavailable: '稍后重试' };
  $('#running-version').textContent = currentVersion ? `v${currentVersion}` : '版本';
  $('#update-summary').textContent = labels[status] || '检查更新';
  $('#update-summary').className = `tag ${status === 'available' ? 'warning' : status === 'current' ? 'success' : ''}`;
  $('#update-banner').hidden = status !== 'available';
  $('#update-banner-text').textContent = status === 'available' ? `发现新版本 v${latestVersion}，当前版本为 v${currentVersion}。` : '';
  $('#update-current-version').textContent = currentVersion ? `v${currentVersion}` : '—';
  $('#update-latest-version').textContent = latestVersion ? `v${latestVersion}` : '—';
  $('#update-checked-at').textContent = checkedAt ? new Date(checkedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
  const descriptions = { idle: '可检查 npm 官方最新版本。', checking: '正在检查 npm 官方最新版本…', available: '有新版本可用。请手动更新，程序不会自动升级。', current: '当前版本无需更新。', unavailable: '暂时无法检查新版本，可稍后重试。服务器和隧道仍可正常使用。' };
  $('#update-description').textContent = descriptions[status] || descriptions.unavailable;
  $('#update-instructions').hidden = status !== 'available';
  $('#update-command').textContent = updateCommand || '';
  $('#copy-update-command').disabled = !updateCommand;
  const link = $('#update-release');
  link.hidden = !releaseUrl;
  if (releaseUrl) link.href = releaseUrl; else link.removeAttribute('href');
  $('#check-updates').disabled = status === 'checking';
  $('#check-updates').textContent = status === 'checking' ? '检查中…' : '重新检查';
  $('#check-updates').setAttribute('aria-busy', String(status === 'checking'));
}

$('#open-codex').addEventListener('click', () => $('#codex-dialog').showModal());
$('#close-codex').addEventListener('click', () => $('#codex-dialog').close());
$('.brand').addEventListener('click', (event) => { event.preventDefault(); window.scrollTo({ top: 0, behavior: reducedMotion.matches ? 'instant' : 'smooth' }); });
// 系统偏好在页面打开后也可能变化；关闭动效时清掉入场标记，避免切回后重复播放。
reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) for (const card of cardNodes.values()) card.classList.remove('arriving');
});
$('#search').addEventListener('input', renderServers);
for (const selector of ['#add-server', '#empty-add']) $(selector).addEventListener('click', () => openEditor());
for (const selector of ['#close-editor', '#cancel-editor']) $(selector).addEventListener('click', closeEditor);
$('#server-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeEditor(); });
$('#server-form').addEventListener('submit', (event) => { event.preventDefault(); void submitDraft(false); });
$('#test-draft').addEventListener('click', () => submitDraft(true));
for (const selector of ['#refresh-servers', '#refresh-codex']) $(selector).addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  button.classList.add('is-busy');
  try { if (await refresh()) toast('状态已更新。'); }
  finally { button.disabled = false; button.classList.remove('is-busy'); renderCodex(); }
});
$('#check-codex').addEventListener('click', checkCodex);
$('#copy-codex').addEventListener('click', copyCodexConfiguration);
/** 页面切换不影响后端隧道；仅在隧道页可见时轮询，避免后台标签页持续发送请求。 */
function showView(view) {
  const tunnels = view === 'tunnels';
  $('#servers-page').hidden = tunnels;
  $('#tunnels-page').hidden = !tunnels;
  $('#nav-servers').setAttribute('aria-pressed', String(!tunnels));
  $('#nav-tunnels').setAttribute('aria-pressed', String(tunnels));
  document.title = `Rex · ${tunnels ? '隧道' : '服务器'}`;
  if (tunnels) void refreshTunnels();
}

/** 状态直接来自拥有隧道的 Web 进程，MCP 创建或停止的隧道会在下一次刷新中出现。 */
async function refreshTunnels() {
  if (refreshingTunnels) return;
  refreshingTunnels = true;
  try {
    tunnelState = await api('/api/tunnels');
    notice($('#tunnel-alert'), '');
    renderTunnels();
  } catch (error) { notice($('#tunnel-alert'), error.message, 'error'); }
  finally { refreshingTunnels = false; $('#tunnel-loading').hidden = true; }
}

/** 与服务器卡片一样保留 DOM 节点；每次轮询仅更新文本，键盘焦点不随连接数变化而丢失。 */
function renderTunnels() {
  const canAdd = Boolean(state?.platformSupported && state.servers.length);
  for (const selector of ['#add-tunnel', '#empty-add-tunnel']) $(selector).disabled = !canAdd;
  if (!tunnelState) return;
  const profiles = tunnelState.tunnels;
  $('#tunnel-count').textContent = profiles.length;
  $('#tunnel-empty').hidden = profiles.length > 0;
  $('#tunnel-grid').hidden = profiles.length === 0;
  const ids = new Set(profiles.map((item) => item.tunnelId));
  for (const [id, card] of tunnelCards) if (!ids.has(id)) { card.remove(); tunnelCards.delete(id); }
  for (const [index, profile] of profiles.entries()) {
    let card = tunnelCards.get(profile.tunnelId);
    if (!card) { card = createTunnelCard(profile.tunnelId); tunnelCards.set(profile.tunnelId, card); }
    const opening = profile.status === 'opening';
    const active = opening || profile.status === 'listening';
    const pending = tunnelPending.has(profile.tunnelId);
    card.setAttribute('aria-label', profile.name);
    card.querySelector('.tunnel-name').textContent = profile.name;
    card.querySelector('.tunnel-server').textContent = profile.server;
    card.querySelector('.tunnel-local').textContent = profile.localAddress || `127.0.0.1:${profile.localPort || '自动分配'}`;
    card.querySelector('.tunnel-target').textContent = profile.activeTarget || `${profile.remoteHost}:${profile.remotePort}`;
    const status = card.querySelector('.connection-status');
    status.textContent = opening ? '启动中…' : profile.status === 'listening' ? `监听中 · ${profile.connections} 个连接` : profile.status === 'error' ? '已停止 · 异常' : '未启动';
    status.className = `connection-status tag ${profile.status === 'listening' ? 'success' : profile.status === 'error' ? 'error' : ''}`;
    const toggle = card.querySelector('[data-action="toggle"]');
    toggle.textContent = active ? '停止' : '启动';
    toggle.setAttribute('aria-label', `${active ? '停止' : '启动'}隧道 ${profile.name}`);
    toggle.disabled = pending || (!active && !state?.platformSupported);
    toggle.classList.toggle('is-busy', pending);
    const restart = card.querySelector('[data-action="restart"]');
    restart.hidden = !profile.pendingChanges;
    restart.disabled = pending;
    card.querySelector('[data-action="edit"]').disabled = pending;
    card.querySelector('[data-action="edit"]').setAttribute('aria-label', `编辑隧道 ${profile.name}`);
    card.querySelector('[data-action="delete"]').disabled = pending;
    card.querySelector('[data-action="delete"]').setAttribute('aria-label', `删除隧道 ${profile.name}`);
    const changed = card.querySelector('.tunnel-changed');
    changed.hidden = !profile.pendingChanges;
    changed.textContent = '配置已修改，重启后生效';
    notice(card.querySelector('.tunnel-error'), profile.lastError || '', 'error');
    const grid = $('#tunnel-grid');
    if (grid.children[index] !== card) grid.insertBefore(card, grid.children[index] || null);
  }
}

function createTunnelCard(id) {
  const card = element('article', undefined, 'server-card tunnel-card');
  const head = element('div', undefined, 'card-heading');
  const mark = element('span', undefined, 'server-icon'); mark.append(icon('plug'));
  const status = element('span', undefined, 'connection-status tag'); status.setAttribute('role', 'status');
  head.append(mark, status);
  const name = element('h2', undefined, 'tunnel-name server-alias');
  const server = element('p', undefined, 'tunnel-server');
  const route = element('dl', undefined, 'tunnel-route');
  for (const [label, className] of [['本地', 'tunnel-local'], ['目标', 'tunnel-target']]) {
    const row = element('div'); row.append(element('dt', label), element('dd', undefined, className)); route.append(row);
  }
  const changed = element('p', undefined, 'tunnel-changed form-help');
  const error = element('div', undefined, 'tunnel-error notice error'); error.setAttribute('role', 'status');
  const current = () => tunnelState?.tunnels.find((item) => item.tunnelId === id);
  const controls = element('div', undefined, 'card-actions tunnel-actions');
  const toggle = action('启动', () => { const profile = current(); if (profile) void changeTunnel(profile, ['opening', 'listening'].includes(profile.status) ? 'stop' : 'start'); }, 'test-connection');
  toggle.dataset.action = 'toggle';
  const restart = action('重启并应用', () => { const profile = current(); if (profile) void changeTunnel(profile, 'restart'); }); restart.dataset.action = 'restart';
  const edit = action('', () => { const profile = current(); if (profile) openTunnelEditor(profile); }, 'icon-button quiet');
  edit.dataset.action = 'edit'; edit.append(icon('edit')); edit.setAttribute('aria-label', '编辑隧道');
  const remove = action('', () => { const profile = current(); if (profile) void deleteTunnel(profile); }, 'icon-button quiet danger-text');
  remove.dataset.action = 'delete'; remove.append(icon('trash')); remove.setAttribute('aria-label', '删除隧道');
  controls.append(toggle, restart, edit, remove);
  card.append(head, name, server, route, changed, error, controls);
  return card;
}

/** 配置版本绑定到编辑开始时；轮询不会悄悄更新草稿版本，避免覆盖 MCP 或其他页面的修改。 */
function openTunnelEditor(profile) {
  if (!state || !tunnelState) return;
  editingTunnel = profile;
  tunnelRevision = tunnelState.revision;
  $('#tunnel-form').reset();
  $('#tunnel-editor-title').textContent = profile ? '编辑隧道' : '添加隧道';
  const select = $('#tunnel-server'); select.replaceChildren();
  for (const server of state.servers) { const option = element('option', server.alias); option.value = server.alias; select.append(option); }
  for (const [field, value] of [['name', profile?.name || ''], ['server', profile?.server || state.servers[0]?.alias || ''], ['host', profile?.remoteHost || '127.0.0.1'], ['remote-port', profile?.remotePort || ''], ['local-port', profile?.localPort ?? 0]]) $(`#tunnel-${field}`).value = value;
  $('#tunnel-edit-help').hidden = profile?.status !== 'listening';
  $('#save-start-tunnel').hidden = ['listening', 'opening'].includes(profile?.status);
  notice($('#tunnel-form-feedback'), '');
  $('#tunnel-dialog').showModal();
}

function closeTunnelEditor() { if (!tunnelFormBusy) $('#tunnel-dialog').close(); }

async function submitTunnel(start) {
  if (tunnelFormBusy || !$('#tunnel-form').reportValidity()) return;
  const draft = { ...(editingTunnel ? { tunnelId: editingTunnel.tunnelId } : {}), revision: tunnelRevision,
    name: $('#tunnel-name').value, server: $('#tunnel-server').value, remoteHost: $('#tunnel-host').value,
    remotePort: Number($('#tunnel-remote-port').value), localPort: Number($('#tunnel-local-port').value) };
  tunnelFormBusy = true;
  $('#tunnel-form').setAttribute('aria-busy', 'true');
  for (const node of $('#tunnel-form').querySelectorAll('input, select, button')) node.disabled = true;
  notice($('#tunnel-form-feedback'), start ? '正在保存并启动隧道…' : '正在保存…', 'info');
  let saved = false;
  try {
    const result = await api('/api/tunnels/save', draft);
    // 启动失败时仍保留已经保存的 ID，用户重试不会再新增一条重复配置。
    tunnelState = result; editingTunnel = result.tunnel; tunnelRevision = result.revision;
    if (start) await api('/api/tunnels/start', { tunnelId: result.tunnel.tunnelId });
    saved = true;
    toast(start ? '隧道已启动，本地地址已显示在列表中。' : '隧道配置已保存。');
  } catch (error) { notice($('#tunnel-form-feedback'), error.message, 'error'); }
  finally {
    tunnelFormBusy = false;
    $('#tunnel-form').removeAttribute('aria-busy');
    for (const node of $('#tunnel-form').querySelectorAll('input, select, button')) node.disabled = false;
    if (saved) closeTunnelEditor();
    await refreshTunnels();
  }
}

/** 重启是显式动作，会中断原连接；普通保存不自动重启运行实例。 */
async function changeTunnel(profile, operation) {
  if (tunnelPending.has(profile.tunnelId)) return;
  tunnelPending.add(profile.tunnelId); renderTunnels();
  try {
    if (operation === 'restart') await api('/api/tunnels/stop', { tunnelId: profile.tunnelId });
    await api(`/api/tunnels/${operation === 'restart' ? 'start' : operation}`, { tunnelId: profile.tunnelId });
    toast(operation === 'stop' ? '隧道已停止。' : '隧道已启动。');
  } catch (error) { toast(error.message, true); }
  finally { tunnelPending.delete(profile.tunnelId); await refreshTunnels(); }
}

async function deleteTunnel(profile) {
  if (!await ask(`删除“${profile.name}”？`, '将停止此隧道并删除配置，正在使用它的连接会中断。', '删除隧道')) return;
  try { await api('/api/tunnels/delete', { tunnelId: profile.tunnelId, revision: tunnelState.revision }); toast('隧道已删除。'); }
  catch (error) { toast(error.message, true); }
  await refreshTunnels();
}

$('#nav-servers').addEventListener('click', () => showView('servers'));
$('#nav-tunnels').addEventListener('click', () => showView('tunnels'));
for (const selector of ['#add-tunnel', '#empty-add-tunnel']) $(selector).addEventListener('click', () => openTunnelEditor());
for (const selector of ['#close-tunnel-editor', '#cancel-tunnel-editor']) $(selector).addEventListener('click', closeTunnelEditor);
$('#tunnel-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeTunnelEditor(); });
$('#tunnel-form').addEventListener('submit', (event) => { event.preventDefault(); void submitTunnel(false); });
$('#save-start-tunnel').addEventListener('click', () => { void submitTunnel(true); });
$('#refresh-tunnels').addEventListener('click', () => { void refreshTunnels(); });
setInterval(() => { if (!document.hidden && !$('#tunnels-page').hidden) void refreshTunnels(); }, 3000);
for (const selector of ['#open-updates', '#show-update-details']) $(selector).addEventListener('click', () => $('#updates-dialog').showModal());
$('#close-updates').addEventListener('click', () => $('#updates-dialog').close());
$('#check-updates').addEventListener('click', () => { void refreshUpdates(true); });
$('#copy-update-command').addEventListener('click', () => { void copySnippet(updateState?.updateCommand, '#update-command', '更新命令已复制。'); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && updateState?.status === 'checking') void refreshUpdates(); });
void refresh();
void refreshUpdates();
