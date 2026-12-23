# 界面文案提取与国际化门禁

从仓库根目录运行，使用项目已锁定的 Vue 编译器和 TypeScript；不启动服务、不执行被扫描的业务代码、不修改源文件或用户数据。

```sh
node scripts/maintenance/i18n-audit.mts --extract src/views/CharacterView.vue > character-copy.json
node scripts/maintenance/i18n-audit.mts --extract src/components/director src/views/PromptBuilderView.vue > director-copy.json
node scripts/maintenance/i18n-audit.mts --check
node scripts/maintenance/i18n-audit.mts --check --changed
node scripts/maintenance/i18n-audit.mts --check --changed --base origin/main
node scripts/maintenance/i18n-audit.mts --check --whitelist src/components/UiLanguageSelector.vue
node scripts/maintenance/i18n-audit.mts --check --all --json > site-i18n.json
```

- **提取**：按完整文案去重。每条记录含首个文件、1 起算行号、中文原文（插值规整成命名占位符）、建议键和占位符集合；所有出现位置保存在 `locations`（文件、行、列、语法位置）。例如“欢迎 {{ person.name }}”提取为“欢迎 {name}”。复杂表达式用稳定的 `{value}`、`{value2}` 等区分；落地时查看原绑定并命名为业务参数。建议键便于定位，并非要提交的最终译名。
- **词典**：不运行动态 import。检查 `createTranslator` 的对象（含常量、静态 spread、SFC 内联词典），以及 `createLocaleBook` 的中文对象和由 `en` / `ja` 独立静态 import 引用的默认导出对象。键、三语非空值、命名占位符集合、重复键都会校验。角色房间中文键映射的旧双列状态表也纳入。无法静态求值、缺文件、语言包接错或未被登记都会报错，不按空词典通过。占位符的顺序可以不同，集合不能不同；品牌名在不同语言中相同不算漏译。
- **增量门禁**：默认检查全部词典和 `src/` 的目录清单，但只在已验收文件中拦截硬编码。固定名单在 `scripts/lib/i18n/scopes.mts`，删除文件里的 i18n import 不会让该文件自行退出门禁。一批页面完成时追加其**实际验收的**文件或目录；可重用 `--whitelist <路径> [更多路径]` 对候选范围立即严格检查。不要用新基线、模糊通配或整目录豁免消掉债务。
- **Git 变更行门禁**：`--changed` 只对相对 `--base <git-ref>`（默认 `HEAD`，含暂存、未暂存与未跟踪的 `src/` 源码）新增或修改的行启用严格拦截，阻止在尚未迁完的目录里继续引入新的硬编码中文。普通 `npm run wf -- check` 在 Vue/TS 源码或审计工具变更时会运行 `--check --changed`。
- **最小粒度非 UI 标注**：确属非 UI 的内部技术值、持久化标签、多语搜索别名或装饰性字标，在追踪全部消费者确认不应翻译后，可在**同行**或**紧邻上一行**显式标注原因：`// i18n-ignore: <原因>`、`/* i18n-ignore: <原因> */` 或 `<!-- i18n-ignore: <原因> -->`。无冒号或空原因会被直接判错，且标注永远只作用于单行（禁止整块/整文件豁免）。JSON 报告通过 `ignoredCount` / `ignored` 保留完整审计记录。
- **全量门禁**：`--all` 将整个 `src/` 作为严格范围，即便是默认增量范围以外的候选也使进程失败。报告按目录区分出现次数、命中/扫描文件数，机器版另列去重文本数和逐条违例。有限范围通过不等于全站翻译完成。
- **判读**：模板文本/插值，可见属性（含 title、placeholder、aria-label、label、alt）、事件处理器里的文案、脚本字符串与模板字符串均通过语法树提取。忽略类型、注释、正则、console、URL、类名与稳定 ID 等技术位置。含汉字的日文也会成为候选。脚本字符串可能是角色资料、提示词原文或其他内容，不等同于应翻译的 UI；先追踪消费者，保留用户数据、技术名和提交载荷。运行时才产生的字符串、CSS 生成内容及外部接口正文不在 Vue/TS 提取承诺内，不能用静态零结果代替切语言实测。

退出码：0 完成且门禁通过，1 存在解析/词典/受保护文案问题，2 命令参数或输入路径不可用。`--extract` 的标准输出仅含 JSON；解析错误另写到标准错误，不会把未解析的文件当成没有文案。
