# 参与贡献

感谢你愿意为 Rex SSH MCP 做贡献。

## 开始开发

1. Fork 并克隆仓库。
2. 安装 Node.js 22 或更高版本。
3. 运行 `npm ci` 安装锁定版本的依赖。
4. 从 `main` 创建一个主题分支。
5. 修改完成后运行 `npm test` 和 `npm run check:package`。

运行测试不需要真实服务器：测试套件会启动本机环回 SSH/SFTP 服务。DPAPI 往返测试只在 Windows 上执行。

服务器配置统一通过 `npm run web` 管理，默认数据目录为用户目录的 `.rex-ssh-mcp`；隔离开发环境请显式设置 `REX_SSH_MCP_HOME`。构建会清空并重新生成 `dist`，不要在该目录存放需要保留的文件。发布包检查使用隔离目录，不读取真实服务器或 Codex 配置。

## 提交变更

- 一个 Pull Request 尽量只解决一个明确问题。
- 新行为应补充或更新测试。
- 保持 TypeScript 严格类型检查通过。
- 代码中的关键安全边界、异常处理和兼容性约束请添加清晰的中文注释。
- 如果变更影响安装、配置、工具参数或安全行为，请同步更新中英文 README。
- Pull Request 描述应说明变更原因、验证方式和可能影响。

## 发布到 npm

仓库通过 [Publish to npm](.github/workflows/publish.yml) 工作流，在发布正式 GitHub Release 后自动发布 `@lunix1024/rex-ssh-mcp`。流程先在 Windows 上完成测试与发布包检查，再在 Linux 上通过 `npm publish` 的生命周期钩子完成同样的检查、构建和发布。

### 首次关联 npm

包维护者在 [npm 包设置](https://www.npmjs.com/package/@lunix1024/rex-ssh-mcp/access) 中找到 **Trusted publishing**，选择 **GitHub Actions**，填写：

| 字段 | 值 |
| --- | --- |
| Organization or user | `lunix1024` |
| Repository | `rex-ssh-mcp` |
| Workflow filename | `publish.yml`（仅文件名） |
| Environment name | 留空 |
| Allowed actions | 允许 `npm publish` 直接发布 |

保存后，GitHub Actions 使用 OIDC 短期凭据发布，无需添加 `NPM_TOKEN` Secret。工作流使用 GitHub 托管运行器、Node.js 24 和支持可信发布的 npm 11。新建的可信发布关联须在两天内首次成功发布；如果关联过期，删除后重新创建。详见 [npm 可信发布文档](https://docs.npmjs.com/trusted-publishers/)。

### 发布新版本

1. 修改完成后运行 `npm test` 和 `npm run check:package`。
2. 使用 `npm version patch --no-git-tag-version` 更新 `package.json` 和 `package-lock.json`；按需将 `patch` 改为 `minor` 或 `major`。
3. 提交并推送版本变更及发布工作流，提交说明使用中文。
4. 在 GitHub 创建并发布正式 Release，选择包含上述变更的提交，标签必须是 `v` 加包版本，例如 `v2.0.1`。
5. 在 GitHub Actions 查看 **Publish to npm**；成功后 npm 上出现对应版本。

只创建标签、保存 Release 草稿或发布预发布版本不会上传 npm。工作流不会自动递增版本号；标签与 `package.json` 版本不一致时会终止发布。npm 上已存在的版本号不能覆盖，下一次发布必须使用新版本。

## 敏感信息

禁止提交以下内容：

- `servers.json` 或其他真实服务器配置；
- `.env`、密码、令牌、私钥和连接凭据；
- `logs/` 下的运行日志；
- 能够识别私人基础设施的主机名、IP 地址或用户名。

测试和文档请使用 `example.com`、`192.0.2.0/24` 等保留示例值。安全漏洞请按照 [SECURITY.md](SECURITY.md) 私下报告，不要创建公开 Issue。
