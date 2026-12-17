# 原生历史分叉与 CLI 独立会话可行性

2026-12-15 · macOS arm64 · [上一轮 ACP 能力调查](session-copy-fork-acp.md)的补充。研究范围为当前 [11 种 advisor](../packages/opencode/src/session/external-schema.ts#L4)。以下研究记录保留实验时的架构和接入建议。

## 独立 CLI 编程权限

在输入框选择 CLI 后，用「CLI 权限」选择当前会话的模式。已有会话可在空闲时修改，下一轮使用新设置。新草稿、旧会话缺省模式、工具创建的会话和 CLI 分支均从受限模式开始。每次提升需在界面确认。服务端的创建与更新接口可直接指定模式，仅应授权可信调用者访问后端。高权限会话在本机保存与会话、项目、目录、工作区、厂商和模式匹配的授权记录。同步的元数据本身不能启用写权限。带额外拒绝或询问规则的会话无法提升权限。

| 客户端 | 受限 | 工作区写入 | 请求批准 | 厂商默认、完全访问 |
| --- | --- | --- | --- | --- |
| Codex | 只读沙箱 | 原生 workspace-write，禁用额外临时目录写入 | — | 支持 |
| Claude Code | 禁用工具 | 受限文件工具，可搜索和编辑，禁用命令及 MCP | 原生 stdio 请求转到 OpenCode，单次允许或拒绝 | 支持 |
| Pi | 禁用工具和扩展 | — | — | 支持，完全访问还信任项目本地配置 |
| DSH | 只读 | 原生 workspace-write | — | 支持，实际取决于 headless 配置 |
| Grok | 只读沙箱和工具白名单 | — | — | 支持 |
| Factory Droid | 只读工具白名单 | — | — | 支持，保留禁用云同步 |

厂商默认遵循本机配置和非交互限制。完全访问允许厂商程序以当前账户权限运行命令，可能写入项目外文件。工具、MCP、Skills、子智能体和压缩由各 CLI 实现和配置决定。Claude 的请求批准模式仅处理厂商发给宿主的请求，关闭自动批准和无人值守放行。Grok 的非交互 acceptEdits 拒绝了测试命令，免审批模式配合 workspace 沙箱可写入工作目录外的临时路径，故不提供工作区写入选项。

时间线展示厂商 JSONL 中可识别的命令、文件操作和工具结果，按调用 ID 更新，限制文本长度并遮盖常见凭据。工具输出仍可能含敏感内容。厂商未输出的事件无法展示。带工具的原生会话可继续对话，历史分叉仍受各适配器支持的记录类型限制。CLI 输入仍限文本。

## 第四阶段独立 CLI 适配

2026-12-16 在 macOS arm64 复核七种客户端，2026-12-18 接入 Kiro。新建会话、`session_launch`、参考分支目标和会话图使用[统一 CLI 能力声明](../packages/util/src/cli-capabilities.ts)。声明描述产品已支持的操作，安装状态、认证、配置和历史可恢复性仍需在执行时校验。ACP 按连接握手协商。六种历史类独立 CLI 都支持可验证的纯文本消息切点，Kiro 只提供续聊。

| 客户端 | 独立 CLI 结果 | 证据和限制 |
| --- | --- | --- |
| [Grok 1.0.112](../packages/opencode/src/agent-backend/cli-builders.ts) | 已接入 | 只读沙箱及工具限制。标准输入带固定正文前缀，避免开头的斜杠被解释为命令。隔离 sidecar 验证精确 UUID、重启续聊。另以模拟模型验证 CLI 与 ACP 在同一原生身份上往返 |
| [Droid 1.29.0](../packages/opencode/src/agent-backend/cli-droid.ts) | 已接入 | 仅允许读取、搜索和列目录。厂商会为缺失 UUID 新建会话，恢复前检查默认 HOME 下的 .factory、目录、唯一文件、v2 记录和完成状态。最多 32 MiB。自定义配置根被拒绝。其他进程在验证后替换记录仍有竞态 |
| Qoder CLI 1.1.92 | 待核验 | 隔离环境停在认证，尚待精确恢复与身份验证 |
| [Kiro 3.11.1](../packages/opencode/src/agent-backend/cli-kiro.ts) | 已接入，仅文本续聊 | 通道使用 OpenCode 数据目录下的专用 `KIRO_HOME`，登录保留，会话与受限 agent 不进入用户 `~/.kiro`。受限模式使用无工具的自建 agent 和不信任工作区；厂商默认与完全访问显式使用内置 `vibe` agent，因为续接会沿用上次的 agent。续接前核对本机记录，避免转向云端。不支持历史分叉 |
| Antigravity 1.6.0 | 续聊已验证，权限边界不达标 | 真实账号续聊和未知 ID 拒绝通过。受限 agent 仍可访问用户全局 MCP，deny `mcp(*)` 只拦截工具调用，资源列表和读取仍可用 |
| Devin 3000.17.16 | 待核验 | 打印模式拒绝测试的流式 JSON 和只读参数。按时间猜测原生 ID 有并发歧义 |
| [Cline 3.0.76](../packages/opencode/test/agent-backend/cli-cline.test.ts) | 待核验 | 交互终端续聊成功，JSON 输出中的运行 ID 与持久化 ID 不同，JSON 模式按持久化 ID 续聊失败 |

### Kiro、Antigravity 和 Qoder 的独立 CLI 复核

本轮使用独立 HOME、合成配置、临时工作目录与回环模型，保留用户原有认证和会话。下列实验没有开放新的产品入口。

- **Kiro 3.11.0**。`--v3 --workspace-trust=untrusted --trust-tools= --sandbox` 支持 stdin 和按 `sess_<UUID>` 续接。禁用工作区信任后用户级 MCP 仍会启动，即使 agent 设置了 `tools: []` 和 `includeMcpJson: false`。专用且独立于 HOME 的 `KIRO_HOME` 可以隔离普通用户配置。身份事件可能先于认证失败，建议等同轮 `runFinished.data.stopReason` 为 `end_turn`、回答非空且进程成功退出后再绑定。仍需验证认证后的工具拒绝与两轮成功事件。[Headless](https://kiro.dev/docs/cli/headless/) · [配置](https://kiro.dev/docs/custom-agents/configuration-reference/) · [沙箱](https://kiro.dev/docs/sandbox/)
- **Antigravity 1.5.31**。在专用设置中选择 `modelProvider=gemini`，配合合成密钥和 `GOOGLE_GEMINI_BASE_URL` 成功访问本地 Gemini SSE。`init`、`step_update`、`result` 可组成完整回合，双向 NDJSON 和 `--conversation <UUID>` 跨进程续聊均保留历史。错误 UUID 在模型调用前被拒。指定 `tools: []` 且 `excludeDefaultComponents: true` 的 agent 后，模拟的写文件和 shell 工具均被拒，但 `manage_task` 的 list 可执行。接入前需隔离配置、核验任务工具的写入边界，避免依赖与禁用斜杠命令冲突的 plan 模式。[认证](https://antigravity.google/docs/install?tab=cli#using-a-gemini-api-key) · [协议](https://antigravity.google/docs/cli/headless) · [工具配置](https://antigravity.google/docs/subagents)
- **2026-12-18 真实账号复核**。Kiro 3.11.1 与 Antigravity 1.6.0 使用本机已登录账号、临时工作目录和含 `notes.txt` 的样本执行，未改动用户配置。
  - **Kiro**。`KIRO_HOME` 指向专用目录时 `whoami` 仍显示登录，会话写入该目录。命令为 `chat --v3 --no-interactive --output-format stream-json --workspace-trust=untrusted --trust-tools= --agent <受限 agent>`，agent 设 `tools: []`、`includeMcpJson: false`、`mcpServers: {}`。首轮要求写文件和执行 `touch`，只出现 `load_resource`，无文件产生。`--resume-id` 第二轮尝试加载 `fs_write`、`execute_bash` 等均返回不在目录中，模型复述两轮标记。在 `KIRO_HOME/settings/mcp.json` 放置记录启动的探针，受限 agent 两次运行均未启动，默认 agent 启动探针，并在非交互审批下拒绝写入和命令。`--trust-all-tools` 对照写入成功。以受限 agent 续接该会话后不再能写入。本机缺失的 ID 在 `--workspace-trust=untrusted` 下以 `runError` 拒绝；去掉该参数会转向云端查找。首次运行把 agent 改写为 V3 格式并加入 `fs_read ./**` 规则，产品应按只读档声明并预先写入升级后的定义。未使用 `--sandbox`，`sandboxStatus` 为 disabled。
  - **Antigravity**。凭据随 HOME 存放，隔离 HOME 会触发网页登录并在 60 秒后失败，故保留真实 HOME。stdin 的 stream-json 三轮 `--conversation` 续聊保留全部标记，错误 UUID 返回 `conversation not found`。受限 agent 无法写文件、执行命令或读取样本，但始终保留 `call_mcp_tool`、`list_resources`、`read_resource`、`manage_task`，并实际调用用户全局 `exa` MCP 完成搜索。`inheritCustomizations: false` 无效。会话级 `--settings` 的 deny `mcp(*)` 拦截工具调用，资源列表和读取仍请求远端服务。`--settings` 不接受 `disabledTools`、`mcpServers` 等键，`--agent` 只接受已发现的名称，定义须写入项目 `.agents/agents/` 或全局 `~/.gemini/config/agents/`。`--no-server` 下 `manage_task` 看不到另一进程会话的后台命令，受限 agent 也无法创建任务。用户全局 `trustedWorkspaces` 覆盖主目录时，工作区 MCP 同样会加载。在找到关闭全局 MCP 的会话级办法前，不开放受限 CLI 通道。
- **Qoder 1.1.92**。独立 `--config-dir`、固定 `--cwd`、空工具及严格空 MCP 配置下，首问、NDJSON、指定 ID 和恢复均在登录检查停止。可核实参数互斥和 UUID 格式，无法据此确认成功终态。后续需在授权的测试账号中验证 `--resume <UUID>`、`--resume <UUID> --fork-session`、工具清单和错误 ID 处理。[参数](https://docs.qoder.com/cli/cli-reference) · [会话](https://docs.qoder.com/cli/sessions) · [模型](https://docs.qoder.com/cli/custom-models)

### Codex CLI 含工具调用的历史分支

Codex App Server v2 的 `thread/fork` 按 `lastTurnId` 截断到完整回合。[历史校验](../packages/opencode/src/agent-backend/cli-history.ts)要求工具调用 ID 在线程内唯一，分叉后读回分支，逐项比较保留的调用、状态与结果，再复读源线程确认历史未变。请求使用只读沙箱和 `never` 审批策略。分支从受限模式开始，磁盘文件仍保持当前工作区的状态。

- `commandExecution` 支持 `agent`（含协议缺省值）和 `unifiedExecStartup`，要求终态和整数退出码。用户 Shell、交互式进程输入和未知来源会阻止分叉。
- `fileChange` 要求终态和非空修改列表。`mcpToolCall` 要求成功结果或失败错误与状态一致。执行中、拒绝、动态工具、子智能体、附件和压缩等记录仍会阻止分叉。

2026-12-16 使用独立配置目录、真实 Codex CLI、工作树 sidecar 和本地模拟模型验证了 `exec_command`。源会话第一轮写入项目成功，第二轮写入同级目录被拒。在第一轮回复后分叉，工具 ID 和结果通过读回校验，分支仅保留第一轮并能独立续聊，分支内写入项目被拒。

另一个样本在同一轮通过 `exec_command` 调用 `apply_patch` 新建文件，再调用本地 stdio MCP 的 `ping`。Codex 0.174.0 原生线程读回 `fileChange` 和 `mcpToolCall`。第一轮后分叉，分支恢复时模型收到补丁和 MCP 返回值，第二轮标记已排除。直接发送 `custom_tool_call` 的测试配置未提供该工具。

### 其他独立 CLI 的工具历史与权限

所有验证均使用真实客户端、隔离目录和回环模型。只在完整回答后记录切点。[工具调用校验](../packages/opencode/src/agent-backend/history-tools.ts)按 ID 配对，拒绝重复调用、缺失结果和跨轮错配。

- Claude 使用 Agent SDK 的 `forkSession`，按最后一条回答的 UUID 截断。原生 `tool_use`、`tool_result` 与回答一起读回比较。实测 `Write` 写入项目、同级目录拒绝、分支中 `Write` 禁用。子智能体和非文本结果仍受限制。
- Pi 沿活动父链保留 `toolCall` 和 `toolResult`，核对名称和 ID。DSH v4 逐步校验模型调用、工具执行和结果，仅重建可验证的消息和步骤，排除作业登记、运行环境和审批。两家都验证了执行命令、重启、按首答分叉、分支带工具结果续聊。
- 新建会话与参考分支按同一配置筛选可用通道。CLI 分支使用受限模式。ACP 按客户端协商切换模式，接受后才持久化。Codex、Claude 和 Pi 的 ACP 本地切点还需要通过运行时验证。其余 ACP 适配器只提供待协商的远端末尾入口。三家 ACP 实测覆盖文本分支、嵌套、删除本地祖先和重启恢复。

### Grok 和 Droid 的指定消息分支

用户消息之前保留上一轮完整回答，助手回答之后包含该回答。首条用户消息前创建空分支。非空前缀在点击时直接建立独立 UUID，用户发送首问前即可恢复。两家公开 CLI 的末尾分叉参数都缺少按回合截断的能力，本功能使用[本地历史比对](../packages/opencode/src/session/fork-prefix.ts)和经过实测的 [Grok 1.0.112](../packages/opencode/src/agent-backend/grok-prefix.ts)、[Droid 1.29.0](../packages/opencode/src/agent-backend/droid-prefix.ts) 文件格式。厂商升级后需重新验证兼容性。

先检查本机绑定、原生记录摘要、完整回合顺序与每条问答正文，再将所选问答写入全新记录并读回比对。Grok 使用固定的最小系统头，Droid 重建消息 ID 和父链。保留问答和配对的工具调用与文本结果，排除历史系统提示、隐藏提醒、摘要、审批及后续消息。附件、压缩、合成输入、未知格式或本机映射缺失会阻止分叉。外部记录写入与本地数据库分属两个存储，写入成功后若进程退出可能留下未绑定记录。

最终隔离 sidecar 实测两家均可从第二问前和首答后建立不同身份，重复同一请求返回同一分支，创建期间零模型请求。重启后分支请求仅含所选历史和分支输入，源会话续聊排除分支输入。从分支再次分叉后删除两层本地祖先并重启，仍可按独立身份续聊。

### Grok 和 Droid 的原生末尾分支

从会话图末尾点击 Fork 后，OpenCode 立即复制本地消息并打开分支，提示首次发送时才派生原生会话。创建时不发出模型请求。两家客户端都需要同时提交新问题，Grok 使用 `--resume=<id> --fork-session`，Droid 使用 `--fork <id>`。

[末尾校验](../packages/opencode/src/agent-backend/cli-tail.ts)检查同一原生身份、存储根、目录和完整文本历史。[首次派生](../packages/opencode/src/agent-backend/cli-deferred.ts)在发送前持有源与目标的本机锁，核对回合完成时的历史摘要和分支本地消息。原生历史改变或缺失时应从当前末尾重新建立分支。厂商程序成功退出并返回新身份后，校验源摘要与分支记录并绑定新身份。后续续聊使用分支自己的 ID。原生请求结果不明时阻止重发，厂商存储中可能遗留未绑定的分支。本机锁只协调 OpenCode 实例，独立厂商进程仍可能在校验和读取之间修改记录。

CLI 与 ACP 间切换还需要协调原生身份的唯一写入者、工具权限和回放一致性。现阶段保留已有 ACP 和外部咨询入口。

回归覆盖真实 CLI、回环模型与隔离 HOME。Grok 和 Droid 的第二次模型请求含首轮历史。末尾分支在重启后首次发送获得新身份，模型收到两轮历史和新问题。源续聊不含分支问题。源变更、首次请求失败后重启重发、移走 Droid 记录均被阻止。浏览器创建测试使用真实会话记录，拦截模型发送。测试结果仅适用于记录的本机版本和环境。

## 第三阶段会话管理

同一项目位置内的 CLI 和 ACP 共用[回合队列与进程额度](../packages/opencode/src/agent-backend/channel-lifecycle.ts)。CLI 对同一会话的重复并发请求返回忙，ACP 按顺序执行。会话取消覆盖正在执行和已排队的输入。排队请求在轮到执行时检查取消状态，健康的 ACP 客户端可供后续新回合复用。最后一个回合完成历史记录后才发布空闲状态。

[通道服务](../packages/opencode/src/agent-backend/channel.ts)负责位置租约、历史锁、绑定复核、用户消息和资源回收。[协议执行](../packages/opencode/src/agent-backend/channel-execution.ts)负责发送、流式更新、参考上下文投递及历史切点记录。CLI 沿用本机文件锁与身份核验，ACP 继续管理长连接、权限及附件。参考上下文在真正尝试发送时登记，取消或投递结果不明时保留保护。

`max_processes` 在单个位置实例中同时计算 CLI 和 ACP 的启动及运行占用。容量已满时优先回收最久未用的空闲 ACP，活跃或已有排队输入的会话受到保护。该上限只涵盖通道会话，历史检查辅助进程、独立咨询和其他后端实例另行管理。

验证见[混合进程集成测试](../packages/opencode/test/agent-backend/channel-lifecycle.test.ts)和[队列时序测试](../packages/opencode/test/agent-backend/channel-queue.test.ts)。此次 macOS 测试使用本地程序和隔离模型，混合进程测试中的 CLI 脚本依赖 POSIX。

## 第二阶段实施与验证

从用户提问之前、助手回答之后或会话图节点末尾选择分叉。默认沿用原渠道、智能体与模型。提问前保留上一轮回答，原提问进入草稿，首条提问前创建空分支。高级选项可更改目标。无法核实切点时可明确选择参考上下文，预览并确认省略。创建结果未知时禁止自动换策略或再次创建。

| 渠道 | 分叉方式 | 实测范围 |
| --- | --- | --- |
| Codex CLI、Claude CLI | [App Server 与 Agent SDK](../packages/opencode/src/agent-backend/cli-history.ts) | 真实 CLI 与隔离回环模型，指定回答后分叉，源和分支独立续聊，删除本地源后续聊 |
| Pi CLI、DSH CLI | [Pi 活动父链与 DSH v4 事件重建](../packages/opencode/src/agent-backend/entry-history.ts) | 同上。DSH 仅接受已验证的单步文本日志，保留受保护的首条系统消息结构 |
| Codex ACP 2.2.2、Claude ACP 0.94.0 | [按握手名称及版本启用历史扩展](../packages/opencode/src/agent-backend/acp-client.ts) | 提问前、回答后、末尾嵌套、删除本地两层祖先后重启续聊 |
| Pi ACP 0.0.34 | 读取同目录 Pi 记录，独立分叉后用 ACP 恢复 | 同上 |

[本机映射](../packages/opencode/src/agent-backend/native-cuts.ts)绑定项目、目录、渠道、原生身份和本地消息对。CLI 在写入前核对历史，分支读取自己的原生切点。ACP 按回放轮数和返回的消息 ID 重建映射。共享磁盘文件仍然可变。旧会话缺映射、失败回合、无法验证的工具、附件或压缩历史可能需要参考模式。OpenCode 原生复制的工具和附件、压缩引用重映射另有[回归测试](../packages/opencode/test/session/fork.test.ts)。CLI 的文本限制沿用第一阶段。跨目录、其他 ACP 版本和 Antigravity 历史扩展待验证。已生成但校验失败的厂商分支可能留在厂商存储中。实测检查主回答模型输入，辅助请求可能有独立历史。

## 第一阶段记录

新建会话时点击 **CLI**，可选择 Codex、Claude Code、Pi 或 DSH。已创建的会话继续使用原有协议。四个客户端均由后端机器启动，使用该机器的安装及登录配置。当前支持纯文本，Codex 和 DSH 使用只读模式，Claude 和 Pi 禁用工具。DSH 使用 headless 配置中的模型。CLI 缺失、登录失败或身份不一致时向用户报告失败。其他七个客户端继续使用既有 ACP 或咨询路径。

| 职责 | 实现 |
| --- | --- |
| 统一分派、目录租约、状态、取消和消息投影 | [SessionChannel](../packages/opencode/src/agent-backend/channel.ts) |
| 原生身份、工作目录、配置根、本机绑定校验 | [CLI 身份](../packages/opencode/src/agent-backend/cli-identity.ts) 和 [数据库写入检查](../packages/opencode/src/session/projectors.ts) |
| 命令参数、权限选项、输出解析和终态 | [协议适配器](../packages/opencode/src/agent-backend/cli-protocol.ts) |
| 进程启动、标准输入、超时、回收 | [执行器](../packages/opencode/src/agent-backend/cli-runner.ts) |
| 会话图和参考历史交接 | [Fork](../packages/opencode/src/session/fork.ts) 和 [投递状态](../packages/opencode/src/session/lineage.ts) |

分支支持将已确认的参考文本交给新 CLI 会话，第一条新消息提交时才创建厂商会话。绑定 ID 只证明身份，成功终态才确认投递。首问结果不明时禁止自动重发。下文的厂商原生历史切点及跨项目转移仍属研究功能。账号在相同配置根内切换、厂商版本变化、工具审批转发和跨机器恢复需要额外验证。

在隔离 HOME、临时项目和回环模拟模型下，用重建的 macOS sidecar 调用四种本机 CLI，分别验证首轮、重启后的原 ID 和第二轮实际送入模型的历史。测试覆盖 67 项后端用例、53 项前端用例。浏览器创建和刷新用例使用真实会话记录并拦截模型请求，开发 Electron 通过 CDP 核对入口。测试不覆盖真实付费账号或 Windows 进程回收。

## 结论

**历史复制与后续对话可以使用不同的接口。** Codex、Claude Code、Pi 能用原生接口在指定位置生成独立会话，创建时无需向模型发新问题。新 ID 可交给新启动的 ACP 进程继续。用户可以保留现有 ACP 体验，也可以单独选择原生会话后端。DSH 的本机 headless 可独立续聊，历史分叉仅在隔离的 v4 存储样本上验证。

**首选路径有更新。** 对已有 Codex、Claude ACP 会话，可直接通过已验证的 ACP 扩展按消息分叉。独立 CLI 和原生 RPC 同样值得支持，尤其适用于仅实现基础协议或需要原生能力的客户端。分叉操作优先沿用原会话执行后端和账号。将可核实的历史锚点、独立身份和重启续聊作为启用条件。

## ACP 的按消息分叉扩展

标准请求没有通用历史截止字段。适配器可以协商或自行实现扩展。对本机 `codex-acp` 2.2.2 和 `claude-agent-acp` 0.94.0 直接发送 `session/fork`，在 `params` 中附加以下字段，其他字段保留 `sessionId`、`cwd`、`mcpServers`。

```json
{
  "_meta": {
    "jetbrains": {
      "air": {
        "fork": { "version": 1, "messageId": "<第一轮助手消息的 ACP messageId>" }
      }
    }
  }
}
```

两者对 `invalid-cut` 都返回 `-32602`。给定第一轮回答的有效 ID 后，均产生新身份。关闭进程并分别重新加载，分支只见第一轮和分支新问题，源仍见前两轮和源的新问题。无需直接读写厂商数据库。Claude 的[适配器实现](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.94.0/src/fork-session.ts)会从 ACP ID 解析记录 UUID。已安装的 `agy changelog` 在 1.5.28 记录相同扩展，按消息所属回合之后分叉，未知或格式错误的 ID 返回 `-32602`。Antigravity 仅核对发布说明，尚待登录实测。

产品接入时应保留原始消息 ID，限定已验证的版本和适配器。普通 `sessionCapabilities.fork` 只证明支持分叉，不能保证 `_meta` 生效。未知实现可能忽略扩展并复制所有历史，不能在用户的实际会话上通过创建错误分支来试探。应在隔离会话做正反例并校验回放。旧版本的 OpenCode [请求构造](../packages/opencode/src/agent-backend/acp-client.ts#L468)仅发送基础字段。对“用户提问之前”可选前一轮的最终助手回答，第一条用户消息之前应走显式的新会话语义。回复中的工具步骤与中间进度还需独立验收。

## 实验方法和原始判据

测试使用本机程序、独立 HOME、XDG、临时项目、空 MCP 配置和只返回固定文本的回环 HTTP 模型。程序真实执行了会话读写、协议解析、进程重启和历史组装。模型请求体由测试服务在本地核对，未对真实账号的私人对话发言或修改其记录。既有存储只检查目录、文件类型、SQLite 表和列。以下版本为本机版本，托管版本和远程主机应单独核验。

1. 在 ACP 中输入 `OAK71` 和 `PINE82` 两个问题，模拟模型分别回复带 `ACK_` 前缀的对应标记。等每轮结束后关闭创建进程。
2. 以该 ACP 返回的原生身份派生到第一轮末尾，确认新 ID 与源 ID 不同。关闭派生进程，期间不向模型发送额外用户问题。
3. 重新启动 ACP，加载分支，发送 `CEDAR15`。主回答请求中的用户标记应为 `OAK71, CEDAR15`，此前的回答只有 `ACK_OAK71`。
4. 再启动一个进程，加载源会话，发送 `MAPLE04`。主回答请求中的用户标记应为 `OAK71, PINE82, MAPLE04`，此前的回答有 `ACK_OAK71, ACK_PINE82`，没有分支发言。
5. 另一次实验先由原生 CLI 在分支发送 `BIRCH93`，退出后回到 ACP。验证分支收到 `OAK71, BIRCH93, CEDAR15`，源仍为 `OAK71, PINE82, MAPLE04`。单独在 CLI 下跨进程续聊也通过。Claude 可能另发辅助请求，其中观察到旧历史；本实验只证明实际回答输入的隔离，不能据此承诺所有辅助请求都只传递前缀。

| 程序 | 跨进程 CLI 多轮 | 原生切点和新身份 | 新分支未发首问即交回 ACP | 无效切点 |
| --- | --- | --- | --- | --- |
| Codex 0.174.0，codex-acp 2.2.2 | 通过 | `thread/fork`，两种 turn ID 边界都通过 | `session/load` 通过 | -32600，turn not found |
| Claude Code 2.1.339，claude-agent-acp 0.94.0，Agent SDK 0.3.303 | 通过 | SDK `forkSession`，CLI 也能带首问分叉 | `session/load` 通过 | SDK 拒绝缺失 UUID |
| Pi 1.5.2，pi-acp 0.0.34 | 通过 | RPC `fork` 返回被排除的用户提问，新 ID 可恢复 | `session/load` 通过 | Invalid entry ID for forking |
| DSH 0.2.2-rc.1，ACP 报告 0.0.1 | 通过 | 临时日志前缀实验通过，缺少公开历史复制契约 | `session/resume` 通过 | 单个压缩帧封装整份日志被拒绝 |
| Cline 3.0.76 | 首轮通过，续接失败 | 未通过 | 未验证 | `--id` 加 JSON 输入被拒绝 |

**适用范围**：以上是同目录、同一安装和配置根、串行释放写入者后的纯文本完整轮次。尚待验证跨项目迁移、并发写、切点恰在压缩前后、多工具与附件、空前缀、运行中止、账户切换、远端托管。未测试商业模型本身的回答质量和费用。对另六个客户端仅在无真实凭据的禁网沙盒启动，Grok、Droid、Qoder、Kiro、Devin 报登录或鉴权错误，Antigravity 等待登录后由测试超时终止。

## 逐个原生接口与存储

以下路径是相对于对应程序用户目录的默认布局。项目内已有的命令解析器均可通过表内链接查看。目录和扩展名只支持格式判断，不能保证手工复制后有效。

### 已验证的原生历史分叉

**[Codex](../packages/opencode/src/tool/codex_consult.ts#L163)**

- 本机有 `.codex/sessions/YYYY/MM/DD/` 下的 JSONL、会话索引和 `state_5.sqlite`。`threads` 包含 `id`、`rollout_path`、`cwd`、`history_mode`、`attached_thread_parent_id` 等。合成样本可见 `event_msg`、`response_item`、`turn_context`。直接复制一个 rollout 不能保证索引和分页历史一致。
- 本机 `codex app-server generate-json-schema --experimental` 的 `v2/ThreadForkParams.json` 声明 `beforeTurnId` 排除当前轮，`lastTurnId` 包含已完成轮，两者互斥。实测 `app-server --stdio` 无需打开 experimentalApi 即可用 `lastTurnId`。`thread/read` 传 `includeTurns: true`，以唯一命中的 `items[].id` 查所属 `turn.id`。样本 ACP 助手 `messageId` 等于 agentMessage 的 item ID，直接拿它充当 turn ID 会错。
- `thread/fork` 带源 `threadId`、所选轮次和目标 cwd，返回新 `thread.id`。本机用 `codex exec --json` 的 `thread.started.thread_id` 建立身份，`exec resume` 续聊，`exec fork` 验证了末尾复制。独立会话优先考虑 app-server 的双向请求和审批能力。参考 [Codex App Server](https://developers.openai.com/codex/app-server/)。

**[Claude Code](../packages/opencode/src/tool/claude_consult.ts#L152)**

- `.claude/projects/<编码目录>/<会话 UUID>.jsonl`。样本包含 `uuid`、`parentUuid`、`sessionId`、`message`、附件及请求元数据。原生 SDK 的 `getSessionMessages` 可按目录取可见消息。
- 取第一轮已完成的最后一条助手消息的记录 UUID，调用 `forkSession(sourceID, { dir, upToMessageId: uuid })`。SDK 返回新 `sessionId`，实测四条消息保留两条，两条记录 UUID 都重建。SDK 类型说明排除文件撤销快照。`dir` 是查找来源的目录，不据此假定支持改写项目归属。
- `claude -p --verbose --output-format stream-json --resume <源> --fork-session --session-id <新> --resume-session-at <记录 UUID>` 在本机带首问同样有效。仅创建分支时优先 SDK。本机 SDK 类型声明见 `sdk.d.ts` 第 839–876 行。参考 [Claude Agent SDK TypeScript](https://platform.claude.com/docs/en/agent-sdk/typescript)。
- 样本 ACP `messageId` 对应模型响应 `message.id`，与历史记录的 `uuid` 不同。一个响应可能对应多个块，应用端需在原生记录中确认完整回答边界。新的分支需要重新取得 UUID 映射。

**[Pi](../packages/opencode/src/tool/pi_consult.ts#L35)**

- `.pi/agent/sessions/<编码目录>/*.jsonl`，样本为 v3，头含 `id/cwd/parentSession`，每条记录以 `id/parentId` 表达树。模型切换和思考级别也是记录。CLI 可指定 `--session-dir`，`--session` 打开已有会话，`--fork` 可派生当前分支末尾。
- 通过 `pi --mode rpc --session <源>` 调 `get_fork_messages`，再对第二轮用户 `entryId` 调 `fork`，得到被排除的问题文本，可填回草稿。用 `get_state.sessionId` 读新身份。第一轮回答之后可映射为下一用户消息之前。实际 ACP 文本块未携带 entry ID，旧历史需回读原生树验证路径。
- 当前咨询传入 `--no-session`。独立会话应开启持久化并使用独立状态目录。按 `--session-id` 指定不存在的 ID 可能创建新会话，恢复时必须检查已存在的源和返回身份。参考 [Pi RPC 协议](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/rpc.md)。

### 仅实验或受限的路径

**[DeepSeek Harness](../packages/opencode/src/tool/dsh_consult.ts#L118)**

- `.dsh/sessions/<编码目录>/<session-id>/` 有 `session.lock`、`session.v4.jsonl.zstd`，另观察到旧版 `session.jsonl.zstd`。默认插件包含 JSONL 持久化、SQLite 查询和独立附件存储。v4 首帧单独保存会话头，其后记录 `seq/time/type/data`。样本包括收件队列、权限、沙箱、模型请求、`turn/start`、`assistant/message`、`turn/end` 等事件。
- `dsh --profile headless --json` 返回 `session.sessionId` 与 `final.sessionId`，`--session-id` 可跨进程恢复。原生 ACP 的 `resume` 可用，当前 OpenCode 的严格 `loadSession` 要求会阻止直接使用这一恢复方式。
- 仅在临时样本中按首个 `turn/end` 保留连续事件、新建身份并按独立压缩帧重建，成功完成上面的双向测试。单帧封装全部内容会被读取器拒绝。私有日志包括环境、权限、任务和投递信息，不能直接用于生产复制。尤其要避免继承旧审批、重放队列、复制私有凭据。优先实现 headless 独立通道，历史分叉等待正式接口或版本化导入验证。

**[Cline](../packages/opencode/src/tool/cline_consult.ts#L109)**

- `.cline/data/sessions/<目录分组>/` 中的 `<id>.json` 是清单，含 `session_id/cwd/messages_path`，`<id>.messages.json` 含 `sessionId/origin/messages`。本机 `@cline/core` 的 `session/session-versioning-service.d.ts` 和 `session/fork-metadata.d.ts` 有检查点、`beforeRunCount` 及来源记录。恢复接口涉及工作区恢复，须单独验证只恢复消息的模式。
- 实测本地兼容模型下 `--json --auto-approve false` 首轮返回 `run_result`。`hook_event.taskId` 与持久化 `session_id` 不同，输出里没有找到持久 ID。`--id` 加位置参数、`--` 分隔和 stdin 均未成功发出第二轮。本机 [解析器](../packages/opencode/src/tool/cline_consult.ts#L171) 接受 taskId 作为候选，会话级绑定应拒绝这种未经验证的替代。先核查 Core 的稳定 API，再考虑 CLI 独立续接。

### 尚待登录验证的六个客户端

补充的公开资料与本机安装包线索如下。交互命令、内部字段及无人值守接口的稳定性分别评估。

- [Grok 会话文档](https://docs.grok.com/build/features/sessions.md)给出交互式 `/fork` 和 `/rewind`。安装包区分 `updates.jsonl`、`chat_history.jsonl` 与 `rewind_points.jsonl`。回退会裁剪当前对话，不能对用户源会话直接执行。
- [Droid 协议](https://docs.factory.ai/docs/droid-exec/stream-jsonrpc-reference)与安装包中有 `droid.get_rewind_info`、`droid.execute_rewind` 线索。后者同时涉及工作区文件操作，必须先证实能只派生会话、保留源及磁盘，再启用。
- [Qoder 存储说明](https://docs.qoder.com/cli/sessions.md)确认 JSONL 和会话目录内的 `state.json`。本机包中有 `--resume-session-at` 和 `--resume-drops-turn` 线索，普通帮助未列出。仅应在隔离样本验证边界后采用。[脚本模式](https://docs.qoder.com/cli/run-in-scripts.md)可进一步测试双向事件。
- [Kiro 会话管理](https://kiro.dev/docs/cli/chat/session-management/)说明 V3 `/chat save` 导出 ZIP，`/chat load` 可形成独立副本。[交互回退](https://kiro.dev/docs/checkpoints/)和 headless 按锚点分叉需分别验证。
- [Devin 命令说明](https://docs.devin.ai/cli/reference/commands)明确 `/fork [step]` 可按步骤派生。未确认 `-p` 能执行同样操作。安装包还有实验性的 files 存储，不能假定每个版本都使用 SQLite。
- [Codex 源码](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L565)和[附件说明](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/README.md#thread-attachments)还指出，历史前缀与线程当前附件关联的范围可以不同，涉及附件时要独立核验。

| 程序 | 存储结构与本机命令证据 | 接入判断 |
| --- | --- | --- |
| [Grok 1.0.106](../packages/opencode/src/tool/grok_consult.ts#L101) | `.grok/sessions/` 有 JSONL、事件和汇总文件、锁、`session_search.sqlite`。`session_docs` 包含 cwd 和已索引偏移。`--single --output-format streaming-json`，`--resume` 与 `--fork-session`，`--session-id` 指新会话 | 可先测 CLI 末尾复制。源 ID 可按标题解析，需核验返回的 UUID。搜索库是索引，不能充当会话快照 |
| [Droid 1.29.0](../packages/opencode/src/tool/droid_consult.ts#L102) | `.factory/sessions/` 有 JSONL 和 `.settings.json`。`droid exec` 支持 `stream-json`、双向 `stream-jsonrpc`、`--session-id` 和 `--fork` | `exec --fork` 要带问题，宜在首问时明确执行。JSON-RPC 的会话设置由请求传入，不能照搬单次 CLI 参数。未找到按历史消息切分的公开参数 |
| [Qoder 1.1.92](../packages/opencode/src/tool/qoder_consult.ts#L53) | `.qoder/projects/<目录分组>/` 下有 JSONL；可设 `--config-dir`、`--cwd`，提供 `--list-sessions`、`--resume`、`--fork-session` 和流式输出 | 项目续接使用 `--session-id`，帮助将 `--resume` 定义为恢复，二者必须对照实测。`rollback` 退回软件版本，与会话切点无关 |
| [Antigravity 1.5.31](../packages/opencode/src/tool/antigravity_consult.ts#L52) | `.gemini/antigravity-cli/conversations/` 有独立数据库和 WAL/SHM，另有 `conversation_summaries.db`。`--input-format stream-json` 可多轮，`--conversation` 恢复，输出可读 `conversation_id` | [跨存储区链接](../packages/opencode/src/agent-backend/antigravity-stores.ts#L28) 保留原身份。摘要索引含父会话字段，但没有证据证明编辑摘要能产生独立会话。优先原生 ACP 末尾分叉 |
| [Devin 3000.17.16](../packages/opencode/src/tool/devin_consult.ts#L99) | `.local/share/devin/cli/sessions.db` 含 `sessions.main_chain_id`、`message_nodes(session_id,node_id,parent_node_id,chat_message)`、`tool_call_state`、`subagent_heads` 及索引。`-p`、`-r <id>`、`list --format json` | 已有树结构。项目按最新时间选 ID，在并发时可能续错。须建立确定性新 ID 回执。直接改主链或复制部分表都有风险 |
| [Kiro 3.10.3](../packages/opencode/src/tool/kiro_consult.ts#L35) | 本机同时存在 `.kiro/sessions/` 的分层 JSONL、JSON、`session-index`、`session-leases`、`session-relationships`，以及 macOS 应用数据中的 `data.sqlite3`，内含 `conversations` 和 `conversations_v2`。`chat --v3 --no-interactive --output-format stream-json --resume-id` | 先按引擎和目录验证真实写入位置。不能从旧表推定 V3 的权威存储。CLI 有明确的恢复参数，云端和本地需分开绑定 |

## 从咨询工具升级为独立会话

现有 [AgentBackend](../packages/opencode/src/agent-backend/backend.ts#L13) 已区分 `cli-json`、`native-rpc`、`acp`，但调用仍依赖 `Tool.Context`。 [外部咨询](../packages/opencode/src/session/external.ts#L67) 通过父会话、消息、工具部件生成子会话。 [SessionChannel](../packages/opencode/src/session/channel-schema.ts#L8) 只持久化 ACP，且 [通道启动](../packages/opencode/src/agent-backend/channel.ts#L222) 只接受 ACP 后端。直接切换设置不能创建独立 CLI 会话。

1. **先分离身份和传输。** 在顶层会话上保存 advisor、后端类型、原生 ID、工作目录、账号或配置根的非敏感标识、版本和能力。保留旧 ACP 数据兼容。独立 CLI 会话具有自己的 OpenCode ID，生命周期独立于发起工具。禁止只用标题、目录最近记录或进程 PID 推导归属。
2. **复用解析器，重做执行上下文。** 将现有 CLI 参数、事件解析、取消、结束判定从咨询工具抽出，供咨询与顶层会话共用。持久会话不复用咨询专用提示词、临时会话参数和自动批准。优先双向 RPC；单轮 JSON 每次显式恢复。未经证实能阻止未授权工具执行的适配器只能受限启用。记录错误与中止，避免在投递结果未知时自动重发。
3. **补足锚点映射。** [当前 ACP 投影](../packages/opencode/src/agent-backend/acp-transcript.ts#L73) 用本地序号构造文本块标识。保留原始事件 ID，按会话保存 OpenCode 用户轮次和原生 `turnId`、记录 UUID 或 `entryId` 的关系。对合并后的助手气泡取已完成轮次的最终边界。旧会话只有在能唯一验证前缀和父链时才启用历史分叉。相同文本、同时间戳或可见气泡序号都不足以单独定位。
4. **沿用已有 Fork 生命周期。** 扩展 [分叉请求](../packages/opencode/src/session/fork-schema.ts#L12) 和 [远端准备/激活](../packages/opencode/src/session/fork-remote.ts#L93)，区分原生历史操作、ACP 末尾操作与显式参考上下文。锁定源写入者，校验版本、账号、目录及快照，派生后先持久化独立 ID，再由实际通道恢复并核对历史，最后发布 ready。保留重试及结果未知状态。进程间切换要释放原写入者。
5. **分期上线。** 第一批 Codex、Claude 优先走已验证的按消息 ACP 扩展，另保留原生接口路径，Pi 待补齐 `entryId` 映射。并行推进 DSH headless 和 Pi RPC 独立会话。下一批验证 Droid、Grok、Qoder 的 ID 与末尾分叉、Kiro 和 Antigravity 的多轮恢复。Cline 与 Devin 先解决身份归属再开放。只有用户明确确认时才使用带参考文本的新会话。

### 回归门槛

对每个版本复测重复提问、连续工具调用、长上下文压缩、图片和文件、两次嵌套分叉、重启、取消、断连、并发写入、删除原会话、错误目录及权限拒绝。记录原生 ID、父子边界和终态的脱敏摘要，检查源与分支实际请求中的标记集合。需要跨项目 Copy 时，另验新 cwd、目录策略和上下文中绝对路径的处理。
