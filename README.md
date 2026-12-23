# 开包 · 手机本地解压

开包是一个中文 PWA。选择手机里的压缩包后，可以搜索文件、单独保存文件，或将所选文件重新打包为 ZIP 下载。批量导出保留所选文件的相对路径。应用在设备本地解压，离线缓存只保存应用资源和内置示例。

压缩包里还有压缩包时，点文件旁的「打开内层」即可继续解压。「返回上一层」保留该层的搜索和勾选状态。

视频和音频旁的「播放」以及图片、PDF、文本旁的「预览」都在页面内打开。也可以直接通过「选择文件」打开这些文件。页面支持 MP4、WebM、MOV、MP3、M4A、WAV、常见图片、PDF、TXT、Markdown、CSV、JSON 等。视频和音频能否播放由浏览器的编解码支持决定。PDF 预览最多 64 MiB，较大的文本显示前 512 KiB。HTML 和 SVG 以纯文本显示。

## 支持的格式

| 格式 | 支持范围 |
| --- | --- |
| DZIP | 「解压专家」生成的未加密 UA 格式，以及《巫师 2》REDengine v2 普通资源包 |
| ZIP | 普通、未加密的 ZIP |
| 7z、RAR | 单卷、未加密的常见压缩包 |
| TAR、TAR.GZ / TGZ、GZIP | TAR 归档、GZIP 压缩的 TAR、单文件 GZIP |

手机端限制为每个压缩包 128 MiB、单次解压输出 192 MiB、每层最多 10,000 个条目。可以从外包再进入最多 8 层，打开各层的归档数据累计最多 192 MiB。其他软件生成的 .dzip 可能采用不同格式，需用样本确认。

## 电脑上预览

解开部署包。在终端进入含有 index.html 的 kaibao 目录，执行以下命令。

~~~powershell
python -m http.server 8765 --bind 127.0.0.1
~~~

在浏览器打开 [本机预览](http://127.0.0.1:8765/)，点「试用示例」即可体验。

## 手机使用

1. 将 kaibao 目录中的文件原样放到任一支持 HTTPS 的静态站点，保留 assets 和 vendor 目录。
2. 用手机浏览器打开站点。iPhone 可在 Safari 中点「分享」→「添加到主屏幕」。Android 可在 Chrome 中点「安装应用」或使用浏览器菜单。
3. 页面显示「离线资源已就绪」后，可以断网打开和解压。手机浏览器在保存文件时会显示下载操作，支持系统分享的设备也可以在保存窗口中点「分享」。

安装条件和浏览器入口见 [MDN 的 PWA 安装指南](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)。

## 网页版和 PWA 更新

在「离线可用」下方查看当前页面的资源版本，点「检查更新」可立即检查。打开页面、切回前台或恢复网络时会自动检查，持续使用时每 30 分钟检查一次。新版缓存完成后，页面顶部和版本卡片会出现「立即更新」。确认后会刷新页面并关闭当前文件，也可以继续使用，等下次打开时生效。

首次从旧版升级时，联网打开站点，等待离线资源下载完成，再刷新一次。旧页面本身没有版本卡片。

本站直接部署静态文件。每次发布网页改动时，同一提交中将 [web-version.js](web-version.js) 的 `KAIBAO_REVISION` 改为更大的整数。在线性 `main` 上可用 `git rev-list --count HEAD` 的结果加一，与本次 iOS 网页资源编号保持一致。页面和 Service Worker 共用这个编号，若有新增离线文件，还要加入 [sw.js](sw.js) 的资源列表。

## 用 GitHub Actions 构建 iOS 安装包

工作流位于 [.github/workflows/ios.yml](.github/workflows/ios.yml)。应用名为「开包」，标识为 `com.ren036.kaibao`。GitHub 的 macOS 运行器通过 Capacitor 和 Xcode 编译真机版，构建无签名 IPA 无需配置 Apple 证书或密钥。

- **手动构建**　工作流合入默认分支后，在 GitHub 仓库选择 **Actions → Build iOS IPA → Run workflow**，选好分支后运行。
- **自动构建**　推送以 `v` 开头的版本标签即可触发。在准备发布的提交上执行以下命令，每次使用新的版本号。

~~~shell
git tag v1.0.0
git push origin v1.0.0
~~~

登录 GitHub，在成功的运行页面底部 **Artifacts** 下载 `Kaibao-unsigned.ipa`，文件保留 7 天。用 Sideloadly 等工具签名后安装到 iPhone。更新时使用相同的签名账号和应用标识。

安装后可在飞行模式下点「试用示例」，选择文件预览，再点「保存或分享」→「存储到文件」。也可以勾选多个文件，导出 ZIP 并重新打开核对内容。

## iOS 热更新

首次使用需要安装带热更新组件的 IPA。打开「开包」，在「离线可用」下方查看网页资源版本。启动时应用自动检查 GitHub Releases，也可以点「检查更新」。新包校验通过后，点「立即更新」并确认会关闭当前文件并重新加载，也可以等到下次彻底退出再打开。离线时仍能用本地版本解压。

推送网页代码、资源或 iOS 构建配置到 `main` 时，[Publish iOS web update](.github/workflows/web-update.yml) 会在 Linux 上生成并发布 `Kaibao-web.zip`。也可以选择 `main` 手动运行。版本号 R 取自完整 Git 历史的提交计数。发布工作流使用仓库自带的 `GITHUB_TOKEN`，需要允许写入仓库内容。请保留热更新包为 GitHub 上的 Latest Release。

应用从 `ren036/kaibao` 读取最新发布信息，校验构建配置指纹和 GitHub 提供的 SHA-256。改动原生配置、依赖锁文件或原生构建脚本时，需要重打 IPA。网页启动后若在前台 15 秒内未完成初始化，原生插件会退回 IPA 内置版本，并跳过这个故障包。可将修复提交到 `main` 发布新版本。热更新不延长 iOS 签名有效期。

## 开源依赖

- [zip.js 2.8.21](https://github.com/gildas-lormeau/zip.js) 读取 ZIP 和未加密的 UA DZIP 数据。
- [libarchive.js 2.0.2](https://github.com/nika-begiashvili/libarchivejs) 的 WebAssembly 组件读取 7z、RAR 和 TAR。
- [PDF.js 6.5.438](https://github.com/mozilla/pdf.js) 在本地渲染 PDF 页面。
- REDengine DZIP 的普通资源包布局参考 [Gibbed.RED](https://github.com/gibbed/Gibbed.RED)。

依赖的许可证位于 vendor 目录。
