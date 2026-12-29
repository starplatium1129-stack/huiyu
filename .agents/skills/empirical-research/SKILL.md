---
name: empirical-research
description: >-
  Evaluate a new idea, feature request, optimization, dependency adoption, or architecture
  change against AI-CG-Studio's design-principles and project-goals using the smallest
  decisive empirical test before modifying production code. Skip trivial edits and single
  factual lookups.
---

# 实证调研与最小实验（Empirical Research）

针对用户或当前讨论提出的新想法，将其与“保持现状”对比评估。**裁决本身不授予修改生产代码、提交、推送或修改策略的额外权限**——先跑最小测试并汇报实证结果，再决定是否动手。

## 1. 对表准则、目标与已证伪清单

- 读取 `.agents/skills/design-principles/SKILL.md` 与 `.agents/skills/project-goals/SKILL.md`（同时核对受影响子系统的具体指标）。
- **先查 `docs/benchmarks.md §4`（已证伪/负面结论）与 `docs/blood-migration-roadmap.md`**：
  - 若同思路曾被证伪（如 `sd.cpp` 微批、保存重叠、软件 WebGL2、手写 AVX2 过滤），先确认前提条件是否真的变了，避免重复踩坑；
  - 若涉及 `main`（Rust 线）新功能，先对照路线图“Phase C 前 `main` 冻结新功能”硬约束。
- 区分**硬约束**（无损保留旧数据/未知字段、超时不重发、机械门禁、`main` 冻结、bit-exact 正确性）与软偏好；对每条引用标明文件与小节/行号。

## 2. 动手前先写清判定门槛与预算

在运行任何实验前，写下 4 件事：
1. **选择与影响面**：提案 vs 保持现状，影响哪些子系统；
2. **采纳门槛**：什么样的可观测差异足以证明值得改动；
3. **否决条件**：什么观测结果可直接规则出局；
4. **实验预算**：限定最小检查次数/耗时（通常 1–3 项快检），并**预留 1 次检查专门用于反驳初步结论**。达到门槛或耗尽预算即停止；预算用尽本身不构成支持或反对的证据。

## 3. 运行最小实验，低成本证伪

在不改生产代码（或仅用隔离临时脚本/单测/dry-run）的前提下，跑成本最低、最能直接回答核心假设的检查：

- **行为与契约**：用最小复现输入对基线和提案跑单条 `node --test`、`cargo test -p <crate> <name>` 或隔离原型脚本；
- **性能与体积**：在同机同口径的代表性负载下对比（噪音指标至少 3–5 轮取中位数与波动范围），图像/文件/存储类改动同步校验 **bit-exact（`max_diff = 0` 或 SHA-256 一致）**；前端体积变动直接以 `node scripts/maintenance/check-bundle-budget.ts` 为准；
- **兼容性与依赖**：从 `package-lock.json`、`runtime-rs/Cargo.lock` 或真实运行时核对版本与源码/一手文档，有疑点直接做最小集成探针；
- **历史先例**：查 `git log` / 相关 PR diff 与回滚原因，验证当时条件是否仍然成立。

记录**完整命令、输入负载、commit SHA、硬件/环境口径**（切忌把单机 RTX 4070 Ti SUPER 结论外推到 6/8 GB 显卡或把无头 Chrome 关 GPU 当 WebView2 硬件渲染）。查不到的事实一律标为 **unknown**，仅在已检查范围内断言“不存在”。

## 4. 主动反驳初步结论

写出能推翻你初步结论的**最强反例**，并实际测试它（即使第一次结果看似一边倒）：
- 剥离基准干扰（热页缓存、软件渲染回退、调试构建 vs Release、`opt-level` 差异）；
- 回放边界条件（旧数据未知字段、请求超时/取消、锁中毒、Windows 路径/文件锁、缺失强 ETag）；
- 若初步倾向否决，试一个最小修正版看能否绕过瓶颈；若建议修正版，必须同时检验它引入的新失效模式（未实测的修正仅列为 follow-up，不得算证据）。

严禁把“计划要测但还没跑”的项写成证据。

## 5. 下裁决并输出简明记录

对每条相关的设计原则与项目目标逐项给出：`引用位置` + **`supports` / `violates` / `untouched` / `unknown`** + 绑定实测证据的一句话理由。**硬约束不可被多数票覆盖。**

若本次案例暴露出 `design-principles` 或 `project-goals` 存在缺口或冲突，单独给出建议增改的精确措辞与落点，但**保持未修改状态**，先按现行准则裁决。

按以下紧凑结构回报，并以**唯一裁决 + 置信度（high / medium / low）+ 反转条件**收尾：
- **Adopt（采纳）**：达到收益门槛且满足全部硬约束；
- **Adapt（调整后采纳）**：某个**已实测**的变体达标，写清具体变更；
- **Reject（否决）**：证据证伪核心收益或触碰硬约束（若产出可复用负面实测，注明是否建议归档至 `docs/benchmarks.md §4`）；
- **Escalate（交由人决断）**：存在关键权衡、缺决策权限或预算内无法测量的核心事实（如真机 6/8 GB 显存表现）；只提**一个聚焦问题**并说明答案如何改变裁决。

---

## 本仓示例（Worked Example）

**输入**：`/empirical-research 能不能默认开启 HUIYU_ANIMA_SAVE_OVERLAP=1，让连续生图把 PNG 保存和下一张准备重叠，把 10 张连绘提速 20%？`

**输出**：
- **判定门槛**：10 张连续出图热态端到端提速 ≥ 20%，且 PNG 逐字节一致、取消与显存无回退。先查 `docs/benchmarks.md §4` 历史实测，再用 1 次反例检查确认近期 PNG 编码优化后重叠窗口是否扩大。
- **对表与证据**：
  - `project-goals §3（Anima 热态耗时）`：**untouched / misses target**——`docs/benchmarks.md §4` 已测 10 张竖图 `18.511 → 18.153 s`（−1.9%）、方图 `19.490 → 19.678 s`（+1.0%），100 张压测 `0 / 99` 次在上一张 PNG 编码完成前进入 worker。
  - `design-principles #4（实测证伪）`：**violates**——未达收益门槛却引入并发状态复杂度。
  - `design-principles #7（故障局部化与取消隔离）`：**unknown / risk**——流水线重叠会扩大取消边界状态面。
- **最强反例检验**：2026-12-26 共享多线程 PNG 编码把 2K 编码从 ~22 ms 压到 ~8 ms（`docs/benchmarks.md §6.2`）——PNG 编码更短，可被重叠隐藏的耗时窗口反而**进一步缩小**，而非增大。
- **裁决**：**Reject**（置信度 **high**）。保持默认关闭，仅保留 `HUIYU_ANIMA_SAVE_OVERLAP=1` 作为实验开关。**反转条件**：仅当未来引入慢速同步后处理/远程上传（单张落盘 > 500 ms 且占单张总耗时 > 20%）并同机复测达到净提速 ≥ 15% 时重新评估。
