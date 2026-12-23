# 离线解码模块

前端直接加载仓库里的 `vendor/codecs.wasm`，日常预览和 iOS 打包无需 Rust。此目录的源码仅用于更新 ACE、LHA/LZH 和 LZ4 解码器。

在本目录使用 Rust 1.100.1 和 Node.js 26 构建。依赖版本由 Cargo.lock 和下面的 Binaryen 版本固定。

~~~sh
rustup target add wasm32-unknown-unknown
cargo build --locked --release --target wasm32-unknown-unknown
npm install --no-save --no-package-lock --ignore-scripts binaryen@123.0.0
node strip.mjs target/wasm32-unknown-unknown/release/kaibao_codecs.wasm ../../vendor/codecs.wasm
~~~

每次读取创建一个独立实例。宿主通过 `allocate` 提供输入和密码缓冲区，以 `decode` 选择帧解码或归档读取。返回 0 表示成功，1 表示格式或数据错误，2 表示需要密码或密码不正确，3 表示达到限制。实例只导入 `env.emit`，逐条将文件交给 Worker 检查路径并在内存中暂存。整包成功后才提交文件库事务。

`decode` 第五个参数为本次可输出的字节数。解码器按此值与 192 MiB 中较小者限制解压，LZ4 按流限制读取，ACE 和 LHA 在读取条目前检查剩余预算。

更新模块时同步检查 `vendor/` 中的依赖许可证，更新网页资源版本，并验证普通、加密、空文件、目录和损坏样本。
