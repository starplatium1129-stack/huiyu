# 运行时业务边界与前端契约

## 依赖方向

拆分前，聊天通过通道发送消息，通道又调用聊天生成回复。生成服务与控制服务也互相持有引用。直接搬走整个目录会让业务包依赖主程序。

现在由 `huiyu-runtime` 持有应用状态、HTTP 路由组合、工作区和跨服务调度。下表只列出工作区内的直接依赖，可在 `runtime-rs` 运行 `cargo tree --workspace --depth 1 -e normal` 核对。

| 包 | 职责 | 直接依赖（省略 huiyu-） |
| --- | --- | --- |
| huiyu-chat | 提示词、请求校验、聊天服务商、账号和流式解码 | core、storage、catalog |
| huiyu-channels | QQ 网关与收发、微信消息与校验、通道配置读写 | core、storage |
| huiyu-media | 帧编码、音频解析、视频转码、风格资源和输出类型 | core、catalog |
| huiyu-images | 图像输入校验、原生模型计划、资源就绪与执行适配 | core、catalog、inference、media、storage |
| huiyu-voice | GPT-SoVITS / VoxCPM / Irodori 工作进程、请求许可、语音配置与输入校验 | core、inference |
| huiyu-control | 可恢复操作日志、状态转换、语音共存预算与日志读取 | core、catalog、contracts |
| huiyu-inference | 生成队列、原生执行器、ONNX、ComfyUI 与生成路由 | core、storage、catalog、resources、media |
| huiyu-contracts | HTTP DTO、开发期生成 TypeScript 声明及响应校验 | 无 |

聊天和通道由主程序的 `chat/channel_turn.rs` 连接。QQ 网关通过 `GatewayHost` 获取启动文件、报告状态和检查配对。图像任务、视频任务、语音的 HTTP 入口，以及控制面板的进程编排仍在主程序中。语音请求的排队、云端并发和预执行抢占属于网关的语音调度器；工作进程只接收已经取得的许可，直至合成任务结束。

启动时先从图像作用域取出独立的 GPU 放行句柄，再构造控制服务，最后把控制端口交给各生成作用域。放行句柄只共享引擎、信号量和退出跟踪。控制服务弱持有这份能力凭据，而不是图像服务：作用域被撤销时不会延长引擎寿命，也不会把“图像运行时未接入”误报为“运行时已关闭”。聊天和语音保留原先的显存放行顺序与许可寿命；缺少图像作用域、但配置为本机原生绘图或原生视频时，聊天交接仍返回 503。远程绘图只向控制服务提供可用性探测。

图像和通用生成作用域在构造时接收 `InferenceControl` 与预执行协调器，视频作用域只接收控制端口。语音控制权限按合成请求传入，不写入 HTTP 请求体和语音缓存，也不长期保存在工作进程里。控制服务仅通过 `VramPressureSignal` 取消占用显存的预执行，聊天通过 `VoiceSink` 请求语音预合成。测试夹具由主程序的开发依赖启用。

Irodori-TTS 是可选的本机日语路线。运行器和 v5 Small MF Q8_0 权重由安装清单固定；只有固定的 CPU 子进程完成协议握手和预热才显示就绪。启用前需明确为角色采用工作区内的日语参考 WAV，不移植 Vox LoRA、不改旧配置或默认引擎。默认以完整 WAV 播放，显式 PCM 接口检测断流且不缓存截断音频，不自动联网翻译或回退到其他引擎。

修改聊天协议后可单独运行 `cargo check -p huiyu-chat`，完整应用检查仍需检查依赖它的主程序。运行 `cargo test --workspace` 覆盖已移入各包的测试。

## 更新前端类型

1. 在 Rust 中修改 DTO 或 Tauri 命令。任务和 IPC 类型在 `crates/huiyu-contracts/src/main.rs` 登记，HTTP 类型在同目录 `http_codegen.rs` 登记源文件、Rust/TS 名称和读写方向。命令还需在桌面入口注册。
2. 在仓库根目录运行 `npm run contracts:generate`，一并提交 `types/runtime.generated.ts`（任务/IPC）和 `types/runtime-http.generated.ts`（HTTP）。生成器读取 Rust 语法树和 Serde 命名规则，忽略 Tauri 注入的窗口、应用句柄和状态参数。命令结果只描述成功值，原有异常仍由调用方处理。
3. 在类型层组合旧版本兼容字段。桌面调用通过 `src/platform/desktop/hostApi.ts` 的 `invokeCommand` 检查参数和返回值。保留运行时校验和旧响应解码。
4. 运行 `npm run contracts:generate -- --check` 检查生成文件是否同步。全量检查也执行此步骤。

HTTP 服务器只依赖 DTO 库，不启用 `codegen`。HTTP 写入声明尊重 Serde 的别名、默认值及可空字段；读取声明区分「省略」和「明确为 null」，并生成无依赖的结构校验。目录授权、回执身份、状态码、必填非空等业务规则仍在原调用方校验。配置保存先按 JSON 键是否存在合并旧值，不能用默认值替代被旧客户端省略的字段。

目前支持具名结构体、无载荷枚举、常用容器和默认命名的 Tauri 命令。新增自定义序列化、带数据的枚举或其他类型时，先扩展生成器并核对真实 JSON。Rust 整数按现有 JSON 调用方式映射到 TypeScript 的 number，调用方仍需遵守安全整数范围。

## 聊天改动的增量编译实测

2026-12-14，同一台 Windows x64 机器，Cargo 1.97.1，默认 dev 配置。对比 `2812bdb05` 和 `4d2cea227`，两版各用独立目录和缓存。每条命令先在两个目录各预热一次，预热和最后恢复源文件的构建均不计入数据。

在各自的 `runtime-rs` 目录中，分别编辑旧版 `src/chat/compatible.rs` 和新版 `crates/huiyu-chat/src/chat/compatible.rs`。仅在临时测试期间给唯一的 `HOST_CONFIG_MISSING` 字符串依次追加 1、2、3，每轮从原始文件生成。按旧新、新旧、旧新的顺序执行命令，测量启动 Cargo 到成功退出的墙钟时间。每组完成后还原源码并重新编译。

| 命令 | 旧版三轮（秒） | 新版三轮（秒） | 中位数变化 |
| --- | --- | --- | --- |
| `cargo check --locked -j 4` | 7.069 / 4.727 / 4.660 | 6.172 / 4.029 / 4.031 | 4.727 → 4.031，缩短 14.7% |
| `cargo build --locked -j 4` | 17.769 / 11.502 / 11.706 | 14.672 / 10.965 / 9.617 | 11.706 → 10.965，缩短 6.3% |

新版三轮均只重新编译 `huiyu-chat` 和 `huiyu-runtime`，主程序仍需链接。共享机器负载会影响耗时。数据只覆盖这次聊天适配器改动，不能推算冷构建、发布构建或推理速度。
