#!/usr/bin/env node
/**
 * scripts/workflow.js — 统一工作流入口
 *
 * 解决：maintenance 脚本分散、入口难发现、参数不统一。
 * 用法：
 *   node scripts/workflow.js --help
 *   node scripts/workflow.js <group> --help
 *   node scripts/workflow.js <group>:<action> [options]
 *   npm run workflow -- <group>:<action> [options]
 *
 * 设计：薄封装，不接管业务逻辑，仅做发现、校验与转发，
 * 保持对现有脚本的完全兼容（直接 node 旧脚本仍可用）。
 *
 * 运行条件元数据（计划 006 W1，2026-09-13）：
 *   每个注册项的 run 字段是 help / plan / audit:workflows 共用的结构化描述，
 *   只用于展示与审计，runner 不据此拦截或改写执行（无运行时策略）。
 *   - nature：默认（不带开关）行为的 facet，多值；枚举见 scripts/lib/workflow-runner.ts EFFECTS
 *   - machine：运行环境要求，多值；枚举见 MACHINES
 *   - switches：显式开关改变的行为（值同样用 EFFECTS）；runner 级 --plan/--help 不在此列
 *   - resume：idempotent（重跑覆盖/等价）| checkpoint（按已完成条目断点续跑）| na
 *   - evidence：结论的核实位置（文件:行）；unknown：未核实点，不猜
 *   - notes：已确证但待主任务处理的缺陷登记（不改执行）
 *   复合（steps）工作流的 nature 必须覆盖各子步骤，不得只标 read-only；
 *   audit:workflows 校验以上全部约束。
 */

import path from 'path';

const ROOT = path.resolve(import.meta.dirname, '..');

import { EXTRA_WORKFLOWS } from './lib/workflow-registry-extra.ts';
import { main } from './lib/workflow-runner.ts';
import type { RegisteredWorkflows } from './lib/workflow-types.ts';

const WORKFLOWS: RegisteredWorkflows = {
  'content:autofix': { desc: '蓝图/场景快速自动纠错：本地来源词库、确定规则、按需单次模型；合批写回，外站与出图不阻断',
    cmd: ['node', 'scripts/maintenance/repair-scene-prompts.ts'],
    opts: '[--changed | --ids <ID,...> | --character <ID> | --all] [--kind blueprint|scene] [--runtime-root runtime] [--output runtime/scene-repair/automatic] [--model <Anima模型>] [--reviewer <模型>] [--concurrency 1-8] [--limit <数量>] [--apply] [--dry-run] [--no-model] [--online-tags] [--render] [--gateway <URL>]',
    run: { nature: ['external-model', 'writes-product'], machine: ['node'],
      switches: { '--dry-run': ['preview', 'read-only'], '--render': ['external-model', 'writes-product'], '--apply': ['writes-product', 'writes-source'], '--online-tags': ['read-only'], '--no-model': ['writes-product'] },
      resume: 'checkpoint', evidence: 'scripts/maintenance/repair-scene-prompts.ts',
      notes: ['默认处理 Git 改动对应的权威 SQLite 记录；4 路处理、角色上下文缓存、逐条断点、合批写回及定向导出；apply 不要求 render；模型与外站不可用时执行本地确定修正，未知词保留；定稿及优质参考跳过；不重复提交未知出图任务'],
      unknown: ['未执行出图的修正不代表视觉通过；模型仍可能误判；来源缓存证明已有词条，不保证当前底模必然识别'] } },
  'models:import-moss-int8': { desc: '校验导入 MOSS INT8 主模型或文本编码器；新版本可复用已准备组件，保留下载源', cmd: ['python', '-I', '-B', 'scripts/maintenance/import-moss-int8.py'], required: ['--source', '--model-dir'], opts: '--source <INT8文件> --model-dir <目标MOSS目录> [--model-id <已登记版本>] [--reuse-from <已有MOSS目录>] [--component transformer|text_encoder] [--apply]；运行前关闭目标模型推理', docs: 'docs/guides/independent-inference.md',
    run: { nature: ['preview', 'read-only'], machine: ['python'], switches: { '--apply': ['writes-product'] }, resume: 'idempotent', evidence: 'scripts/maintenance/import-moss-int8.py', unknown: ['导入与 SHA-256 不代表算子、出图或性能验收'], notes: ['只接受固定来源 SHA-256；原始文件与 FP16/BF16 不变；不导入 ML、不执行推理、不安装依赖'] } },
  'content:catalog': { desc: '记录式内容库：AI 创作上下文、整位角色、记录/历史读取、局部快照合并导出与字段补丁；patch/import 默认预览', cmd: ['node', 'scripts/maintenance/run-rust-runtime.ts', 'catalog'], opts: '<stats|query|record|history|character|authoring|export|patch|import|check|colors> [--root <内容来源>] [--seed-root <随包默认目录>] --runtime-root <运行目录> [--kind <类型> --id <ID> --revision <修订>] [--character <ID> ...] [authoring: --example <参考角色ID> | --kind scene [--id <现有场景ID>]] [--record <kind:id> ...] [--created-from <RFC3339> --created-to <RFC3339>] [--sort <排序> --page <页> --page-size <数量>] [--file <JSON>] [--out <导出目录>] [--apply] [import: --preserve-local]',
    run: { nature: ['preview', 'self-heal-missing'], machine: ['node'], switches: { '--apply': ['writes-product'] }, resume: 'na', evidence: 'runtime-rs/src/catalog/cli.rs', notes: ['需要 Rust/Cargo；authoring 只读打开已有库，路径错误不会初始化；其他命令首次使用会初始化工作内容库；stats 和回执显示实际库路径。已有 export 目标必须指定 --record/--character，并核对来源历史；全量备份仅写新目录。导入拒绝上游修订回退。'], unknown: ['不执行模型调用或安装；快照不恢复跨机器的本机修订历史'] } },
  'live2d:sync-local': {
    desc: '个人桌面同步已核验本机模型，保留目标旧版本；不进入安装包',
    cmd: ['node', 'scripts/maintenance/sync-local-live2d.ts'], required: ['--source', '--target'],
    opts: '--source <本机导入根> --target <本机目标根> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'] }, resume: 'idempotent',
      evidence: 'scripts/maintenance/sync-local-live2d.ts:1', unknown: ['目标桌面运行时验收'], notes: ['先核验所有源哈希；只同步已登记依赖，保留旧目标版本'] },
  },
  'live2d:import-candidates': {
    desc: '核对并导入本机 Live2D 候选；默认预览，原件不变，不发布或安装',
    cmd: ['node', 'scripts/maintenance/import-live2d-candidates.ts'],
    opts: '[--root <项目根>] [--ids <逗号分隔角色ID>] [--apply] [--refresh 保留旧版本后更新]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'], '--refresh': ['writes-product'] }, resume: 'idempotent',
      evidence: 'scripts/maintenance/import-live2d-candidates.ts:1', unknown: ['原生后端与音频设备验收'],
      notes: ['只生成 runtime/live2d-imports 本机副本，拒绝覆盖不同内容；不解包 lpk，不上传或发布'] },
  },
  'tags:untranslated': { desc: '按现行离线释义统计本地 PixAI 结果或 WD14 CSV 的待补中文词条', cmd: ['node', 'scripts/maintenance/extract-wd14-untranslated.ts'], required: ['--input'],
    opts: '--input <PixAI JSON/JSONL 或 WD14 CSV> [--general-top <n>] [--character-top <n>] [--json]',
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/extract-wd14-untranslated.ts', unknown: ['统计限输入样本；部分中文与英文回退不代表准确翻译'], notes: ['只读取本地文件并输出清单；不上传、不翻译、不写词典；PixAI 置信度不计为频次'] } },
  'maintenance:recover': {
    desc: '预览已中断维护事务的精确文件恢复；显式apply绑定预览后执行',
    cmd: ['node', 'scripts/maintenance/run-rust-runtime.ts', 'recover'], required: ['--root', '--runtime-root'],
    opts: '--root <绝对项目根> --runtime-root <绝对运行目录> [--showcase-root <可信样张根>] [--backup-id <备份ID>] [--out <新预览文件>] [--apply-plan <保存的签名预览JSON>]',
    run: { nature: ['read-only', 'preview'], machine: ['node'], switches: { '--apply-plan': ['writes-source', 'writes-product', 'delete', 'guard'], '--out': ['writes-product'] },
      resume: 'checkpoint', evidence: 'runtime-rs/src/maintenance/cli.rs:1',
      unknown: ['实际断电、磁盘故障和主力机恢复仍需设备验收'],
      notes: ['活进程/未知锁不抢占；预览绑定源根、journal和文件状态；只恢复声明目标，保留恢复前备份；失败保持拒绝读写'] },
  },
  'audit:workflow-conditions': { desc: '只读运行条件与复合副作用覆盖报告', cmd: ['node', 'scripts/maintenance/report-workflow-conditions.ts'],
    opts: '--json；--root <隔离目录>；--domain <工作流分组>',
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/report-workflow-conditions.ts:1', unknown: ['元数据与路径存在性不证明实际执行成功'] } },
  'audit:ownership': { desc: '旧格式升级源的只读归属报告；当前工作库请使用 content:catalog', cmd: ['node', 'scripts/maintenance/report-content-ownership.ts'],
    opts: '--json；--consistency；--root <隔离目录>；--domain <characters|popular|scenes|blueprints|curation|retired|references|themes|showcase>',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'], '--consistency': ['read-only', 'guard'] }, resume: 'na', evidence: 'scripts/maintenance/report-content-ownership.ts:1', unknown: ['默认浅层结构与职责；--consistency 核对已实现的源/产物投影，未覆盖字段保持 unknown；内容、图片质量及外部样张未验收'] } },
  'capture:delivery': { desc: '捕获交付输入、绑定实际结果及最终提交；默认只读输出', cmd: ['node', 'scripts/maintenance/capture-delivery.ts'],
    opts: '--scope <说明> --source-file/tree <路径> --build-file/tree <路径>；或 --baseline <证据JSON> [--record <结果JSON>] [--machine office|main] [--finalize-commit <完整SHA>]；--gate <字段=source,build>；--save <runtime/delivery-evidence/新文件.json>；--root <根>；--json',
    needs: 'Node；提交身份核验需要本地 Git；结果与日志必须来自实际执行',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--save': ['writes-product'], '--finalize-commit': ['read-only', 'guard'] }, resume: 'na', evidence: 'scripts/maintenance/capture-delivery.ts:1', unknown: ['只绑定明确选择的输入、构建与日志字节；不执行门禁，不认证日志语义，不替代安装、模型和设备验收'], notes: ['--save 仅新建专用证据，拒绝覆盖；最终提交关联保留执行前 HEAD'] } },
  'audit:delivery': { desc: '只读交付证据审计：比较交付标识，区分错误与待验', cmd: ['node', 'scripts/maintenance/audit-delivery.ts'],
    opts: '--evidence <JSON>；--compare-evidence <root内相对JSON路径>（可重复）；--require <gate.path>（可重复）；--expect-commit <SHA>；--check-head（需本地 Git，只比较 HEAD commit，不覆盖 dirty working tree，不查询远端）；--check-worktree（需本地 Git，独立检查未提交/未跟踪文件，dirty 或不可用退出 1）；--expect-build <field=SHA256>（可重复）；--verify-file <相对root路径>（可重复）；--expect-file-sha256 <相对root路径=64位SHA256>（可重复）；--root <隔离目录>；--json',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'], '--check-head': ['read-only'], '--check-worktree': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/audit-delivery.ts:1', unknown: ['自动重算 tracking 的选定输入/构建/日志，变化使相关通过项 stale；旧无 tracking 通过项为 unknown；不证明日志语义或真实设备/模型验收'] } },
  'audit:impact': { desc: '只读变更影响报告：角色/服装、场景与显式路径；未知范围单列', cmd: ['node', 'scripts/maintenance/report-content-impact.ts'],
    opts: '--character <id> [--outfit <id>] 或 --scene <scNNN/sc1000+> 或 --path <仓库相对路径>（可重复）；--git-diff；--base <本地commit/ref>；--showcase-manifest <root内相对路径>（可重复）；--root <隔离目录>；--json',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'], '--base': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/report-content-impact.ts:1', unknown: ['历史对照保留删除/重命名及旧新关系；增量检查仅输出计划，未知/公共约束仍需 full；真实内容和设备未验收'] } },
  'audit:resource-manifest': { desc: '只读本地资源清单生成、校验与差异比较：root/assets 路径、字节、SHA-256，零写入', cmd: ['node', 'scripts/maintenance/report-resource-manifest.ts'],
    opts: '--root <目录>；--manifest <root内JSON>（校验模式：重复/非法/越界路径、缺失、字节与哈希）；--manifest <旧JSON> --compare-manifest <新JSON>（差异比较：按精确路径输出新增/移除/改变/未改变，只读两份清单不读实际资产）',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--manifest': ['guard'], '--compare-manifest': ['guard'] }, resume: 'na', evidence: 'scripts/maintenance/report-resource-manifest.ts:1', unknown: ['哈希一致只证明字节相同；文件存在不代表内容已交付、图片质量或审核通过；校验只核对已列条目，不发现未登记文件；差异比较不含未核验项与结构错误时才可宣称已列条目一致，仍不证明目录覆盖完整或内容已审核'] } },
  'offline:assistant': { desc: '打开本地 ZIP 图形安装助手；自动校验，用户确认后调用原生导入', cmd: ['powershell.exe', '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', 'tools/offline-resource-assistant.ps1'], docs: 'docs/guides/offline-resources.md',
    run: { nature: ['writes-product'], machine: ['windows'], switches: {}, resume: 'idempotent', evidence: 'tools/offline-resource-assistant.ps1; tools/install-offline-resources.ps1', notes: ['默认执行打开可写安装助手；校验通过并由用户确认退出及安装后才写入。工作流 --help/--plan 只显示入口信息，不启动助手或安装。'], unknown: ['只接受内置受信发行；需要配套支持取消通道的原生程序；实际安装另验'] } },
  'media:pack': { desc: '打包并可选发布独立的在线媒体资源包（人物高清立绘包 / 场景样张资源库）及 media-packs.json 索引；默认预览', cmd: ['node', 'scripts/maintenance/pack-media-packs.ts'], required: ['--out'],
    opts: '--out <输出目录> [--portraits] [--showcase-root <已发布样张目录>] [--version <版本号>] [--tag <标签>] [--apply] [--publish]', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'], '--publish': ['writes-release'] }, resume: 'idempotent', evidence: 'scripts/maintenance/pack-media-packs.ts', unknown: [] } },
  'offline:pack': { desc: '离线素材候选发行：完整包或基于旧发行的增量 ZIP，只复制新增/变化资源与样张；带校验指纹和无 Node 的图形安装入口，默认预览', cmd: ['node', 'scripts/maintenance/stage-offline-release.ts'], required: ['--showcase-root', '--release', '--out'],
    opts: '--showcase-root <已发布样张目录> --release <安全版本ID> --out <新输出父目录> [--root <项目根>] [--base-release <旧release.json>] [--apply]', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'] }, resume: 'na', evidence: 'scripts/maintenance/stage-offline-release.ts', unknown: ['真实画面/设备与公开来源审批另验；不含推理权重和私有参考；--apply 仅 Windows，输出不覆盖'] } },
  'offline:prerequisites-plan': { desc: '只读预览微软 VC++ x64 离线前置材料；不下载、不安装', cmd: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/maintenance/prepare-offline-prerequisites.ps1'], required: ['-Out'], opts: '-Out <新目录>', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['read-only'], machine: ['windows'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/prepare-offline-prerequisites.ps1', unknown: [] } },
  'offline:prerequisites-prepare': { desc: '准备微软 VC++ x64 离线安装材料，验证有效微软签名并记录哈希/版本；不执行安装', cmd: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/maintenance/prepare-offline-prerequisites.ps1', '-Apply'], required: ['-Out'], opts: '-Out <新目录>', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['network-download', 'writes-product'], machine: ['windows', 'network'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/prepare-offline-prerequisites.ps1', unknown: ['目标机器安装、UAC及真实原生功能另验'], notes: ['仅官方下载和验签；不安装，不覆盖旧材料，失败保留独立暂存'] } },
  'resource:pack': { desc: '离线资源候选包暂存导出：默认预览零写入；--apply 经清单核验后复制到 root 内新候选目录（不覆盖旧包，不是发布/安装入口）；--base-manifest 增量模式只复制差异项', cmd: ['node', 'scripts/maintenance/stage-resource-pack.ts'],
    opts: '--manifest <root内JSON> --name <包名>；[--base-manifest <root内旧JSON>]（与 --manifest 同用：增量候选，只复制 added/changed，写 manifest.json 与 delta.json，不是完整可安装包）；--root <目录>；--apply（仅 Windows 实际复制；其他平台可预览）',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'], '--base-manifest': ['guard'] }, resume: 'na', evidence: 'scripts/maintenance/stage-resource-pack.ts:1', unknown: ['候选包通过字节核验仅表示复制内容与清单一致，不代表图片质量、审核或部署完成；目标必须不存在（不覆盖旧包），写入范围限 --root 内 scripts/archive/resource-packs；预览仍会读取清单与源文件；增量候选只含差异项，不是完整可安装包，不能当作已安装更新'] } },
  'resource:verify-delta': { desc: '只读增量候选包与基线兼容核验：结构/身份/数量重算与候选实际字节，全程零写入', cmd: ['node', 'scripts/maintenance/verify-resource-pack.ts'],
    opts: '--base-manifest <root内JSON> --pack <root内候选目录>；--root <目录>',
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/verify-resource-pack.ts:1', unknown: ['核验通过仅表示相对于给定基线可重建声明目标且候选已列字节匹配；不是数字签名、可信来源、当前安装状态或质量验收；不发现候选包未登记文件；基线资产不被读取（removed 文件可已不存在）'] } },
  'resource:install': { desc: '导入已审批的离线/已下载资源包；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'import'], required: ['--config', '--release'],
    opts: '--config <可信本地JSON> --release <已配置ID> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: ['程序/页面接线及真实安装升级待验收'], notes: ['仅写专用用户资源库；清理仅本工具暂存文件；保留旧版本和用户作品；哈希不替代来源审批'] } },
  'resource:download': { desc: '下载已审批来源的候选资源包，可取消/续传；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'download'], required: ['--config', '--release'],
    opts: '--config <可信本地JSON> --release <已配置ID> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['network-download', 'writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: ['真实托管/带宽和资源审核待确定'], notes: ['--apply 需要已审批网络来源；下载不自动安装；仅清理本工具暂存文件'] } },
  'resource:recover': { desc: '恢复专用资源库未完成事务；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'recover'], required: ['--config'],
    opts: '--config <可信本地JSON> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: ['仅隔离进程中断验证，断电和真实设备仍待验收'] } },
  'resource:rollback': { desc: '恢复已保留的上一资源版本；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'rollback'], required: ['--config'],
    opts: '--config <可信本地JSON> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: ['必须有可核验旧版本；不回滚应用或用户作品'] } },
  'resource:installed': { desc: '核对专用资源库已安装字节及待恢复状态', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'status'], required: ['--config'],
    opts: '--config <可信本地JSON>',
    run: { nature: ['guard', 'writes-product', 'delete'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'scripts/lib/resource-install.ts:1', unknown: ['状态核验会获取并释放专用锁，不是零写入审计；不证明图片质量'] } },
  'reference:repair-urls': { desc: '参考 URL 迁移修复并备份；先传 --dry-run 核对清单', cmd: ['node', 'scripts/maintenance/repair-character-reference-urls.ts'],
    run: { nature: ['writes-source'], machine: ['node'], switches: { '--dry-run': ['preview'] }, resume: 'idempotent', evidence: 'scripts/maintenance/repair-character-reference-urls.ts:80,139-142,191-192', unknown: [] } },
  'models:download-h3': { desc: '下载 H3 工作流权重，逐项校验字节数和 SHA-256', cmd: ['node', 'scripts/maintenance/download-minimax-h3.ts'], required: ['--models-root'], docs: 'docs/guides/setup-and-models.md',
    opts: '--models-root <实际ComfyUI/models目录>；--dwd 单独下载两步 DWD；--ref2va 下载独立参考图模型；--plan 预览文件、来源与校验值',
    run: { nature: ['network-download', 'writes-product'], machine: ['node', 'network'], switches: { '--plan': ['preview', 'read-only'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/download-minimax-h3.ts', unknown: ['文件校验不证明节点、cu130和设备能推理'], notes: ['固定官方来源revision与SHA-256；中断文件从零重下，已完成文件重新校验后复用；Ctrl+C取消'] } },
  'models:check': { desc: '离线检查模型清单、镜像校验信息和脚本引用', cmd: ['node', 'scripts/maintenance/check-model-manifests.ts'],
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/check-model-manifests.ts', unknown: ['不验证实际下载、权重文件或 GPU 推理'] } },
  'models:check-environment': { desc: '只读检查硬件清单、模型文件与 PixAI 配置路径，不执行推理', cmd: ['node', 'scripts/maintenance/check-models-environment.ts'], docs: 'docs/guides/setup-and-models.md',
    opts: '[--json] [--verify-hashes] 显式读取已知权重校验 SHA-256',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--verify-hashes': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/check-models-environment.ts', unknown: ['Python 包可导入性与版本、CUDA/BF16、真实推理和设备性能'], notes: ['PixAI 按网关回执优先级与环境变量选择目录；默认仅检查文件及已知长度，--verify-hashes 会读取大文件；不加载模型、启动服务或安装依赖'] } },
  'models:download-wd14': { desc: '下载 WD14 MOAT v2（ONNX 约 311 MiB＋CSV），固定字节与 SHA-256 校验', cmd: ['node', 'scripts/maintenance/download-wd14.ts'], opts: '--target-dir <可写目录>；--official（默认）、--modelscope、--mirror三选一；--plan零下载', docs: 'docs/guides/setup-and-models.md',
    run: { nature: ['network-download', 'writes-product'], machine: ['node', 'network'], switches: { '--plan': ['preview', 'read-only'], '--mirror': ['network-download'], '--official': ['network-download'], '--modelscope': ['network-download'] }, resume: 'idempotent', evidence: 'scripts/maintenance/download-wd14.ts', unknown: ['原生DLL与真实推理另验'], notes: ['默认固定HuggingFace发布者版本；镜像内容也必须匹配同一SHA-256；多个来源开关拒绝；Ctrl+C取消'] } },
  'models:inspect-anima': { desc: '只读检查 Anima/MiaoMiao 单文件结构与独立推理配套；不读张量数据、不转换', cmd: ['python', 'scripts/maintenance/inspect-anima-checkpoint.py'], required: ['--checkpoint'], opts: '--checkpoint <safetensors>；--transformer-config <config.json>；--text-encoder <safetensors>；--vae <safetensors>；--qwen-tokenizer <目录>；--t5-tokenizer <目录>；--diffusers-source <官方源码目录>；--output-dir <转换候选目录>', docs: 'docs/guides/independent-inference.md',
    run: { nature: ['read-only'], machine: ['python'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/inspect-anima-checkpoint.py', unknown: ['结构检查不证明权重语义/画质；不执行转换；实际文件需另验'] } },
  'models:import-anima-directory': { desc: '检查或显式复制完整本地 Anima Diffusers 目录；默认只读计划', cmd: ['python', 'scripts/maintenance/import-anima-directory.py'], required: ['--source-dir', '--target-dir'], opts: '--source-dir <已有完整模型目录>；--target-dir <全新模型根/modelId>；--apply明确复制', docs: 'docs/guides/independent-inference.md',
    run: { nature: ['preview', 'read-only'], machine: ['python'], switches: { '--apply': ['writes-product'] }, resume: 'na', evidence: 'scripts/maintenance/import-anima-directory.py', unknown: ['布局校验不是实际架构/模型语义或GPU验收；原始单文件需先严格转换'], notes: ['不下载/安装/加载张量；拒绝链接、路径重叠与覆盖；完整复制校验后发布，输入保持不变'] } },
  'models:calibrate-anima-teacache': { desc: '预览或在本机显式校准/对照 Anima TeaCache；默认不加载模型', cmd: ['python', 'scripts/maintenance/calibrate-anima-teacache.py'], opts: '--calibration-job <JSON>（可重复）；--validation-job <JSON>（可重复）；--output-dir <新目录>；--threshold <阈值>；--strategy phase-envelope|polynomial|local-guard；--local-threshold <局部候选阈值>；--degree <阶数>；--repeats <次数>；--timeout <秒>；--replace-profile-sha256 <旧档摘要>；--run实际出图；--accept-run <结果目录> --accept-quality --accept-performance显式接纳', docs: 'docs/guides/independent-inference.md',
    run: { nature: ['preview', 'read-only'], machine: ['python'], switches: { '--run': ['writes-product'], '--accept-run': ['writes-product'] }, resume: 'na', evidence: 'scripts/maintenance/calibrate-anima-teacache.py', unknown: ['--run需要完整本地模型、独立运行库和CUDA；拟合不代表视觉质量验收；默认关闭缓存'], notes: ['不下载/安装；全计算校准与留出对照使用独立进程；显式接受前不发布生产profile；已有profile仅可按匹配hash显式替换'] } },
  'models:convert-anima': { desc: '离线转换经精确架构核验的 Anima Cosmos2B 单文件与本地配套；默认只读计划', cmd: ['python', 'scripts/maintenance/convert-anima-checkpoint.py'], required: ['--profile', '--checkpoint', '--transformer-config', '--text-encoder', '--vae', '--qwen-tokenizer', '--t5-tokenizer', '--output-dir'], opts: '--profile anima-cosmos2b-v041；默认plan仅读文件头；--check核验meta形状；--apply写全新输出目录', docs: 'docs/guides/independent-inference.md',
    run: { nature: ['preview', 'read-only'], machine: ['python'], switches: { '--check': ['read-only', 'guard'], '--apply': ['writes-product'] }, resume: 'na', evidence: 'scripts/maintenance/convert-anima-checkpoint.py', unknown: ['真实权重加载与GPU成图未验；未知架构拒绝；需本地配套和独立运行库'], notes: ['不下载模型/包、不执行远端代码、不覆盖既有输出、不更改输入权重'] } },
  'models:native-adapter-catalog': { desc: '只读列出原生图像/视频适配版本、来源、许可证与剩余能力；不导入 ML 或下载权重', cmd: ['python', '-I', '-B', 'tools/inference/adapter_worker.py', '--catalog'], docs: 'docs/guides/independent-inference.md',
    run: { nature: ['read-only'], machine: ['python'], switches: {}, resume: 'na', evidence: 'tools/inference/adapter-models.json', unknown: ['全部新增适配待主力机验证；文件声明不证明实际推理可用'], notes: ['无权重加载、GPU 推理或 ComfyUI 回退'] } },
  'images:manga-screen-catalog': { desc: '只读列出 MangaScreen 原生后处理参数、固定来源与许可；不处理图片', cmd: ['python', '-I', '-B', 'tools/inference/manga_worker.py', '--catalog'], docs: 'docs/guides/independent-inference.md',
    run: { nature: ['read-only'], machine: ['python'], switches: {}, resume: 'na', evidence: 'tools/inference/manga-screen.json', unknown: ['待主力机验证；声明不证明画质或处理性能'], notes: ['CPU 后处理，无模型权重或 ComfyUI 依赖；不自动安装包'] } },
  'models:prepare-inference': { desc: '预览或准备独立 Diffusers 运行库；仅本地 wheelhouse，不下载模型或依赖', cmd: ['python', 'scripts/maintenance/prepare-inference.py'], required: ['--target-dir'], opts: '--target-dir <AI工作区/inference>；默认--plan只读；--preflight --wheelhouse预检；--check核验；--apply --wheelhouse <可信离线wheel目录>创建独立venv', docs: 'docs/guides/independent-inference.md',
    run: { nature: ['preview', 'read-only'], machine: ['python'], switches: { '--preflight': ['read-only', 'guard'], '--check': ['read-only', 'guard'], '--apply': ['writes-product'] }, resume: 'na', evidence: 'scripts/maintenance/prepare-inference.py', unknown: ['需已有Python；平台运行库尚未随安装包提供；真实模型与GPU另验'], notes: ['--apply创建venv前先离线dry-run完整依赖；拒绝URL依赖/源码包；最终复用worker诊断；不覆盖既有venv或修改ComfyUI'] } },
  'models:prepare-pixai': { desc: '准备固定 PixAI v1.0 与独立 timm 依赖；不修改现有 Comfy/Python', cmd: ['node', 'scripts/maintenance/prepare-pixai.ts'], opts: '--target-dir <可写runtime根>；--python <已有Python>；--torch-site-packages <已有torch包目录>；--reuse-from <已下载候选根>；--plan零写入；--check本机只读核验',
    run: { nature: ['network-download', 'writes-product'], machine: ['node', 'network'], switches: { '--plan': ['preview', 'read-only'], '--check': ['read-only', 'guard'] }, resume: 'idempotent', evidence: 'scripts/maintenance/prepare-pixai.ts', unknown: ['准备不执行GPU推理；目标设备显存与真实模型另验'], notes: ['复用已验证权重；仅向独立target/deps安装固定timm；不会启动Comfy或修改既有环境', '--check默认复用目标回执的Python/Torch路径，显式参数和环境变量优先；坏回执拒绝且不改写；--plan不读取目标回执'] } },
  ...EXTRA_WORKFLOWS,
  'brand:build': { desc: '从手绘 SVG 生成字标，从角色头像母图生成网站与桌面图标', cmd: ['node', 'scripts/maintenance/build-brand-assets.ts'],
    run: { nature: ['writes-product'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'scripts/maintenance/build-brand-assets.ts:17-26', unknown: [] } },
  'docs:check': { desc: '检查文档文件链接与旧地址映射', cmd: ['node', 'scripts/maintenance/check-doc-links.ts'],
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/check-doc-links.ts:38', unknown: [] } },
  'audit:workflows': { desc: '只读审计注册入口、npm 脚本、文档及复合依赖', builtin: 'audit',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'] }, resume: 'na', evidence: 'scripts/lib/workflow-runner.ts:7-21', unknown: [] } },
  'dev:web': { desc: '启动前端开发服务', cmd: ['npm', 'run', 'dev'],
    run: { nature: ['service'], machine: ['node'], switches: {}, resume: 'na', evidence: 'package.json scripts.dev', unknown: [] } },
  'dev:server': { desc: '监视 Rust/Cargo/原生数据，快速 dev 构建后认证关闭并重启网关', cmd: ['npm', 'run', 'dev:server'],
    run: { nature: ['service', 'writes-product'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/dev-server.mts', unknown: [], notes: ['构建失败保留上一版网关；运行 EXE 使用独立副本；关闭未确认时不启动另一写入者'] } },
  'dev:tauri': { desc: '启动快速 dev 桌面，复用网页产物；UI 改动用 --refresh-ui', cmd: ['npm', 'run', 'dev:tauri'], opts: '[--refresh-ui]',
    run: { nature: ['service', 'writes-product'], machine: ['windows', 'node', 'windows-toolchain'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/run-tauri.ts', unknown: ['需要 Cubism SDK；首次或显式刷新时构建双网页入口'] } },
  'office:health': { desc: '检查办公机工程目录与维护入口', cmd: ['node', 'scripts/maintenance/office-health.ts'],
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/office-health.ts', unknown: ['目录存在不代表工具链或真实设备验收通过'] } },
  'check:typescript': { desc: '只读严格检查服务、网关、工具和独立浏览器脚本', cmd: ['node', 'scripts/build-node.mts', '--check'],
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/build-node.mts', unknown: [] } },
  'installer:modern': {
    desc: '构建现代原生安装/卸载界面（--uninstall 选择卸载；--preview --capture 安全预览）',
    cmd: ['node', 'scripts/maintenance/build-modern-installer.ts'],
    run: { nature: ['writes-release'], machine: ['windows', 'windows-toolchain'], switches: { '--preview': ['writes-product'], '--capture': ['writes-product'], '--upgrade': ['writes-release'], '--uninstall': ['writes-product'] }, resume: 'idempotent', evidence: 'scripts/maintenance/build-modern-installer.ts', unknown: [] },
  },
  'installer:bundle': {
    desc: '用已绑定桌面构建生成完整包与升级包并分别签名（只改安装界面时使用）',
    cmd: ['node', 'scripts/maintenance/release-desktop-update.ts', '--bundle-only'],
    run: { nature: ['writes-release'], machine: ['windows', 'windows-toolchain'], switches: { '--publish': ['publish-remote'], '--bump': ['writes-source'] }, resume: 'idempotent', evidence: 'scripts/maintenance/release-desktop-update.ts:33-39,76-86,215-242', unknown: [], notes: ['--publish 推送 GitHub Releases（外部发布）；需 updater 签名私钥'] },
  },
  'installer:build': {
    desc: '构建二游风格原生安装界面（固定版本 Tauri 模板）',
    cmd: ['node', 'scripts/maintenance/build-game-installer.ts'],
    run: { nature: ['writes-release'], machine: ['windows', 'windows-toolchain'], switches: { '--preview': ['writes-product'] }, resume: 'idempotent', evidence: 'scripts/maintenance/build-game-installer.ts:75-106', unknown: ['capture 模式隐藏启动界面截屏的完整生命周期未逐行核实'] },
  },
  'installer:preview': {
    desc: '编译安全界面预览（不安装、不提权；--page=welcome|directory|install|finish|maintenance）',
    cmd: ['node', 'scripts/maintenance/build-game-installer.ts', '--preview'],
    run: { nature: ['writes-product'], machine: ['windows', 'windows-toolchain'], switches: { '--capture': ['writes-product'] }, resume: 'idempotent', evidence: 'scripts/maintenance/build-game-installer.ts:122-124', unknown: [] },
  },
  'data:build': {
    desc: '从 data/catalog 项目快照构建 scenes.json（旧项目才读取场景分片）',
    cmd: ['node', 'scripts/maintenance/build-scenes.ts'],
    run: { nature: ['writes-product', 'writes-source'], machine: ['node'], switches: { '--check': ['self-heal-missing', 'guard'] }, resume: 'idempotent', evidence: 'scripts/maintenance/build-scenes.ts:15-42', unknown: [], notes: ['默认构建写聚合并计算 DATA_VERSION，客户端由 Vite virtual:data-version 注入，不改写 sceneStore.ts；--check 不写版本：产物缺失自愈重建（fresh clone，:15-22），齐全但与源不一致报错退出 1（:24-27）'] },
  },
  'popular:build': {
    desc: '从 data/catalog 项目快照构建 popular-characters.json',
    cmd: ['node', 'scripts/maintenance/build-popular.ts'],
    run: { nature: ['writes-product', 'writes-source'], machine: ['node'], switches: { '--check': ['self-heal-missing', 'guard'] }, resume: 'idempotent', evidence: 'scripts/maintenance/build-popular.ts:12-37', unknown: [], notes: ['默认构建计算 DATA_VERSION，客户端由 Vite virtual:data-version 注入，不改写 sceneStore.ts；--check 不写版本：产物缺失自愈重建（fresh clone，:14-17），齐全但与源不一致报错退出 1（:18-21）'] },
  },
  'blueprints:build': {
    desc: '从 data/catalog 项目快照构建 scene-blueprints.json',
    cmd: ['node', 'scripts/maintenance/build-blueprints.ts'],
    run: { nature: ['writes-product', 'writes-source'], machine: ['node'], switches: { '--check': ['self-heal-missing', 'guard'] }, resume: 'idempotent', evidence: 'scripts/maintenance/build-blueprints.ts:24-49', unknown: [], notes: ['默认构建计算 DATA_VERSION，客户端由 Vite virtual:data-version 注入，不改写 sceneStore.ts；--check 不写版本：产物缺失自愈重建（:26-29），齐全但与源不一致报错退出 1（:30-33）'] },
  },
  'data:validate': {
    desc: '内容契约 + DATA_VERSION 校验',
    cmd: ['node', 'scripts/maintenance/validate-content-contracts.ts'],
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/validate-content-contracts.ts:15', unknown: [] },
  },
  'reference:build': {
    desc: '从每人物参考分片构建兼容 standards/view 聚合',
    cmd: ['node', 'scripts/maintenance/build-references.ts'],
    opts: '[--check]；check 仅在产物缺失时自愈，已有陈旧产物报错',
    run: { nature: ['writes-product'], machine: ['node'], switches: { '--check': ['read-only', 'self-heal-missing'] }, resume: 'idempotent', evidence: 'scripts/maintenance/build-references.ts', unknown: [], notes: ['data/references 为权威源；聚合不入 Git'] },
  },
  'reference:register': {
    desc: '从 popular 分片补登新人物/服装参考分片（pending 占位不制造断链）',
    cmd: ['node', 'scripts/maintenance/register-pending-reference-outfits.ts'],
    docs: 'scripts/maintenance/register-pending-reference-outfits.ts:1',
    opts: '[--dry-run] [--ids=a,b,c] 默认处理所有 popular 中 standards/view 缺失的服装；登记后仍需 reference:render 候选出图、人工验收及发布',
    run: { nature: ['writes-source', 'writes-product'], machine: ['node'], switches: { '--dry-run': ['preview'] }, resume: 'idempotent', evidence: 'scripts/maintenance/register-pending-reference-outfits.ts', unknown: [], notes: ['默认写每人物参考分片及兼容聚合；pending 不算已交付资产；按服装粒度增量登记'] },
  },
  'reference:render': {
    desc: '参考库四视角待审核候选出图（MiaoMiao v1.6，832x1216，默认并发3）',
    cmd: ['node', 'scripts/maintenance/render-all-outfits-references.ts'],
    required: ['--output'],
    opts: '--output <候选目录> [--ids=a,b,c] [--root <数据根>] [--gateway <url>] [--concurrency <n>] [--dry-run] [--retry-unknown]',
    needs: '实际生成需 Anima gateway，默认 http://127.0.0.1:3000；预览无需网关',
    run: { nature: ['external-model', 'writes-product'], machine: ['gateway', 'node'], switches: { '--dry-run': ['preview'], '--retry-unknown': ['external-model', 'writes-product'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/render-all-outfits-references.ts:1; scripts/lib/generation-candidates.ts:1', unknown: ['真实模型及画面审核未执行'], notes: ['只生成隔离候选，review 保持 pending；已知 job 恢复，未知提交需显式 retry-unknown；不回填活跃库'] },
  },
  'reference:design': {
    desc: '三视图设计图批量渲染（增量默认跑 pending，--all 重跑）',
    cmd: ['node', 'scripts/maintenance/render-design-sheets.ts'],
    opts: '[--chars=a,b] [--outfits=x,y] [--views=f,s,b] [--all] [--dry-run] [--limit=N]',
    needs: '绘遇网关（GATEWAY_URL）与已准备的原生 MiaoMiao 1.6',
    run: { nature: ['external-model', 'writes-product', 'writes-source'], machine: ['gateway', 'node'], switches: { '--dry-run': ['preview'], '--limit': ['external-model'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/render-design-sheets.ts', unknown: [], notes: ['出图后回填 view.json url（writes-source）；接收未知不重发，任务编号保存在运行目录'] },
  },
  'showcase:batch-miaomiao': {
    desc: 'MiaoMiao v1.6 场景待审核候选生成（832x1216/1216x832，默认并发3）',
    cmd: ['node', 'scripts/maintenance/generate-all-scenes-showcase-miaomiao.ts'],
    required: ['--output'],
    opts: '--output <候选目录> [--force] [--character <id>] [--limit <n>] [--root <数据根>] [--gateway <url>] [--concurrency <n>] [--dry-run] [--retry-unknown]',
    run: { nature: ['external-model', 'writes-product'], machine: ['gateway', 'node'], switches: { '--force': ['external-model', 'writes-product'], '--dry-run': ['preview'], '--retry-unknown': ['external-model', 'writes-product'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/generate-all-scenes-showcase-miaomiao.ts:1; scripts/lib/generation-candidates.ts:1', unknown: ['真实模型及画面审核未执行'], notes: ['默认网关3000；隔离候选保持 pending，不自动发布；已知 job 可恢复'] },
  },
  'scenes:pin-capture': {
    desc: '采纳已审查的单条定稿场景基线，保留其他保护条目',
    cmd: ['node', 'scripts/maintenance/pin-scene-prompts.ts', '--capture'],
    opts: '--id=<场景ID> [--candidate=<完整scene记录JSON>]',
    run: { nature: ['writes-source'], machine: ['node'], resume: 'idempotent',
      evidence: 'scripts/maintenance/pin-scene-prompts.ts',
      notes: ['只更新已存在的单条定稿基线；候选使用 kind/id/data 记录格式，保留候选字节摘要', '不会写工作库或生成图片；实际保存仍通过 content:catalog，并显式导出快照'],
      unknown: ['命令不会代替提示词、编译和画面的人工验收'] },
  },
  'showcase:fill-gaps': {
    desc: '只读样张清单并生成缺口待审核候选（MiaoMiao v1.6，沿用蓝图画幅，默认并发3）',
    cmd: ['node', 'scripts/maintenance/render-showcase-gaps.ts'],
    required: ['--output'],
    opts: '--output <候选目录> [--manifest <源manifest>] [--only <角色id列表>] [--keys popular:角色:蓝图,...] [--concurrency <n>] [--gateway <url>] [--root <数据根>] [--redo-mine] [--dry-run] [--retry-unknown]',
    run: { nature: ['external-model', 'writes-product'], machine: ['gateway', 'node'], switches: { '--dry-run': ['preview'], '--retry-unknown': ['external-model', 'writes-product'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/render-showcase-gaps.ts:1; scripts/lib/generation-candidates.ts:1', unknown: ['真实模型及画面审核未执行'], notes: ['预览零写入，显式隔离候选目录；review 保持 pending，不回填活跃 manifest'] },
  },
  'build:web': {
    desc: '前端构建 + 预算 + 预压',
    cmd: ['npm', 'run', 'build'],
    docs: 'AGENTS.md#实施与交付',
    run: { nature: ['writes-product'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'package.json scripts.build（vite build && check-bundle-budget && precompress）', unknown: [], notes: ['PRECOMPRESS_JOBS 默认 2，有效范围 1–4；仅并行文件压缩，保持 Brotli 11 / gzip 9、预算与产物检查'] },
  },
  'build:runtime': {
    desc: '严格检查并编译服务、网关、工具和浏览器脚本；复用未变产物',
    cmd: ['npm', 'run', 'build:runtime'],
    docs: 'package.json',
    run: { nature: ['writes-product'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'package.json scripts.build:runtime', unknown: [] },
  },
  'deploy:desktop': {
    desc: '自动判断无需更新、资源同步或升级，默认静默安装并重启',
    cmd: ['deploy-desktop.bat'], opts: '[-ReferenceIds 角色ID,角色ID]；其他参数见桌面部署指南',
    run: {
      nature: ['writes-source', 'writes-product', 'writes-release', 'delete', 'service'], machine: ['windows'],
      switches: { '-ForceBuild': ['writes-product', 'writes-release'], '-SkipBuild': ['writes-release', 'delete', 'service'], '-Cleanup': ['delete'], '-UseInstaller': ['writes-release', 'delete', 'service'], '-ResourcesOnly': ['writes-product', 'delete', 'service'], '-QuietInstall': ['writes-release'], '-NoRestart': ['writes-release'], '-StartupRepair': ['writes-release', 'service'], '-ReferenceIds': ['writes-product'] }, resume: 'idempotent',
      evidence: 'deploy-desktop.bat; scripts/maintenance/deploy-desktop-quick.ps1; scripts/lib/workflow-runner.ts',
      unknown: [],
      notes: [
        '无参数自动比较源码、SDK、构建及安装文件：一致则跳过，仅资源不同则同步，程序变化才复用升级包、封装或以 desktop-local 快速重建。无需升级包也能判断无需更新或资源同步。',
        '首次安装/宿主缺失时自动查找当前版本发行完整包及同名部署清单；缺失则提示，不自动下载或将快速构建作发行包。带值路径参数只通过 bat 传入。',
        '自动模式默认静默安装并清理登记的废弃资源，UAC 由用户操作；-ForceBuild、-SkipBuild、-UseInstaller 和 -ResourcesOnly 仅供覆盖自动判断。',
        '资源同步要求 EXE/DLL 与安装版一致。保留构建绑定、受控退出、安装后校验、内容快照合并及启动确认；不覆盖个人 SQLite；-NoRestart 保持退出，-StartupRepair 仅修复文档、图标和快捷方式。',
        '-ReferenceIds 仅同步指定角色的参考分片，覆盖前备份；受保护的参考发布版本须按发布流程维护。',
      ],
    },
  },
  'check': {
    desc: '秒级手动快检：默认仅按 git 改动域并行跑类型/lint/文档/Cargo 检查；--all 全量体检',
    cmd: ['node', 'scripts/maintenance/check-quick.ts'],
    opts: '[--all] [--json]',
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: { '--all': ['read-only', 'guard'], '--json': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/check-quick.ts', unknown: [] },
  },
  'audit:file-size': {
    desc: '只读巡检核心源码目录中超过 500 行的文件（信息性，不阻断）',
    cmd: ['node', 'scripts/maintenance/audit-file-size.ts'],
    opts: '[--limit 500] [--json]',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/audit-file-size.ts', unknown: [] },
  },
  'check:contrast': {
    desc: '双主题全局与角色强调色对比度门禁（WCAG AA）',
    cmd: ['node', 'scripts/maintenance/check-contrast.ts', '--check'],
    docs: 'AGENTS.md#质量红线',
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/check-contrast.ts:288', unknown: [] },
  },
  'check:animations': {
    desc: 'GPU 合成属性门禁（禁 left/top/width/height 补间）',
    cmd: ['npm', 'run', 'lint:animations', '--', '--check'],
    docs: 'AGENTS.md#质量红线',
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/lint-animations.ts:207-220', unknown: [] },
  },
  'check:ref-urls': {
    desc: '参考库 URL 断链门禁（按当前索引，pending 不算已发布）',
    cmd: ['node', 'scripts/maintenance/check-ref-urls.ts'],
    opts: '[--root <完整项目根>]；优先级 --root > AICS_DATA_ROOT > AICS_APP_ROOT > 仓库根；--help/--plan 零目标读取',
    docs: 'scripts/maintenance/check-ref-urls.ts:1',
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: { '--root': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/check-ref-urls.ts:93', unknown: [], notes: ['URL 存在性检查与网关共用素材根解析；素材根缺失可用 AICS_REFERENCE_AUDIT_MODE=structure（仅结构，须注明）'] },
  },
  'check:bundle': {
    desc: '打包预算门禁（路由与依赖闭包，build:web 隐含）',
    cmd: ['node', 'scripts/maintenance/check-bundle-budget.ts'],
    docs: 'AGENTS.md#实施与交付',
    run: { nature: ['read-only', 'guard'], machine: ['node', 'build-present'], switches: { '--json': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/check-bundle-budget.ts', unknown: [], notes: ['旧预算维持阻断；入口+匹配路由链JS并集仅报告，未知映射不计为零'] },
  },
  // ── backup / runtime: 磁盘债治理 ────────────────────────────────
  'backup:git': {
    desc: 'git bundle 本地第二副本（v2 增量链：锚点×2 + 增量×10）',
    cmd: ['node', 'scripts/maintenance/git-bundle-backup.ts'],
    docs: 'scripts/maintenance/git-bundle-backup.ts:1',
    opts: '[--keep N] 增量保留份数（默认 10）',
    run: { nature: ['writes-product', 'delete'], machine: ['node'], switches: {}, resume: 'checkpoint', evidence: 'scripts/maintenance/git-bundle-backup.ts:61-129', unknown: [], notes: ['清理超量旧 bundle；不能替代 push/异地副本'] },
  },
  'runtime:clean': {
    desc: '逐项预览过期实验产物、历史安装包与中断导出，默认以 14 天最后活动时间为门槛',
    cmd: ['node', 'scripts/maintenance/clean-runtime-experiments.ts'],
    docs: 'scripts/maintenance/clean-runtime-experiments.ts:1',
    opts: '[--prune] 真删  [--days N] 改门槛  [--include-archive] 含本地归档',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--prune': ['delete'], '--include-archive': ['read-only'] }, resume: 'idempotent', evidence: 'scripts/maintenance/clean-runtime-experiments.ts:1', unknown: [], notes: ['--prune 只清理逐项列出的过期内容，保留当前、发布清单及最新两个安装包版本、模型与工作区。Windows 上仅清理空闲的导出锁'] },
  },
  'comfy:start': {
    desc: '启动本机 ComfyUI（AI 工作区下的 Windows venv 布局）',
    cmd: ['powershell', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/maintenance/start-comfyui.ps1'],
    docs: 'scripts/maintenance/start-comfyui.ps1:1',
    needs: 'AI 工作区下 ComfyUI/main.py、ComfyUI/venv/Scripts/python.exe 已准备；所需权重另验',
    opts: '已安装 SageAttention 且 CUDA 可用时默认启用；AICS_COMFY_USE_SAGE_ATTENTION=0 可关闭，缺依赖沿用 PyTorch；保留 [-UseSageAttention] 显式开关',
    run: { nature: ['service'], machine: ['windows'], switches: { '-UseSageAttention': ['service'] }, resume: 'na', evidence: 'scripts/maintenance/start-comfyui.ps1:1', unknown: [] },
  },
  'voice:service': {
    desc: '查看本机语音状态；显式 -Action Start/Stop 管理当前引擎',
    cmd: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/lib/managed-voice.ps1'],
    required: ['-AIWorkspaceRoot', '-RuntimeRoot', '-TtsHost'],
    opts: '-AIWorkspaceRoot <AI目录> -RuntimeRoot <运行目录> -TtsHost <本机地址> [-Engine voxcpm2|gpt-sovits] [-Action Status|Start|Stop]',
    needs: 'VoxCPM2 已有 Python 环境、基座与角色 LoRA；runtime/config.json 保存 voices。不会下载模型。',
    run: { nature: ['read-only'], machine: ['windows'], switches: { '-Action': ['service'], '-Engine': ['read-only'] }, resume: 'na',
      evidence: 'scripts/lib/managed-voice.ps1; tools/voxcpm-server.py', unknown: ['真实角色发音与当时可用显存需另验'],
      notes: ['默认仅状态探测；Start 加载本机权重并写 PID/日志，Stop 释放本应用的 VoxCPM2。GPT 复用已有 Voice 启停脚本。'] },
  },
  'character:onboard': {
    desc: '历史立绘/样张流水线（直接写资产）；不登记或生成参考图库',
    cmd: ['npm', 'run', 'character:onboard'],
    run: { nature: ['writes-source', 'external-model', 'writes-product'], machine: ['gateway', 'node', 'python-pillow'], switches: { '--skip-render': ['writes-source'], '--deploy': ['writes-release'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/workflow-onboard-popular-character.ts:23-348', unknown: [], notes: ['不登记或生成角色参考图库；--skip-render 跳过样张出图；历史 --deploy 仍直连 deploy-desktop-quick.ps1 -NoRestart，现行桌面同步另用 deploy-desktop.bat'] },
  },
  'audit:coverage': {
    desc: '只读差额报告：热门服装→参考登记、角色→主题选择器覆盖差额（信息性，不作为门禁失败依据）',
    cmd: ['node', 'scripts/maintenance/report-content-coverage.ts'],
    opts: '[--json] 机器可读输出；[--root <目录>] 指定隔离夹具根（默认仓库根）；[--character <规范ID>] [--outfit <角色内ID>] 筛选范围（outfit 须与 character 同用）',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'], '--character': ['read-only'], '--outfit': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/report-content-coverage.ts:1', unknown: [], notes: ['结构错误（清单缺文件/重复 ID/批次数不符）退出 1；覆盖差额只报告恒退出 0，不自动登记/补图/改主题', '筛选数量按所选范围重算并输出 scope；结构检查仍为全库，素材存在性只核对所选范围；未知角色/服装或 outfit 缺 character 退出 2'] },
  },
};

if (import.meta.main) process.exitCode = main(process.argv.slice(2), WORKFLOWS, ROOT);
export { WORKFLOWS };
