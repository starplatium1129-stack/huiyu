# 项目状态

维护当前源码、发行版本、已登记安装与能力边界。

## 源码与本机安装

| 层次 | 当前状态 | 说明 |
| --- | --- | --- |
| 源码版本 | [package.json](../package.json) | 工作区改动以 Git 为准 |
| 发行说明 | [版本索引](INDEX.md#发行说明) | 公开发行以 [GitHub Releases](https://github.com/starplatium1129-stack/huiyu/releases) 为准 |
| 桌面构建与部署 | `main` 分支统一使用根目录 `deploy-desktop.bat` 增量同步或安装包构建 | 原生窗口绑定、模型与内容资源受控同步 |
| 数据工作区边界 | 开发权威为 `runtime/content/catalog.sqlite`，用户数据独立存于 SQLite 工作区 | 源码快照与本地用户资料来源隔离、互不覆盖 |
| 桌面实现 | Tauri 2 宿主、Rust 网关、原生 Live2D 线程渲染 | 参见 [桌面接入](architecture/DESKTOP-INTEGRATION-DESIGN.md) 与 [原生运行时](guides/desktop/live2d-native-runtime.md) |

## 现行能力与边界

| 范围 | 已实现能力 | 边界与说明 |
| --- | --- | --- |
| **持久化与任务** | Web 保留 IndexedDB；桌面版由 Rust/SQLite 权威管理；任务生命周期独立于前端页面 | 历史旧库与跨机器迁移按 [Workspace 契约](architecture/WORKSPACE-MIGRATION-DESIGN.md) 执行 |
| **创作引擎** | Anima、Krea 2、Qwen 与 MOSS 生图，另有换装、蓝图与视频分镜。保留旧 SD 任务与作品查询 | [模型指南](guides/setup-and-models.md)与[原生绘图连接](guides/independent-inference.md#在另一台绘遇上使用原生绘图) |
| **受管绘图与反推** | 控制室一键准备独立运行库与 PixAI 反推环境，逐项下载校验并支持断点续传 | 首次运行需检查硬件显存是否满足要求 |
| **AMD 核显支持** | 实验性支持 Windows AMD Portable v0.39.0（分块注意力与低显存模式） | 已验证 Radeon 880M 基本可用性，画质与性能需实测 |
| **独立 Anima 推理** | 内置 TeaCache 加速，NVIDIA 显存充足时自动常驻，紧张时分层计算 | 可手选常驻或分层卸载，见[显存策略](guides/independent-inference.md#7-显存策略与进程生命周期) |
| **Krea 2 Turbo INT8 ConvRot** | 本地校验导入、双风格 LoRA 和可调正负强度 | RTX 4070 Ti SUPER 已完成 Kitchen 宽屏 8 步、PyTorch INT8 出图、调强度复用及取消恢复。8 GiB 显卡待实机验证。[导入与风格设置](guides/independent-inference.md) |
| **内容与短片创作** | 极简点选套图换装（`outfit` 差分与星型锚定）、记录 API、修订历史、批量 Patch 与定向导出；桌面整片导出支持配音/超分/插帧 | [维护手册](maintenance.md) · [视频工作流](guides/video/video-ai-storyboard.md) |
| **角色房间与酒馆** | 支持角色卡 CRUD 与 Tavern V2 JSON/PNG 导入导出、增强世界书（正则/全词/位置注入/递归扫描/预算）、多用户人格、滚动剧情摘要、好感与 `<status>` 双向同步、6 表情立绘与单句配图、动态房间背景 | 兼容 API、Ollama、llama.cpp 与 [Muse/QQ 通道](guides/remote-and-muse.md) |
| **界面与桌面陪伴** | Vue 3 + Pinia，全功能双主题，独立聊天窗，浏览器/原生双后端 Live2D 与像素级动态穿透 | 隐藏桌宠自动释放 GPU 资源与上下文 |
| **桌面交付** | 源码/产物 SHA-256 绑定，支持 full 完整包与快速增量升级包 | 部署统一通过 `deploy-desktop.bat` |

## 关联入口

- [维护手册](maintenance.md)：`catalog.sqlite` 工作权威、`data/catalog/` 快照与参考分片管理。
- [工作流](workflow.md)：日常命令与门禁构建。
- [未来规划](roadmap.md)：待办与后续演进。
- [文档索引](INDEX.md)：完整文档目录。
