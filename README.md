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

## 开源依赖

- [zip.js 2.8.21](https://github.com/gildas-lormeau/zip.js) 读取 ZIP 和未加密的 UA DZIP 数据。
- [libarchive.js 2.0.2](https://github.com/nika-begiashvili/libarchivejs) 的 WebAssembly 组件读取 7z、RAR 和 TAR。
- [PDF.js 6.5.438](https://github.com/mozilla/pdf.js) 在本地渲染 PDF 页面。
- REDengine DZIP 的普通资源包布局参考 [Gibbed.RED](https://github.com/gibbed/Gibbed.RED)。

依赖的许可证位于 vendor 目录。
