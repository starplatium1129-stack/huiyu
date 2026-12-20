# 桌面分发：Node 去向、安装范围与双层更新

## 当前安装包

默认的完整包与升级包都使用 SOLID LZMA；开发部署保留 `desktop-tauri/tauri.local.json` 的无压缩快速模式。**发行仍为 perMachine，本次没有迁移任何现有安装，也没有新的包体实测数字。** 对照 [12 月的隔离实验](anima-sdcpp-parity.md)：92.5 MB 是旧 Node 文件的大小；82 项 QQ 内容移出当时的 SOLID zlib 包减少 34.69 MB，不应再次计入本轮收益。

| 路径 / 调用者 | 谁需要 Node | 默认分发 / 结论 |
| --- | --- | --- |
| `desktop-tauri/src-tauri/binaries/node-x86_64-pc-windows-msvc.exe` | 无现行调用 | 路径未跟踪，`binaries/` 忽略，`bundle.externalBin=[]`；Tauri 只映射配置中的资源，不打包这个旧 sidecar。别删除用户机器上的未知文件。 |
| `desktop-tauri/src-tauri/src/gateway.rs` → `Engine/huiyu-runtime.exe`；`desktop-stage-resources.ts::stageDesktopCli` → `Bin/{huiyu-cli,huiyu-mcp,cli-anything-huiyu}.exe` | 无 | 网关和三个 CLI/MCP 入口都是 Rust；`verifyDesktopCli` 校验别名并拒绝旧 `Engine/Node/node.exe`、CLI 的 .mjs。WebView2 执行界面 JS，不是 node.exe。 |
| `runtime-rs/src/companion_channels/qq.rs::worker` → `qq_extension.rs::resolve` → Tencent QQ SDK worker | QQ 启用时强依赖 | 默认随包 `Extensions/qq-extension.json`，另发 `HUIYU-QQ-<版本>.zip`（固定 Node、worker、SDK、ws 与许可证），工作区的版本树按清单校验。开发模式使用 PATH 的 node。缺包提示安装 QQ，不影响绘遇主程序。 |
| `scripts/lib/desktop-qq-extension.ts`、`desktop-stage-resources.ts`、`release-desktop-update.ts` | 发行机需要 Windows Node **文件**作为 QQ 清单/ZIP 输入；不是启动主程序时的依赖 | `package.json` 的可选依赖 `node-win-x64@24.18.0` 提供该文件。只有 `AICS_BUNDLE_QQ_SDK=1` 才离线内嵌到 `Extensions/qq-sdk/`；与按需 ZIP 现共用同一文件映射。已有安装目录按兼容逻辑识别，旧清单和退出占用检查保留。 |
| `runtime-rs/src/desktop_tools/commands.rs::resolve` | 仅操作者启用可信通用命令并显式选择 node/npm/npx 时 | 解析系统 PATH；npm/npx 要求安装的 Node 和其 npm CLI。绝不借调 QQ 专用 Node，不是桌面必需功能。 |
| `scripts/build-node.mts`、Vite、npm、发布/部署脚本；`tools/{gsv-native,h3-native,voxcpm-native}/build.ps1` | 开发/构建工具 | 用宿主 Node，三份原生工具构建脚本可选用仓库 node-win-x64 再找 PATH；不是用户桌面二进制对 Node 的调用。 |
| `tools/huiyu-wechat-bridge`、`tools/muse-wechat-card/cloudfunctions/museCard` | 分别在外部 OpenClaw 插件宿主、微信云函数 Node 环境执行 | 不由桌面启动，不在桌面资源映射里；不能据此给所有用户捆绑 Node。sd.cpp 等开发打包工具也可能调用系统 node，不等同于应用内置解释器。 |
| `game-install-policy.nsh`、`desktop-deploy-guard.ps1`、`desktop-installer-binding.ts`、旧资源账本 | 无 | 用于旧程序占用 / 安装身份匹配，不是启动入口。已从新候选的差分保留规则移除失效的 Engine/Node；绝不跳过旧版清理保护。 |

审计可复现：在仓库根目录执行 `git ls-files -- desktop-tauri/src-tauri/binaries`，再用 `git grep -nIE 'node-x86_64|node-win-x64|node\.exe|qq-sdk-worker|AICS_BUNDLE_QQ_SDK|externalBin'` 查源码；发布前另查暂存目录的 `System/Manifests/bundled-resource-inventory.json`，并与 NSIS 实际 File 指令、生成包及安装后的实物逐项对照。源码审计不能确认用户本地被忽略的旧缓存。

## currentUser：先识别，再迁移

Windows 开发机可运行 `powershell -NoProfile -File scripts/maintenance/deploy-desktop-quick.ps1 -InspectInstallScope`。**只读预检**：在日志、关进程和 UAC 之前退出；输出 HKCU/HKLM 两个注册表视图及建议，不执行建议。默认候选为当前用户的 `%LOCALAPPDATA%\HUIYU`，不是数据目录 `com.aics.studio`。路径和登记不证明目录归属：定制目录、孤儿目录、键读取错误、双范围/版本冲突一律人工复核；没有登记的非默认路径和使用 GUID 登记的旧 MSI/WiX 不在该预检覆盖范围。

- **接线前不能翻转一个 JSON 键就发布。** [NSIS 模板](../../desktop-tauri/src-tauri/installer/vendor/tauri-2.12.5.nsi) 按 installMode 切换请求级别、SHCTX 和默认位置；`build-game-installer.ts` 保留旧产品登记名，但把默认目录名改为 HUIYU。外层 WPF 的 `InstallEngine.Existing` 只从 HKLM 选旧版、默认 Program Files，`Run` 显式 runas；`app.manifest` 虽是 asInvoker，仍会弹 UAC。`deploy-desktop-quick.ps1` 会在写入前 RunAs；`desktop-deploy-context.ps1` 查两种登记、无登记默认 Program Files；无变更直写会提前退出。更新器的 passive 表示无向导，不等于免 UAC。
- **干净机器或已核实的同用户安装：** 下一阶段同一构建绑定记录 NSIS 范围、目标、包种与签名；包装器据已绑定的候选范围选择 HKCU、asInvoker、仅当前用户快捷方式。只允许确认归属的用户目录；不接受指向 Program Files、系统目录、重解析点或其他用户的目标。部署和更新仅按已验证范围分流；禁止“写失败就提权再试”。不改 HKLM、不放宽 ACL、不关 UAC。
- **既有 perMachine：** 常规更新继续用旧范围；不把 perUser 升级包直接覆盖到 Program Files。用户显式选迁移时先保存并完全退出，核对已装版本/路径、备份和当前用户资料回执。用**完整的同版本或兼容的新版**在独立用户目录安装；首次启动必须核对网关、资料、工作区和快捷方式，失败仍保留可启动的旧版。只有用户确认后，另行提供原范围卸载入口（保留资料，可能需要一次管理员许可）；多用户机器不自动卸掉共享安装。不要用纯用户过程修改机器登记，也不允许旧管理员卸载流程接触新用户可写目录。工作区、SQLite、模型、聊天、回执、第三方路径不纳入安装器清理。
- **回退：** 未切换前删除的只能是新建暂存目录；已切换则恢复已验证的旧快捷方式/活动槽位，保留两套诊断回执，不直接降级已迁移的数据库。旧壳与新数据不兼容时走单独兼容修复，不自动还原覆盖用户新数据。跨范围无人值守升级、普通用户安装、双账户及覆盖卸载通过 Windows 门禁后再启用 currentUser 通道。

## 自动更新传输：镜像只提供字节

官方 `latest.json` 仍决定版本、平台、下载地址和签名；检查清单本身失败不会改信第三方元数据。首次下载从原源开始；仅对本仓库固定版本的 full/upgrade 公共 HTTPS 资产，允许按顺序尝试仓库已使用的 gh-proxy.org、ghfast.top。镜像可看到公共资产路径和访问来源；设置 `HUIYU_UPDATER_OFFICIAL_ONLY=1` 可只走原源。带凭据、自定义请求头、查询参数或其他发布地址不做代理。备用请求不携带原源的自定义头、Cookie 或 Referer，重定向限于批准的 HTTPS 主机。

连接/读取超时、可识别的断流、404/408 或指定的临时 5xx 可切换；认证/权限拒绝、429、证书、缓存写入、大小、签名校验失败直接报错。每个源最多访问一轮，不无限重试；原有无效 Range 的同源整包重试最多一次。跨源不发送另一源的 ETag/Range，不拼接不同源的字节；同源续传还必须匹配最终资源、强 ETag、总长与 Content-Range。取消后不会另起任务。镜像返回的**完整同一安装包**必须通过现有内置公钥、原签名及同一版本策略，随后才进入维护和 Tauri 安装。没有新的签名格式或信任根。

## 两层更新设计（尚未接入运行时）

1. **壳：** Tauri 宿主、前端、最小引导/修复与验证器跟随已签名 NSIS；目前 frontendDist（desktop-tauri/web）与实际网关提供的 Resources/dist 都要纳入壳的版本绑定，不能把正在加载的前端拆进可独立切换的内容包。保留完整离线修复包作为退路，不通过资源更新器替换宿主、更新器或公钥。
2. **资源：** 固定发布地址下提供版本化资源清单、分离签名及不可变资产。用壳内固定的发布公钥和既有库先验证**收到的原始清单字节**，再按[机器可读 JSON Schema](../schemas/desktop-resources-v1.schema.json)解析。校验产品、平台、通道、单调序号、壳版本区间、协议和资源组依赖。包名不是任意 URL；仅从允许的固定仓库/标签下载。每包有压缩长/哈希、解压长与逐文件身份，目录只允许受管 Engine/Resources。默认只取必要且缺失的包；按摘要复用完整的已验证包，不做未经验证的二进制补丁。
3. **事务：** 以清单摘要建不可变资源槽。在用户安装根同卷暂存；验证总空间、解压上限、条目总数、路径唯一性（Windows 大小写/尾点/空格/保留名）、拒绝链接、ADS、越界及多余条目；核对展开总量和每文件长度/哈希。不解释包内命令。新壳与必要资源都齐备且兼容后才静默停接新任务、保存回执、关闭旧网关，原子替换活动指针记录 `{shellVersion, manifestSha256, sequence, previous, pendingHealth}`。首次启动通过协议握手、资源读取、工作区可用性才提交。签名不改变系统写入权限；perMachine 的受保护引擎仍走原范围安装流程，不用提权进程从用户可写树加载原生模块。
4. **失败与回滚：** 下载失败、磁盘满、取消或验签失败均不动活动槽。崩溃时根据日志完成或撤销指针切换；健康检查失败仅回到已缓存、已验证、与现有壳和数据兼容的上一对，不能因网络上的旧清单降低已见序号。若无可用上一对，启动修复入口并保留工作区。启用壳级回滚之前必须有并行壳槽或已验签、兼容的壳恢复包；今天的 NSIS 不等于已有 A/B 壳。回收仅限本应用有绑定回执且无引用的槽，保留最后已知良好的一份。

## Windows 发版门禁

- 同输入做 zlib/LZMA 的 full、upgrade 与本机无压缩构建：记录 EXE/压缩 payload 字节、打包耗时、安装和解压耗时、签名与回执。普通/管理员账户、无系统 Node、QQ 缺失/手动 ZIP/离线内嵌、CLI/MCP、首次安装及 WebView2 缺失的结果分开记录。
- Win10/11 x64 + WebView2：Program Files 的旧版 NSIS（含旧 gateway/Node）、自定义盘、WiX 如适用、HKCU 新装、重复登记、双用户、管理员凭据属于另一账户。测覆盖、静默更新、卸载保留数据、迁移取消/UAC 拒绝、文件占用与回滚，检查启动路径、注册表视图、快捷方式及其他用户不受影响。
- 控制面板实际下载：官方成功；超时→镜像；中断恢复；同名不同字节或签名/版本错误不安装；代理/断网、盘满、取消、网关无法保存、安装器失败时定位准确且旧版仍可用。用 release 原钥验正式候选，不在云端触碰私钥。
- 在保留 Defender/SmartScreen 等正常保护的干净 VM 测带签名的**外壳、解出的 NSIS、引擎和 QQ 扩展**，记录 Windows/检测引擎版本、文件身份、警告/隔离及恢复路径。无告警不是其他杀软无误报的保证；此类检查及实际体积都不能用 Linux 代替。
