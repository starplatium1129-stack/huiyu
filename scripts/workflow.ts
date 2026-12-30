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
  'creative:expression-album': {
    desc: '预览或串行制作同角色 Anima 表情差分、Irodori 日语配音和已校验的本机归档相册',
    cmd: ['node', 'scripts/workflow/expression-album.ts'], required: ['--run'],
    opts: '--run <本机任务 ID> [--recipe <配方.json>] [--approve <预览摘要> | --interactive] [--retry-step draw-1|voice]',
    docs: 'docs/guides/expression-album.md',
    run: { nature: ['preview', 'read-only'], machine: ['node','gateway'],
      switches: {'--approve':['external-model','writes-product'],'--interactive':['external-model','writes-product'],'--retry-step':['guard']},
      resume: 'checkpoint', evidence: 'scripts/workflow/expression-album/run.ts',
      notes: ['使用本机 Muse 凭据，默认仅预览'],
      unknown: [] },
  },
  'content:autofix': { desc: '蓝图/场景快速自动纠错：本地来源词库、确定规则、按需单次模型；合批写回，外站与出图不阻断',
    cmd: ['node', 'scripts/maintenance/repair-scene-prompts.ts'],
    opts: '[--changed | --ids <ID,...> | --character <ID> | --all] [--kind blueprint|scene] [--runtime-root runtime] [--output runtime/scene-repair/automatic] [--model <Anima模型>] [--reviewer <模型>] [--concurrency 1-8] [--limit <数量>] [--apply] [--dry-run] [--no-model] [--online-tags] [--render] [--gateway <URL>]',
    run: { nature: ['external-model', 'writes-product'], machine: ['node'],
      switches: { '--dry-run': ['preview', 'read-only'], '--render': ['external-model', 'writes-product'], '--apply': ['writes-product', 'writes-source'], '--online-tags': ['read-only'], '--no-model': ['writes-product'] },
      resume: 'checkpoint', evidence: 'scripts/maintenance/repair-scene-prompts.ts',
      notes: ['默认处理 Git 改动对应的 SQLite 记录，支持逐条断点与合批写回'],
      unknown: [] } },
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
      unknown: [],
      notes: ['预览绑定当前文件状态，仅恢复声明目标并保留恢复前备份'] },
  },
  'audit:workflow-conditions': { desc: '只读运行条件与复合副作用覆盖报告', cmd: ['node', 'scripts/maintenance/report-workflow-conditions.ts'],
    opts: '--json；--root <隔离目录>；--domain <工作流分组>',
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/report-workflow-conditions.ts:1', unknown: [] } },
  'audit:ownership': { desc: '旧格式升级源的只读归属报告；当前工作库请使用 content:catalog', cmd: ['node', 'scripts/maintenance/report-content-ownership.ts'],
    opts: '--json；--consistency；--root <隔离目录>；--domain <characters|popular|scenes|blueprints|curation|retired|references|themes|showcase>',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'], '--consistency': ['read-only', 'guard'] }, resume: 'na', evidence: 'scripts/maintenance/report-content-ownership.ts:1', unknown: [] } },
  'capture:delivery': { desc: '捕获交付输入、绑定实际结果及最终提交；默认只读输出', cmd: ['node', 'scripts/maintenance/capture-delivery.ts'],
    opts: '--scope <说明> --source-file/tree <路径> --build-file/tree <路径>；或 --baseline <证据JSON> [--record <结果JSON>] [--machine office|main] [--finalize-commit <完整SHA>]；--gate <字段=source,build>；--save <runtime/delivery-evidence/新文件.json>；--root <根>；--json',
    needs: 'Node；提交身份核验需要本地 Git',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--save': ['writes-product'], '--finalize-commit': ['read-only', 'guard'] }, resume: 'na', evidence: 'scripts/maintenance/capture-delivery.ts:1', unknown: [], notes: ['--save 仅新建证据文件，不覆盖已有文件'] } },
  'audit:delivery': { desc: '只读交付证据审计：比较交付标识，区分错误与待验', cmd: ['node', 'scripts/maintenance/audit-delivery.ts'],
    opts: '--evidence <JSON>；--compare-evidence <root内相对JSON路径>（可重复）；--require <gate.path>（可重复）；--expect-commit <SHA>；--check-head（需本地 Git）；--check-worktree（需本地 Git）；--expect-build <field=SHA256>（可重复）；--verify-file <相对root路径>（可重复）；--expect-file-sha256 <相对root路径=64位SHA256>（可重复）；--root <隔离目录>；--json',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'], '--check-head': ['read-only'], '--check-worktree': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/audit-delivery.ts:1', unknown: [] } },
  'audit:impact': { desc: '只读变更影响报告：角色/服装、场景与显式路径；未知范围单列', cmd: ['node', 'scripts/maintenance/report-content-impact.ts'],
    opts: '--character <id> [--outfit <id>] 或 --scene <scNNN/sc1000+> 或 --path <仓库相对路径>（可重复）；--git-diff；--base <本地commit/ref>；--showcase-manifest <root内相对路径>（可重复）；--root <隔离目录>；--json',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'], '--base': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/report-content-impact.ts:1', unknown: [] } },
  'audit:resource-manifest': { desc: '只读本地资源清单生成、校验与差异比较：root/assets 路径、字节、SHA-256，零写入', cmd: ['node', 'scripts/maintenance/report-resource-manifest.ts'],
    opts: '--root <目录>；--manifest <root内JSON>；--manifest <旧JSON> --compare-manifest <新JSON>',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--manifest': ['guard'], '--compare-manifest': ['guard'] }, resume: 'na', evidence: 'scripts/maintenance/report-resource-manifest.ts:1', unknown: [] } },
  'offline:assistant': { desc: '打开本地 ZIP 图形安装助手；自动校验，用户确认后调用原生导入', cmd: ['powershell.exe', '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', 'tools/offline-resource-assistant.ps1'], docs: 'docs/guides/offline-resources.md',
    run: { nature: ['writes-product'], machine: ['windows'], switches: {}, resume: 'idempotent', evidence: 'tools/offline-resource-assistant.ps1; tools/install-offline-resources.ps1', notes: ['打开图形安装助手，校验通过并由用户确认后写入'], unknown: [] } },
  'media:pack': { desc: '打包并可选发布独立的在线媒体资源包（人物高清立绘包 / 场景样张资源库）及 media-packs.json 索引；默认预览', cmd: ['node', 'scripts/maintenance/pack-media-packs.ts'], required: ['--out'],
    opts: '--out <输出目录> [--portraits] [--showcase-root <已发布样张目录>] [--version <版本号>] [--tag <标签>] [--apply] [--publish]', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'], '--publish': ['writes-release'] }, resume: 'idempotent', evidence: 'scripts/maintenance/pack-media-packs.ts', unknown: [] } },
  'offline:pack': { desc: '离线素材候选发行：完整包或基于旧发行的增量 ZIP，只复制新增/变化资源与样张；带校验指纹和无 Node 的图形安装入口，默认预览', cmd: ['node', 'scripts/maintenance/stage-offline-release.ts'], required: ['--showcase-root', '--release', '--out'],
    opts: '--showcase-root <已发布样张目录> --release <安全版本ID> --out <新输出父目录> [--root <项目根>] [--base-release <旧release.json>] [--apply]', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'] }, resume: 'na', evidence: 'scripts/maintenance/stage-offline-release.ts', unknown: ['--apply 仅支持 Windows，不覆盖已有输出'] } },
  'offline:prerequisites-plan': { desc: '只读预览微软 VC++ x64 离线前置材料；不下载、不安装', cmd: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/maintenance/prepare-offline-prerequisites.ps1'], required: ['-Out'], opts: '-Out <新目录>', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['read-only'], machine: ['windows'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/prepare-offline-prerequisites.ps1', unknown: [] } },
  'offline:prerequisites-prepare': { desc: '准备微软 VC++ x64 离线安装材料，验证有效微软签名并记录哈希/版本；不执行安装', cmd: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/maintenance/prepare-offline-prerequisites.ps1', '-Apply'], required: ['-Out'], opts: '-Out <新目录>', docs: 'docs/guides/offline-resources.md',
    run: { nature: ['network-download', 'writes-product'], machine: ['windows', 'network'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/prepare-offline-prerequisites.ps1', unknown: [], notes: ['仅官方下载和验签，不执行安装'] } },
  'resource:pack': { desc: '离线资源候选包暂存导出（默认预览；--apply 复制到新候选目录，--base-manifest 增量导出）', cmd: ['node', 'scripts/maintenance/stage-resource-pack.ts'],
    opts: '--manifest <root内JSON> --name <包名>；[--base-manifest <root内旧JSON>]；--root <目录>；--apply',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product'], '--base-manifest': ['guard'] }, resume: 'na', evidence: 'scripts/maintenance/stage-resource-pack.ts:1', unknown: [] } },
  'resource:verify-delta': { desc: '只读校验增量候选包与基线清单的兼容性与文件哈希', cmd: ['node', 'scripts/maintenance/verify-resource-pack.ts'],
    opts: '--base-manifest <root内JSON> --pack <root内候选目录>；--root <目录>',
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/verify-resource-pack.ts:1', unknown: [] } },
  'resource:install': { desc: '导入已审批的离线/已下载资源包；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'import'], required: ['--config', '--release'],
    opts: '--config <可信本地JSON> --release <已配置ID> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: [], notes: ['写入专用用户资源库，保留旧版本和用户作品'] } },
  'resource:download': { desc: '下载已审批来源的候选资源包，可取消/续传；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'download'], required: ['--config', '--release'],
    opts: '--config <可信本地JSON> --release <已配置ID> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['network-download', 'writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: [], notes: ['下载后不自动安装'] } },
  'resource:recover': { desc: '恢复专用资源库未完成事务；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'recover'], required: ['--config'],
    opts: '--config <可信本地JSON> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: [] } },
  'resource:rollback': { desc: '恢复已保留的上一资源版本；默认预览', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'rollback'], required: ['--config'],
    opts: '--config <可信本地JSON> [--apply]',
    run: { nature: ['preview', 'read-only'], machine: ['node'], switches: { '--apply': ['writes-product', 'delete'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/manage-resource-install.ts:1', unknown: [], notes: ['需要已保留的旧版本，不影响用户作品'] } },
  'resource:installed': { desc: '检查专用资源库已安装文件及待恢复状态', cmd: ['node', 'scripts/maintenance/manage-resource-install.ts', 'status'], required: ['--config'],
    opts: '--config <可信本地JSON>',
    run: { nature: ['guard', 'writes-product', 'delete'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'scripts/lib/resource-install.ts:1', unknown: [] } },
  'reference:repair-urls': { desc: '参考 URL 迁移修复并备份；先传 --dry-run 核对清单', cmd: ['node', 'scripts/maintenance/repair-character-reference-urls.ts'],
    run: { nature: ['writes-source'], machine: ['node'], switches: { '--dry-run': ['preview'] }, resume: 'idempotent', evidence: 'scripts/maintenance/repair-character-reference-urls.ts:80,139-142,191-192', unknown: [] } },
  'models:download-h3': { desc: '下载 H3 工作流权重，逐项校验字节数和 SHA-256', cmd: ['node', 'scripts/maintenance/download-minimax-h3.ts'], required: ['--models-root'], docs: 'docs/guides/setup-and-models.md',
    opts: '--models-root <实际ComfyUI/models目录>；--dwd 单独下载两步 DWD；--ref2va 下载独立参考图模型；--plan 预览文件、来源与校验值',
    run: { nature: ['network-download', 'writes-product'], machine: ['node', 'network'], switches: { '--plan': ['preview', 'read-only'] }, resume: 'checkpoint', evidence: 'scripts/maintenance/download-minimax-h3.ts', unknown: ['文件校验不证明节点、cu130和设备能推理'], notes: ['固定官方来源revision与SHA-256；中断文件从零重下，已完成文件重新校验后复用；Ctrl+C取消'] } },
  'models:check': { desc: '离线检查模型清单、镜像校验信息和脚本引用', cmd: ['node', 'scripts/maintenance/check-model-manifests.ts'],
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/check-model-manifests.ts', unknown: ['不验证实际下载、权重文件或 GPU 推理'] } },
  'models:check-environment': { desc: '只读检查硬件、模型文件及 PixAI 与 MangaLine 的 ONNX 环境', cmd: ['node', 'scripts/maintenance/check-models-environment.ts'], docs: 'docs/guides/setup-and-models.md',
    opts: '[--json] [--verify-hashes] 显式读取已知权重校验 SHA-256',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--verify-hashes': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/check-models-environment.ts', unknown: ['真实推理与设备性能'], notes: ['默认检查 PixAI 与 MangaLine 的 ONNX 权重、共享运行库及已知文件长度；--verify-hashes 会读取大文件'] } },
  'models:download-wd14': { desc: '下载 WD14 MOAT v2（ONNX 约 311 MiB＋CSV），固定字节与 SHA-256 校验', cmd: ['node', 'scripts/maintenance/download-wd14.ts'], opts: '--target-dir <可写目录>；--official（默认）、--modelscope、--mirror三选一；--plan零下载', docs: 'docs/guides/setup-and-models.md',
    run: { nature: ['network-download', 'writes-product'], machine: ['node', 'network'], switches: { '--plan': ['preview', 'read-only'], '--mirror': ['network-download'], '--official': ['network-download'], '--modelscope': ['network-download'] }, resume: 'idempotent', evidence: 'scripts/maintenance/download-wd14.ts', unknown: ['原生DLL与真实推理另验'], notes: ['默认固定HuggingFace发布者版本；镜像内容也必须匹配同一SHA-256；多个来源开关拒绝；Ctrl+C取消'] } },
  'models:native-adapter-catalog': { desc: '只读列出原生图像/视频适配版本、来源与许可证', cmd: ['node', '-e', "console.log(JSON.stringify({ id: null, event: 'catalog', ...require('./tools/inference/adapter-models.json') }))"], docs: 'docs/guides/independent-inference.md',
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'tools/inference/adapter-models.json', unknown: [] } },
  'images:manga-screen-catalog': { desc: '只读列出 MangaScreen 原生后处理参数、固定来源与许可', cmd: ['node', '-e', "console.log(JSON.stringify({ id: null, event: 'catalog', ...require('./tools/inference/manga-screen.json') }))"], docs: 'docs/guides/independent-inference.md',
    run: { nature: ['read-only'], machine: ['python'], switches: {}, resume: 'na', evidence: 'tools/inference/manga-screen.json', unknown: [] } },
  'models:prepare-inference': { desc: '预览或准备独立 Diffusers 运行库（仅使用本地 wheelhouse）', cmd: ['python', 'scripts/maintenance/prepare-inference.py'], required: ['--target-dir'], opts: '--target-dir <AI工作区/inference>；默认--plan只读；--preflight --wheelhouse预检；--check核验；--apply --wheelhouse <可信离线wheel目录>创建独立venv', docs: 'docs/guides/independent-inference.md',
    run: { nature: ['preview', 'read-only'], machine: ['python'], switches: { '--preflight': ['read-only', 'guard'], '--check': ['read-only', 'guard'], '--apply': ['writes-product'] }, resume: 'na', evidence: 'scripts/maintenance/prepare-inference.py', unknown: ['需要已有 Python 环境'], notes: ['离线预检完整依赖后创建独立 venv，不覆盖已有环境或修改 ComfyUI'] } },
  ...EXTRA_WORKFLOWS,
  'brand:build': { desc: '从手绘 SVG 生成字标，从角色头像母图生成网站与桌面图标', cmd: ['node', 'scripts/maintenance/build-brand-assets.ts'],
    run: { nature: ['writes-product'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'scripts/maintenance/build-brand-assets.ts:17-26', unknown: [] } },
  'docs:check': { desc: '检查文档文件链接与旧地址映射', cmd: ['node', 'scripts/maintenance/check-doc-links.ts'],
    run: { nature: ['read-only'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/check-doc-links.ts:38', unknown: [] } },
  'audit:workflows': { desc: '只读审计注册入口、npm 脚本、文档及复合依赖', builtin: 'audit',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'] }, resume: 'na', evidence: 'scripts/lib/workflow-runner.ts:7-21', unknown: [] } },
  'dev:web': { desc: '启动前端开发服务', cmd: ['npm', 'run', 'dev'],
    run: { nature: ['service'], machine: ['node'], switches: {}, resume: 'na', evidence: 'package.json scripts.dev', unknown: [] } },
  'dev:server': { desc: '监视原生数据与脚本变更并重启开发网关', cmd: ['npm', 'run', 'dev:server'],
    run: { nature: ['service', 'writes-product'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/dev-server.mts', unknown: [], notes: ['构建失败保留上一版网关；旧进程退出前不启动新实例'] } },
  'blood:start': { desc: '启动零 Rust Blood 桌面端（自托管网关 + Win32/WebView2 壳）', cmd: ['npm', 'run', 'start:blood'],
    run: { nature: ['service', 'writes-product'], machine: ['windows', 'node'], switches: {}, resume: 'na', evidence: 'scripts/launch-blood.ps1', unknown: [] } },
  'blood:check': { desc: '运行 Blood 后端与原生 UI workspace 静态检查、lint 与 UI 单元测试', cmd: ['npm', 'run', 'check:blood'],
    run: { nature: ['read-only', 'guard'], machine: ['windows'], switches: {}, resume: 'na', evidence: 'package.json scripts.check:blood', unknown: [] } },
  'office:health': { desc: '检查办公机工程目录与维护入口', cmd: ['node', 'scripts/maintenance/office-health.ts'],
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/office-health.ts', unknown: [] } },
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
    docs: 'AGENTS.md',
    run: { nature: ['writes-product'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'package.json scripts.build（vite build && check-bundle-budget && precompress）', unknown: [], notes: ['PRECOMPRESS_JOBS 默认 2，有效范围 1–4；仅并行文件压缩，保持 Brotli 11 / gzip 9、预算与产物检查'] },
  },
  'build:runtime': {
    desc: '严格检查并编译服务、网关、工具和浏览器脚本；复用未变产物',
    cmd: ['npm', 'run', 'build:runtime'],
    docs: 'package.json',
    run: { nature: ['writes-product'], machine: ['node'], switches: {}, resume: 'idempotent', evidence: 'package.json scripts.build:runtime', unknown: [] },
  },
  'deploy:desktop': {
    desc: '自动判断无需更新、资源同步或升级，默认仅部署干净的 main 分支并静默安装重启',
    cmd: ['deploy-desktop.bat'], opts: '[-ReferenceIds 角色ID,角色ID] [-AllowBranchDeploy] [-AllowDirtyDeploy]；其他参数见桌面部署指南',
    run: {
      nature: ['writes-source', 'writes-product', 'writes-release', 'delete', 'service'], machine: ['windows'],
      switches: { '-ForceBuild': ['writes-product', 'writes-release'], '-SkipBuild': ['writes-release', 'delete', 'service'], '-Cleanup': ['delete'], '-UseInstaller': ['writes-release', 'delete', 'service'], '-ResourcesOnly': ['writes-product', 'delete', 'service'], '-QuietInstall': ['writes-release'], '-NoRestart': ['writes-release'], '-StartupRepair': ['writes-release', 'service'], '-ReferenceIds': ['writes-product'], '-AllowBranchDeploy': ['writes-product', 'writes-release'], '-AllowDirtyDeploy': ['writes-product', 'writes-release'] }, resume: 'idempotent',
      evidence: 'deploy-desktop.bat; scripts/maintenance/deploy-desktop-quick.ps1; scripts/lib/desktop-deploy-policy.ts; scripts/lib/workflow-runner.ts',
      unknown: [],
      notes: [
        '默认只允许干净的 main 分支进入部署：非 main 分支与部署域未提交改动会在构建前阻断，docs/、poc/、.gitignore 与未追踪实验目录自动排除。',
        '自动对比源码、构建与安装文件：一致跳过，仅资源变化则同步，程序变化则通过 desktop-local 增量重建并静默安装。',
        '保留个人 SQLite 数据；-NoRestart 保持退出，-StartupRepair 仅修复文档、图标与快捷方式，-ReferenceIds 仅同步指定角色参考图。',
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
    desc: '只读巡检核心源码目录中超过阈值的巨型文件（默认 1000 行，仅作参考，不阻断深模块合并）',
    cmd: ['node', 'scripts/maintenance/audit-file-size.ts'],
    opts: '[--limit 1000] [--json]',
    run: { nature: ['read-only'], machine: ['node'], switches: { '--json': ['read-only'] }, resume: 'na', evidence: 'scripts/maintenance/audit-file-size.ts', unknown: [] },
  },
  'check:contrast': {
    desc: '双主题全局与角色强调色对比度门禁（WCAG AA）',
    cmd: ['node', 'scripts/maintenance/check-contrast.ts', '--check'],
    docs: 'scripts/maintenance/check-contrast.ts:1',
    run: { nature: ['read-only', 'guard'], machine: ['node'], switches: {}, resume: 'na', evidence: 'scripts/maintenance/check-contrast.ts:288', unknown: [] },
  },
  'check:animations': {
    desc: 'GPU 合成属性门禁（禁 left/top/width/height 补间）',
    cmd: ['npm', 'run', 'lint:animations', '--', '--check'],
    docs: 'scripts/maintenance/lint-animations.ts:1',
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
    docs: 'AGENTS.md',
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
    needs: 'GPT-SoVITS 已有本机脚本；VoxCPM2 已改由原生 huiyu-voxcpm2.exe 按需托管。',
    run: { nature: ['read-only'], machine: ['windows'], switches: { '-Action': ['service'], '-Engine': ['read-only'] }, resume: 'na',
      evidence: 'scripts/lib/managed-voice.ps1', unknown: ['真实角色发音与当时可用显存需另验'],
      notes: ['默认仅状态探测；GPT 复用已有 Voice 启停脚本；VoxCPM2 由原生运行时直接托管。'] },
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
