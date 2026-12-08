# npm 发布

GitHub Release 中的安装包也是交给 npm 的制品。发布 Action 会下载该包，检查 GitHub 提供的 SHA-256，并从同一标签重新构建，核对包内文件。

## 首次发布

使用具有 `@mearl` 发布权限的 npm 账号登录。在仓库根目录运行：

```sh
npm login --auth-type=web --registry=https://registry.npmjs.org
gh release download v0.1.0-beta.1 --pattern 'mearl-provider-mobile-0.1.0-beta.1.tgz'
node scripts/publish-package.mjs mearl-provider-mobile-0.1.0-beta.1.tgz 0.1.0-beta.1
```

包出现在 npm 后，在包的 Settings → Trusted publishing 添加 GitHub Actions：

| 字段 | 值 |
| --- | --- |
| Organization or user | `mearlhq` |
| Repository | `provider-mobile` |
| Workflow filename | `publish.yml` |
| Environment name | `npm` |
| Allowed actions | 允许 `npm publish` |

在首次用 Action 发新版本前设置此授权。npm 要求新授权在两天内完成一次成功的发布。若授权过期，删除后重新添加。发布提交后，npm 可能要几分钟才能提供安装，Action 会等待注册表返回制品校验值。

## 后续发布

正式大版本和小版本（`X.Y.0`）单独提交版本变更，提交标题用 `chore: v<version>`，版本与 `package.json` 一致。补丁版和 Beta 版把版本变更放在对应的修复或功能提交中。

准备带安装包的 GitHub Release，再运行 Actions → **Publish to npm**。填写去掉开头 `v` 的版本号。默认只验证制品，勾选 `publish` 后会发布到 npm。预览版使用 `beta`，正式版使用 `latest`。

# npm publishing

The GitHub Release archive is the npm artifact. The workflow verifies GitHub's SHA-256, rebuilds from the release tag, and compares the package contents before publishing.

## First publish

Sign in with an npm account that can publish in the `@mearl` scope. From the repository root, run:

```sh
npm login --auth-type=web --registry=https://registry.npmjs.org
gh release download v0.1.0-beta.1 --pattern 'mearl-provider-mobile-0.1.0-beta.1.tgz'
node scripts/publish-package.mjs mearl-provider-mobile-0.1.0-beta.1.tgz 0.1.0-beta.1
```

Once the package appears on npm, add a GitHub Actions trusted publisher in the package's settings. Use organization `mearlhq`, repository `provider-mobile`, workflow `publish.yml`, and environment `npm`. Enable `npm publish`.

Set up this authorization when the first release through Actions is ready. npm requires a successful publish within two days of creating the authorization. If it expires, remove it and add it again. The workflow waits for the registry to report the artifact integrity while npm processes the upload.

## Later releases

Commit each stable major or minor version bump (`X.Y.0`) separately as `chore: v<version>`. Match the version in `package.json`. Include patch and beta version bumps in the corresponding change commit.

Create a GitHub Release with its package archive, then run **Publish to npm** in Actions. Enter the version without the `v` prefix. The workflow verifies the artifact by default. Select `publish` to publish it to npm. Beta versions publish to `beta` and stable versions publish to `latest`.
