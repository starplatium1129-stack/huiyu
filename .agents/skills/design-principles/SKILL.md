---
name: design-principles
description: >-
  Project-specific architectural and engineering principles distilled from AI-CG-Studio
  and its last 30 merged PRs (#73–#108 plus post-#108 main commits). Load before choosing
  between two implementation approaches, reviewing designs, or resolving engineering tradeoffs.
---

# 绘遇 · AI-CG-Studio 设计原则（Design Principles）

> 基于仓内源码、机械门禁与最近 30 个已合并 PR（#73–#108 及 `main` 截至 `e3d4391bc` 的近期提交）提炼。二选一时按以下 8 条拍板；**硬约束**优先于风格偏好。

1. **机械门禁优先于口头规范 [硬约束]**：凡是会反复踩坑的约束，优先落成类型、ESLint、契约测试或构建预算，不靠散文文档提醒（2026-12-25 盲法消融显示 18/18 次运行零打开仓内工程文档）。
   - 代码例：`scripts/lib/module-boundaries.mts`（`huiyu/module-boundaries` 阻断跨层导入）、`scripts/maintenance/lint-ui-contracts.ts`（`DESIGN.md` ↔ CSS 令牌对账）、`types/runtime.generated.ts`（`huiyu-contracts` 生成 Rust→TS 契约，PR #101、commit `cc4637843`）。

2. **用户数据与旧字段无损只读保留 [硬约束]**：升级 schema、读取历史记录或导出导入时，保留旧数据与无法识别的原始字段；修复/迁移类操作默认只读预览、显式 `--apply` 才写入，绝不静默丢弃或改写用户已保存资产与手选参数。
   - 代码例：`src/utils/historyRecipe.ts` 的 `parseHistoryRecipe`（只读投影不改写原记录，未知引擎显式返回 `{ ok: false }`）；PR #89（换角色不自动改用户手选底模）；`scripts/workflow.ts`（维护类脚本默认只读预览）。

3. **超时不自动重发，靠任务收据与幂等状态恢复 [硬约束]**：网络、推理、下载或写操作遇超时、断线或切页时，一律按原 `taskId` / 强 ETag / 断点收据重读与对账，严禁自动重发；新结果未确认可读前绝不先清空已有成片。
   - 代码例：`types/runtime.generated.ts` 的 `TaskRecord`（`requestKey`、`recoveryState`、`submissionIntentAt`、`upstreamSettled`）；PR #93/#89/#82（MOSS 切页恢复原任务收据）；PR #96（`desktop-tauri/src-tauri/src/updater_cmd/download.rs` 缺失强 ETag 时禁发空 `If-Range`）；`scripts/lib/generation-candidates.ts`（未知提交仅在显式 `--retry-unknown` 时重投）。

4. **同口径实测证伪，保 bit-exact 且留优雅回退**：性能改动必须用同机同口径对照数据（图像/文件校验 `max_diff = 0` 或 SHA-256 一致）证明收益，否则直接放弃并将负面结论写入 `docs/benchmarks.md §4`；所有快路径（SHM、Worker、WebGL2、DirectStorage、CUDA）都保留安全回退，不以牺牲正确性或取消响应换速度。
   - 代码例：`docs/benchmarks.md §4`（实测证伪并否决 `sd.cpp` 微批、Anima 保存重叠、MOSS INT8 分块、手写 AVX2 `Up` 过滤与软件 WebGL2）；`src/utils/webviewShmProtocol.ts`（SHM + seqlock 校验失败自动回退 HTTP）；PR #95（Worker/OffscreenCanvas 不可用回退主线程）。

5. **重计算离主线程，重依赖挡在懒加载边界后**：图像编解码、PSD 解析、粒子/图库导出与大目录解析放进 Dedicated Worker 或原生进程；重型三方包（`ag-psd`、`@ikijs/*`、`wl-live2d`、`photoswipe`、`@vue-flow/core` 及 `en`/`ja` 语言包）必须走动态 `import()`，不进入首屏静态闭包。
   - 代码例：`scripts/maintenance/first-screen-deps.ts` + `scripts/maintenance/check-bundle-budget.ts`（从 Rollup 模块图审计首页闭包，PR #95）；`src/anime25d/psdIkiLauncher.ts` + `src/anime25d/psdIki.worker.ts`（主线程入口 477.5 → 1.34 KiB）；`src/workers/`。

6. **单一真相源，零拷贝与单遍流式优先**：配置、清单、令牌与打包产物保持单一权威源（`DESIGN.md`、`seed.sqlite`、嵌入只读清单、共享 CUDA 运行时）；热路径优先零 DOM/零分配/单遍流式处理并同步清理确证死代码与冗余副本。
   - 代码例：`runtime-rs/crates/huiyu-catalog/src/catalog/views.rs`（`RawValue` 零 DOM 响应，commit `1ae681936`）；`runtime-rs/crates/huiyu-media/src/transcode.rs`（零分配 `BoxCursor`，commit `3f58bbe89`）；`scripts/lib/streaming-zip64.ts`（单遍 ZIP64 兼算 SHA-256）；PR #102 & `ce909f193`（去重 `Bin/huiyu-cli.exe` 并将只读 JSON 收拢进嵌入清单与 `seed.sqlite`）。

7. **故障局部化，前台交互受显存与锁隔离保护**：锁中毒、C++ FFI 越界、单进程崩溃或后台预热绝不能级联拖垮主运行时或挤爆前台显存；显存回收与错误边界用纯逻辑调度与可恢复保护收口，对外报错提供三语本地化与明确恢复指引。
   - 代码例：`runtime-rs/crates/huiyu-core/src/mutex.rs`（`RecoverMutex`/`RecoverRwLock`，PR #98）；`runtime-rs/crates/huiyu-control/src/vram_scheduler.rs`（按 Foreground > CoexistingResident > BackgroundPrewarm 回收显存，PR #100）；`desktop-tauri/native-live2d/csrc/live2d_model.cpp` 与 `tools/voxcpm-native/worker.hpp`（PR #97）；`src/api/client.ts`（三语错误翻译，PR #105）；`runtime-rs/Cargo.toml` 保留 `panic = "unwind"`。

8. **严守发布隔离、零空壳迁移与主干冻结边界 [硬约束]**：本地部署只允许干净 `main` 分支，实验/文档目录不污染部署指纹；向 Blood 迁移坚持“零假 200 空壳 + 零体验倒退 + 先后端后 UI”，在 Phase C 接管前 `main`（Rust 主线）冻结新功能，仅修真实使用缺陷。
   - 代码例：`scripts/lib/desktop-deploy-policy.ts`（单源部署白名单，自动排除 `docs/`、`poc/`、`blood-runtime/`，commit `ad65bb90f`）；`docs/blood-migration-roadmap.md`（三条铁律、`main` 冻结策略与明确退役清单）。

---

## 维护纪律

- 每次人工推翻代理的方案选择时，把真实原因补入对应条目或新增硬约束；
- 用 3–5 个已知正确结论的历史任务定期复测，**从未改变过决策结果的条款直接删除**，避免清单膨胀。
