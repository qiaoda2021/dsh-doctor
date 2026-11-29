# DSH Doctor

DSH 环境诊断与用户确认修复插件。安装启用后自动体检运行时、安装、profile 配置、插件、工作区、日志和网络接入点，并提供有证据的建议。

**默认扫描不修改用户配置。修复先预览具体方案，再由用户同意，之后才备份、执行和复检。** 诊断本身使用本地规则，不要求配置本插件作者的 GPT、DeepSeek 或其他模型 API key。

当前公开预发布版本：**0.9.0-beta.11**（prerelease）。

## 保留：界面故障定位

- 原五个页签内增加分层证据：Host 资源可获取、浏览器模块工厂已执行、组件已注册、实际挂载分开显示，前一阶段不推定后一阶段。
- 通过公开模块状态、Slot 注册台账与错误监督通道读取闭合状态；第三方实际挂载仍保留待核对。Doctor 自身通过 React 生命周期和侧栏 `active` 区分已挂载、当前选中和当前未选中。
- 回报仅来自通过真实 Connection 认证的所有者浏览器。不上传错误正文、堆栈、URL/query、cookie、密钥、聊天或页面内容；内存有容量、版本、代际、顺序与 2 分钟时效限制。
- 缺少 `browserPeer` 的旧宿主不启用网页修复与浏览器回报；诊断和对话修复链保持。公开模块或 Slot 能力缺失时显示未支持，不把未知刷绿，不改原始健康分或遮蔽既有故障。
- 保留现有布局、主题 CSS、五页签、修复预览、真实用户确认、一次性令牌、备份、复检及回滚。不新增依赖，不自动重装或降级。
- 安装与启用状态以原生插件管理器结果为准，按提示刷新页面或重启 DSH。自动化逻辑/HTTP 测试不等于真人视觉、点击或第三方挂载证明。

## 安装与首次使用

1. 从本仓库 [Releases](<https://github.com/qiaoda2021/dsh-doctor/releases>) 下载本版本 `dsh-doctor-0.9.0-beta.11.tgz` 并保留为文件。安装时无需自行编辑 DSH 的 profile 清单或 lockfile。
2. 在 DSH 的插件管理入口安装该本地包并启用。支持插件管理工具的会话也可使用下列参数，将占位路径替换为下载文件的绝对路径：

   ```json
   { "action": "install_bundle", "target": "file:/ABSOLUTE/PATH/dsh-doctor-0.9.0-beta.11.tgz" }
   ```

   Windows 的 file 路径使用正斜杠。升级以插件管理器的结果为准；若提示重启，重启 DSH；已打开的 GUI 还应刷新页面。
3. 启用后插件会自动做首轮体检。打开侧栏 DSH Doctor 查看结果；“刷新体检数据”会等待实际重采集完成。
4. 插件自动发现当前用户的 DSH home、profile、工作区和 Web 地址，没有预置作者的用户名、盘符、代理端口或域名绕过例外。

> 安装前核对 Release 的版本与 `SHA256SUMS.txt`。升级使用原生插件管理器，保留此前安装包以便回退。

## 普通用户的修复流程

```text
自动体检 → 问题及证据 → 对应修复入口 → 准备并预览 → 用户确认
                                                 ↓
                                本地备份 → 执行 → 复检 → 结果/回滚
```

- 「概览」和「问题」页会标出具体异常。支持处理的条目旁显示「修复」按钮，点击在该条目下准备并预览对应方案；需要代理地址时先由你填写。其它条目提供「查看建议」，不显示虚假的自动修复承诺。
- 点击「修复」只进入输入/预览，不直接写文件；仍需核对方案、勾选同意并确认执行。「问题」页底部保留执行记录与回滚入口。
- 预览展示目标文件、操作、改动大小、风险和重启要求，不展示配置正文或密钥值。
- 准备和预览不修改配置。用户勾选同意当前方案并点击确认后才执行；取消只关闭预览。
- 面板确认凭据绑定方案或执行记录，最多 5 分钟有效且只能使用一次。重新准备、预览或方案变化后须重新确认。
- 从智能体调用 `dsh_repair apply/rollback` 时，单纯填写 `confirm` 也不会视为用户同意；插件另向真实用户发起确认问题。缺少用户答复通道时保留原配置。
- 本人主动输入 `/doctor repair apply <planId> --yes` 或回滚命令，是另一条人类命令入口，不把模型生成的命令当作自动同意。
- 文件修复写前校验并备份，复检失败会尝试回滚；插件启用则保存原状态并提供显式回滚。后续文件变化、活动日志等情况可能使回滚受阻，结果会明确显示。
- 配置写入可能要下次启动才生效。“文件已复检通过”和“当前进程已经采用新配置”分别展示。

## 目前支持的执行动作

| 动作 | 修改范围 | 用户输入/限制 |
|---|---|---|
| `proxy-env` | 当前 DSH home 的 `.env` 中代理路由变量 | 用户明确提供 HTTP(S) 代理 URL；不猜地址、不读取代理密码，不覆盖既有 `NO_PROXY` 和其他配置 |
| `strip-bom` | 当前 profile 的 `package.json` 或 `cordis.patch.yml` | 仅去掉开头的 UTF-8 BOM；不重序列化 JSON、不扩大到其他文件 |
| `secret-cleanup` | 受支持的本地 DSH 日志 | 先列范围，延后近期活动文件；覆盖不完整则显示 partial，不宣称全部清净 |
| `plugin-enable` | 原生管理器中一个可寻址的禁用前端条目 | 仅在 bundle 仍启用且有明确前端声明时提供；target 使用真实 entryId；不自动重装、降版或重启 |
| `plugin-quarantine` | 当前 profile 的 `cordis.patch.yml` | 仅对非核心异常条目写入 `disabled: true`（不删包，保留注释与 `!!js` 标签），`dsh-doctor`/`connection`/`layout`/`settings` 等核心条目硬保护不可隔离 |
| `compat-exempt` | 当前 profile 的 `package.json`（`dsh.profile.compat`） | 针对加载期兼容冲突写入精确版本豁免（不绕过未确认范围），支持一键回滚 |
| `workspace-exclude` | 当前 profile 的 `package.json`（`dsh.profile.workspace`） | 针对发布年龄校验补全可信包白名单，用户确认后写入并支持回滚 |
| `session-archive` | 当前 DSH home 下已检出损坏的单个会话文件 | 将损坏会话移至独立归档目录隔离（不直接删除），支持一键还原回滚 |

备份可能包含修复前的敏感配置或日志，**只保留在本地**，不要连同备份、执行记录或原始诊断目录上传 GitHub。提交问题时优先使用插件生成的脱敏导出或脱敏求助报告，并自行检查导出内容。

## 对话、命令与离线救援 CLI

- `dsh_doctor`：扫描、分组覆盖、来源、按症状分诊（`symptom`）、脱敏导出与求助摘要（`format: "discussion"`）；可传 `candidateDir` 只读预检本地包目录。
- `dsh_repair`：`list / prepare / preview / apply / rollback / history`；apply 和 rollback 走真实用户确认。
- `/doctor`：本人命令体检及覆盖；`/doctor preflight "本地候选包目录"` 看声明预检；`/doctor triage [症状]` 按症状分诊；`/doctor discussion` 生成脱敏可粘贴求助报告；`/doctor baseline|diff|verify|mute|unmute|muted` 持续治理；`/doctor tax` 查看插件上下文与热路径开销；`/doctor export json` 导出脱敏 JSON。
- **离线 CLI（DSH 无法启动时可用）**：
  - `dsh-doctor scan [--envelope]`：运行体检（`--envelope` 输出社区 `dsh-doctor/v1` 信封，退出码 `0/1/2`）
  - `dsh-doctor boot [--import-probe]`：离线启动预检（静态检查缺失 `dsh.bundle.patch`、重复 id、BOM、YAML 语法；`--import-probe` 在隔离子进程测模块导入）
  - `dsh-doctor checkpoint [create|list|diff <id>]` & `rollback <id> --yes`：轻量配置快照（不含 `node_modules`/凭据/会话），回滚前自动先备份当前态
  - `dsh-doctor quarantine <entryId> --yes` / `unquarantine <entryId> --yes`：可逆隔离或恢复异常插件条目

在对话里可直接说：“检查 DSH 环境，把支持修复的问题先列方案，等我确认再执行。”

准备快照 15 分钟后过期。代理地址含账号密码、越界目标、链接目标、计划篡改和写前文件漂移都不会直接执行，需先核对并重新准备。

## 诊断覆盖与持续治理

- **静态配置与模型真坑（只读）**：检查补丁覆写丢字段（`config-clobber`）、拼错或失效补丁（`dead-patch` 含拼写提示）、重复 `id`、前端 `exports["./client"]` 缺失、`openai-*` 缺 `/v1` 与 `anthropic-messages` 误带 `/v1`、`headers` 明文密钥、非推理模型误配 `reasoningEfforts`、悬空默认模型。
- **桌面端与会话完整性**：只读评估桌面端 `dsh-auth-*` cookie 堆积与 16 KiB 请求头余量（HTTP 431 预警，库被独占时诚实报未知）；抽检近期会话的 zstd 容器帧、首帧与空 `tool_call` ID 链及 >50 MiB 超大会话。
- **Shell `data-slot` 锚点观测**：浏览器回报在既有 16 KiB 与所有者围栏下，只读采集壳的 `data-slot` / `data-slot-error` 渲染与恢复台账（不采集页面文本）。
- **持续治理闭环**：默认扫描零写盘；显式保存基线后提供四分账对比（新增 / 真修好 / 已静音非修好 / 仍未解决）、跨重启修复验回，以及必填原因的误报静音台账（静音项单独列明，不伪装成通过）。

## 提示如何分级

- **普通信息**：缺少可选的市场兼容资料、只缺手动命令但已找到宿主安装命令文件。它们保留说明，不计故障，也不冒充安装或兼容性已验证通过。
- **提醒**：手动 pnpm 不可用且宿主安装通道尚未核实，或已批准精确版本豁免后仍需注意的加载要求。
- **故障**：宿主安装命令所需文件缺失，或实际 `engines.dsh` / DSH peer 要求不满足。市场展示字段与真实加载冲突分别判断，不用填写了多少元数据来推断插件坏没坏。
- 内置安装器按宿主提供的命令事实核对文件，本次体检不执行安装，也不读取或回显其环境变量值。只看到配置或文件存在，不等于运行测试成功。

## 网络、诊断与隐私

- 接入点探测执行 DNS → TCP → TLS → HTTP，不发送 Authorization、cookie、模型凭据或 completion。
- 匿名 401/403 表示端点有响应，不证明 key、额度或模型可用。429、5xx、超时、DNS/TLS 等分别说明，不用一条短超时断言“没有代理”。
- HTTP 路由由实际 Node 版本、环境代理开关和宿主 dispatcher 决定；DNS/TCP/TLS 是独立连接，不预设四步同一路径。
- 默认每目标配置 12000ms 总预算、3000ms 单步；可配置预算，单步上限 4000ms。预算是调度目标，不是严格 SLA；重试和响应体读取可能增加实际耗时。
- 自动首轮体检之后，面板/工具按需刷新并使用短缓存；这是按需诊断，不是常驻高频后台扫描器。未知、未完成、旧快照与失败分开显示。
- 模型凭据仅检查存在性；日志泄露扫描只显示类型、数量和路径，不把命中值输出给面板。脱敏导出与含原内容的本地备份是两类不同文件。
- 环境健康分不是测试通过率或开发进度；根因的证据分也不是经过真实故障语料校准的概率。

## 支持与验证边界

- Node 声明：`^22.19.0 || >=24.0.0`；需要支持 Cordis 插件、工具与 Connection 的 DSH。能力缺失时对应入口降级，不开放匿名修复路由。
- beta.11 已适配 macOS 应用资源根、CLI 入口、Linux XDG/macOS 应用数据目录、标准 file URL 与 POSIX 命令权限。Windows 回归和模拟分支不代表真实 macOS/Linux 通过，原生跨平台矩阵仍待独立验收。
- 本版在 Windows x64 / Node 24.21.0 完成 59 个自动化套件（1954 通过 / 0 失败 / 0 异常）及临时 profile 内的真实 DSH 0.2.2-rc.3 Host / BrowserAuth HTTP 围栏（16/16）回归；同时保留 DSH 0.2.1-rc.2/rc.4 契约兼容与 Node 22.19.0 截断 Zstd 阻写检查，但本版未重做 Node 22、macOS/Linux、跨机及完整带凭据模型 turn 验收。真实安装、完整桌面与真人视觉须分别验收。
- 界面与主要诊断文案为中文。缺少系统代理环境变量时不会假定其他应用的系统代理已被 Node 使用；目前不自动发现注册表、钥匙串或系统代理密码。

## 模型体验与上下文开销（Model Experience）

- **固定工具面与 KV Cache 友好**：本插件始终只向模型注册 2 个固定工具（`dsh_doctor`、`dsh_repair`），工具 schema 位于系统固定前缀，不会随会话轮次变化而破坏 DeepSeek 提示词缓存（KV Cache）复用。
- **有界返回体积**：`dsh_doctor` 默认输出精简 `compact` 摘要，避免单次工具返回占用大量上下文；仅在显式请求 `format: "markdown"` / `"json"` / `"discussion"` 时输出完整明细。
- **整机插件税自查**：在活跃宿主会话内，可通过面板「插件」页或 `/doctor tax` 只读查看当前工具定义估算 token（按 ~4 字符/token 估算）与热路径事件监听器扇出数量。

## 许可证

[Apache License 2.0](<LICENSE>)，标准正文来源为 [Apache 官方许可证](<https://www.apache.org/licenses/LICENSE-2.0.txt>)。本项目不是 DeepSeek 官方产品。
