# 统一会话 Fork 有向图：落地规格

状态：提交用户确认，尚未实施功能。日期：2026-12-08。

基于[已批准实施计划](kettu://artifact/art_01M99VY8271YRAKRB8H6483XA6)，本规格收敛实现契约，不重新讨论范围。代码基线 `37112a9934`，工作分支 `kettu/userslelouchappsopencodeopencode-acp-cha`。本文中的接口、表和测试新增项均为待实现，不代表现有能力。

## 1. 本次核对与需确认差异

| 新发现的实质边界 | 首版落地决策 |
| --- | --- |
| 锁定 `@agentclientprotocol/sdk@0.21.0` 已有 `unstable_forkSession`，能力是 `agentCapabilities.sessionCapabilities.fork` 非空对象；请求没有 message/cursor/锚点字段 | `acp-native` 只提供智能体实际末尾分叉，不接受历史 before/after。历史点只能显式选择 `context-seed`；不升级 SDK、不猜测 `_meta` 扩展。末尾若不能核实一致性，标明远端末尾而非伪造本地消息截止点 |
| ACP new/fork 请求没有协议级幂等键，响应丢失无法证明远端是否已创建 | 本地请求与目标唯一；远端结果未知时 `failed + REMOTE_OUTCOME_UNKNOWN`，禁止自动重发。用户可明确另开新请求，并被告知远端可能有孤立会话。不承诺协议无法提供的端到端 exactly-once |
| v2 `create` 尚为占位，`prompt/compact/wait` 返回不可用；`session_message` 与 legacy 消息 ID 并不天然对应 | 不另造可聊天的 v2 fork API。legacy 权威历史用 `native-copy`；v2-only 或无法证明边界映射一致的来源，显式 `context-seed` 到现有可执行的原生/ACP 后端。所有来源仍可入图 |
| `SyncEvent` 默认模式只执行 projector；事件日志由 `experimentalWorkspaces` 开关控制，删除还会清除 session aggregate | fork 采用独立 `forkID` aggregate，fork 事件的持久性不依赖实验开关。同步端增加 fork aggregate 的范围校验和分组传输，不能只新增一张表就宣称支持重放 |

确认本文即确认以上保守行为；其他条款是已批准计划的工程细化。真实适配器是否原生支持 fork、能否重启恢复，仍须第五步实测，不能仅根据 advisor 名称预设支持。

## 2. 不变量与图的语义

- 所有本地已知 `session` 均可作为节点：原生、ACP channel、已导入 ACP、普通子智能体、外部咨询投影；未导入远端会话先发现/导入，不凭空生成本地节点或旧谱系。
- 新 fork 总是新 `sessionID`，且不设源会话为 `parentID`。目标至多一个 fork 来源，来源与锚点创建后不可修改。只允许指向新建目标，不提供任意连线，拒绝自环与回环。
- fork 边方向为 source -> target，实线；既有 `parentID` 聚合为 subagent/consultation 虚线，只展示其真实语义。旧 `(fork #N)` 标题不参与迁移推断。纯 fork 图为有向森林，叠加关系后为带类型的有向图。
- 外部咨询源维持原有投影及控制机制；fork 流程对它只读，目标不持有 `external`、原 `callID`、ownerPID 或咨询控制句柄，不给源投影新增独立聊天入口。
- fork 隔离会话上下文，不隔离文件系统；不创建 Git 分支/worktree，不复制后台工作。历史 patch/snapshot 只作记录，不成为目标可执行的回滚动作。
- 首版不合并、不融合多来源、不重连、不以普通复制记录伪装 ACP 内部状态克隆；任何策略变化都需要新请求与明确确认。

## 3. 请求与锚点契约

统一服务建议置于 `src/session/fork.ts`，谱系服务置于 `src/session/lineage.ts`，按仓库 Effect Service/flat export 规范实现。HTTP、CLI、工具及旧 `Session.fork` 均委托统一服务，不能各自复制。核对到的具体入口包含 `cli/cmd/run.ts` 的 fork、`acp/agent.ts` 对外提供的 `unstable_forkSession`、`pages/session.tsx` 消息操作及 `dialog-fork.tsx`。对外 ACP 服务端 fork 也必须写谱系，但其底层 OpenCode 复制应标 native-copy，不能与 OpenCode 作为客户端调用外部 ACP fork 混淆。

```ts
type ForkRequest = {
  requestID: string
  sourceSessionID: string
  anchor:
    | { kind: "message"; store: "legacy" | "v2"; messageID: string; side: "before" | "after" }
    | { kind: "end"; basis: "local-snapshot" | "agent-tail" }
  strategy: "native-copy" | "acp-native" | "context-seed"
  target: { backend: "native" | "acp"; advisor?: string; model?: string; mode?: string }
  expectedSnapshot?: string
  seedConsent?: { previewHash: string; acceptOmissions: boolean }
}
```

所有 ID 在实际代码中使用 branded schema。服务端决定实际目录/项目/权限，不能信任客户端提供的任意执行路径；首版 fork 默认留在源所在 location/workspace，跨项目仍走 transfer。目标配置须通过能力与权限校验。

| 选择 | 精确含义 |
| --- | --- |
| `before(M)` | 复制源中 M 之前的完整前缀，不含 M。兼容原有用户消息选择器，将 M 的输入和附件恢复到目标编辑器，但不自动发送 |
| `after(M)` | 包含 M 的完整前缀；首版仅对已结束、工具调用闭合的回复开放；不截断 message 的 part，不取后续回合内容 |
| `end/local-snapshot` | 请求准备时冻结的最后完整已提交回合，空会话允许空前缀；保存解析出的截止点，而不是会随时间移动的“末尾” |
| `end/agent-tail` | ACP 智能体执行 fork 时的实际远端末尾。保存源 ACP ID、适配器版本、调用区间和已知本地水位；协议未提供历史位置时 `precision=agent-tail`，不得声称对应某条本地消息 |

本地锚点必须属于源、存在于指定 store，按真实消息顺序解析，不能把 legacy ID 与 v2 event ID 比大小或按时间猜映射。保存 `requestedAnchor` 与 `resolvedAnchor`：store、截止 ID/序号、包含与否、快照 digest、解析时间及精度；空前缀截止点为 null。digest 只用于一致性校验，不作为可公开搜索内容。

先校验再创建。忙碌、compaction、revert、正在执行工具或不完整回合返回 `SOURCE_BUSY/UNSAFE_ANCHOR`，不悄悄改成更早截止点。稳定历史读取与删除、归档、revert、transfer、输入 admission 共用锁/水位校验；不能只锁 fork 自己。外部智能体跨进程变更无法由本地锁阻止，`agent-tail` 必须在 UI 明示；若用户要求精确本地截止点，则拒绝原生策略并提供 seed 选项。

带 revert 的源只采用当前有效上下文前缀；锚点在隐藏后缀中明确拒绝。压缩摘要、指令快照只能来自截止点以内；已被裁剪且无法还原的历史不可伪装完整复制，返回损失预览供显式 seed 确认。

## 4. 持久化契约

新增 `SessionForkTable` / SQLite `session_fork`，字段采用 snake_case，线上的 DTO 使用 camelCase。

| 字段组 | 必要内容 |
| --- | --- |
| 身份与幂等 | `id` 为 forkID 主键；`source_session_id`、`target_session_id`；`request_id`、`request_scope`、规范化 `request_hash`；目标和 scope/request 均唯一 |
| 来源与位置 | source/target project、location、workspace、目录的定位快照；server 命名空间由连接层提供，不能跨服务端碰撞；`source_kind`、`target_backend`、advisor |
| 锚点 | requested/resolved anchor JSON，source store 水位/摘要 digest；`precision=exact-local\|agent-tail`，远端 ID 不混入本地 messageID |
| 策略与执行 | strategy、`status=preparing\|ready\|failed`、phase、attempt、单调 revision、创建/更新时间；源/目标删除时间 |
| 远端与 seed | adapter/SDK/协商能力快照，新远端 ID（拿到后立即持久化）；remoteOutcome；seed 规范化版本、hash、遗漏清单、确认摘要与投递状态，不在关系表保存整份聊天 |
| 错误与展示 | 结构化 code、脱敏 message、retryable；活源短标题最多 120 字、锚点摘要最多 160 字，按现有可见权限返回 |

索引至少包括唯一 `target_session_id`、唯一 `(request_scope, request_id)`、`(source_session_id, time_created, id)`、source/target location 与状态。端点 ID 不设级联 FK；消息锚点不设 FK。新请求必须验证活端点，重放允许尚未到达的节点为占位，不能把缺失误标成已删除。

`request_scope` 绑定当前服务数据域及调用权限，不用会变化的目录字符串；同 key 不同 hash 返回 `IDEMPOTENCY_CONFLICT`。digest/hash 不包含明文密钥。权限检查先于返回幂等结果，避免借 requestID 读取别人的目标。

### 同步与 projector

版本化事件建议为 `session.fork.prepared/ready/failed/retried/endpoints.updated`，均以 forkID 为独立 aggregate，由 `SyncEvent` + projector 写关系；新增事件需有明确持久保留策略，即实验开关关闭仍持久化 fork 事件及序号。不能改成仅 `Bus.publish` 或只在 fork 函数内直写关系。

- Prepared projector 原子保留目标 ID、插入 preparing 会话与关系；ready 只在目标历史/配置/必要远端恢复句柄已持久化后提交。可分批落历史，但任何入口都不得将半成品当成可聊天的 ready 会话。
- 同 aggregate 顺序由 SyncEvent seq 保证；重复事件无副作用；跨 aggregate 乱序先保留引用占位，不错误删边或自动创建聊天。ready/failed 使用 attempt/revision，拒绝迟到回调覆盖更新状态。
- 同步传输显式包含授权范围内 fork aggregates：扩展 workspace 的 session-only aggregate 枚举、history 排除水位及 replay 分组；不把 forkID 传给 `Session.get`。单组仍保持现有 `replayAll` 单 aggregate 规则，不混排不同 seq。
- 源/目标删除、迁移或清理 session event 时不删除 fork aggregate。删除 projector 在同一数据库事务内将相关关系端点标为 tombstone，并清除该端点标题/摘要等内容；持久 fork 事件不记录源聊天或标题摘要，展示优先 join 活会话或使用可清理缓存，防止重放恢复被删除内容。真实删除及端点变更还需可靠写入独立 fork aggregate（同事务 outbox 后可靠投递或等价机制），不能只修改投影；否则从独立事件重放会丢 tombstone。范围无权访问与真实删除使用不同占位状态。
- 常规 session 改名、状态、归档事件用于图缓存更新；图有独立版本与对账查询。transfer 的伪 Deleted/Created bus 通知不视为真实删除，先查询后端图状态再处理。

### 迁移

用 `bun run db generate --name session_fork` 生成 `migration/<timestamp>_session_fork/{migration.sql,snapshot.json}`，不得手造旧 `_journal.json`。空库/旧库只加表与索引，不扫描标题回填关系；现有 `parentID/external/channel` 保持不变。历史 ACP 导入仅建立真实节点，首次新 fork 才写 fork 边。旧 CLI/分享导入没有可信来源则保持未知；不能把任意上传 JSON 声称为已验证本地谱系，谱系导出导入不作为首版新增产品能力。

## 5. 创建、失败与恢复

1. 能力查询/seed 预览无副作用，不创建会话、不自动发送消息。创建请求先校验 scope、锚点、权限、策略和配置；客户端预览过期则返回 `SNAPSHOT_CHANGED`，重新确认。
2. 查幂等记录，原子分配一次目标与关系，写 preparing。ready 重试直接返回同目标，preparing 返回同操作，failed 返回已存错误；不默认再次执行。
3. 执行复制或远端创建，记录 phase/attempt；每个阶段使用可核对的持久进度。停止或崩溃不会产生另一个目标，也不能把局部消息暴露成成功。
4. 完成后校验历史前缀、配置和独立性，再写 ready。所有 prompt/shell/command/排队输入入口检查目标 fork gate；preparing/failed 只允许查看状态、取消/删除及安全重试。
5. 明确失败写 failed。进程重启扫描未完成记录：本地可核对步骤可恢复；否则标记 `INTERRUPTED`，保留同目标。重试需要显式动作、同一策略/快照、attempt+1；有源时核对 digest 再重建残留前缀，无源或不一致则拒绝，不偷偷改锚点。

远端创建前持久化 `phase=remote-requested`；响应后立即保存新 ID，再做模型/模式、load/激活等操作。若已有可信新 ID，恢复只能接回该 ID；重启 load 不支持/失败时报错，不调用 new。若远端已受理但响应未知，failed 标 `REMOTE_OUTCOME_UNKNOWN`、retryable=false，不盲目重发 new/fork，不按相似标题认领远端会话。首版不保证回收不可枚举的远端孤儿，也不自动删除远端内容。

明确的“改用 seed”是新 requestID、新目标，保留旧失败记录。取消 preparing 必须让迟到回调无法激活目标；删除失败目标不释放幂等键，同 key 返回已删除结果，不复活会话。

## 6. 执行策略与能力矩阵

| 来源 / 能力 | 可用策略 | 必须保证 |
| --- | --- | --- |
| 原生 legacy 权威历史，含普通子智能体 | native-copy；用户主动选择时可 seed | 新 message/part ID；assistant parent、compaction tail、指令/CodeMode 快照引用正确重映射；不继承 session.parentID |
| legacy + v2 镜像 | native-copy | legacy 是现有执行器的权威前缀；v2 只作为镜像，不重复注入。重建对应前缀的 v2 投影或经可验证映射复制，保留顺序与语义；无法证明边界时禁止 native-copy，显式提供 seed，不按时间/文本猜配对 |
| v2-only 或无法无损映射 | context-seed 到可执行 backend | 明示不是 v2 内部状态克隆；目标可通过现有原生/ACP prompt 继续；不返回空 v2 session 当作成功 |
| ACP，fork 能力缺失/null | context-seed | 先取得确认，调用 newSession，新远端 ID，不复用源 ID |
| ACP，fork={}，请求 agent-tail | acp-native，另可主动 seed | 调 `unstable_forkSession({sessionId,cwd,mcpServers})`；返回非空新 ID，且不同于源及同 adapter 数据域其他本地独立会话的 ID。返回原 ID直接协议错误 |
| ACP，fork={}，请求历史 before/after/local 精确末尾 | context-seed | SDK 无锚点字段，不把本地裁剪记录说成远端原生历史 fork；无另经验证的协议能力时禁用 acp-native |
| ACP，fork 支持但 load/resume 不可用 | 原生策略暂不可用；seed 可预览 | 首版 ready 必须有经验证的重启恢复路径；不把一次性进程内 fork 宣称持久可继续。seed 到同样不可恢复 ACP 时也须禁用，允许选可恢复目标/原生后端 |
| fork 声明存在但方法不存在、认证/忙碌/断连 | failed 或创建前错误 | 返回真实错误，不静默 seed、不修改源、不停止安装版应用 |
| 外部咨询投影，运行中/历史记录 | context-seed | 只读已提交完整快照，忙碌不安全则等待/拒绝；目标不沿用控制关系，不把用户的新问题送回原工具调用 |

ACP model/mode 先使用响应 `configOptions` 分类，必要时核对 models/modes 后调用当前 SDK 方法；请求值不支持则明确失败或要求用户重新选择，不默默用默认值。每次连接重新 initialize 协商，持久 capability 只是诊断快照。原生 fork 返回 ID 不等于可 prompt：适配器若需要 load/激活，必须使用已验证路径并保留同一个新 ID；能力/配置查询不得用测试 prompt 造成额外对话。

重启沿用新 ID 时必须使用严格 resume/load，修正现有 `acp-client.ts` 在 resume 不支持时新建的宽松行为，至少 fork 产生的会话绝不走该静默路径。list/load 能导入不等于支持 fork；本地导入历史也不证明能恢复所有外部内部状态。[ACP 会话加载协议](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v1/session-setup.mdx)仅作协议背景，实施以锁定包的类型与实测适配器为准，不套用新版 draft 的 cursor 字段。

### context-seed 的精确定义

目标是新的原生/ACP 会话，seed 是有来源标记的参考历史，不是假扮原角色或重放工具调用。准备期保存规范化 seed、hash、格式版本及确认清单；在用户首次主动发送时，将 seed 与第一条新问题组合为一次输入。ready 表示可继续且 seed 已持久化，不表示智能体已消费。分支详情分别显示未发送/已发送/投递结果未知。

只包含用户/助手可见内容及明确选用的历史工具结果，不复制隐式系统权限、私有凭证、历史工具控制句柄或自动执行命令。附件按目标能力打包；缺失、格式不支持、超限及截断必须预览列出并确认，不能静默省略。不无上限读取源文件，不按文件路径给分支新增权限。

原生 seed 与首问持久 admission 去重；ACP 首问响应不确定时记录投递未知并阻止自动补发，不声称已恰好发送一次。再次 fork 时识别 seed 标记并以目标已消费上下文构造一次规范化前缀；未消费 seed 则作为参考上下文处理，不层层重复包裹。

### 配置继承白名单

继承可用 agent/model（含 variant）及 ACP advisor/model/mode 偏好；实际权限取目标当前策略与源允许范围的收敛结果，不复制历史批准。保持真实目录和 workspace 定位，源归档不导致新目标归档。目标不继承 share URL、favorite、挂载任务/注入账本、定时任务、IM 订阅、pending 输入、运行状态、后台进程、待答权限、咨询句柄、可执行 revert/patch。历史计费可展示但不能重复记为新消耗。

## 7. 删除、归档、Transfer

| 操作 | 谱系与目标行为 |
| --- | --- |
| 删除源/子智能体父会话 | 既有 parentID 递归删除政策不变；fork 目标无 parentID，不沿 fork 边删除。保留被删端点 ID、类型、创建/删除时间与边，清掉该端点内容摘要；后代正常打开/聊天 |
| 删除 fork 目标 | 保留被后代引用的 tombstone；不删它的 fork 后代、不复活它；原请求 key 仍占用。事件重放不因端点不存在失败 |
| 源归档/取消归档 | 只更新源状态，边不变；可从已归档稳定历史 fork 为未归档独立目标，不自动取消源归档 |
| preparing 时删源/transfer | 与准备快照协调：未冻结则拒绝/失败，已冻结并具备完整数据方可完成；不得从变化中的源混拼。preparing 目标禁止 transfer |
| transfer move | 保留同 sessionID 与全部 fork 关系，仅更新真实 location/目录；不沿边搬走其他节点；原生历史 patch 继续按现有 transfer 置历史，不因 bus Deleted 通知丢边 |
| transfer copy | 新 sessionID，是真实独立历史复制，必须登记源 -> 新目标 `native-copy` fork，`origin=transfer-copy`；复用统一复制/谱系基础设施并原子 ready，不直接拷贝旧关系的 target ID，不搬动原后代 |

保持现有 transfer 限制：workspace、channel/external、带 parent/child、任务/订阅/排队输入等不因图功能自动放开。fork 边自身不是 parent/child，不应误触原限制。move 后跨项目边用源 ID 查活节点位置，不靠过期目录快照打开；权限不足只返回受限占位，不泄漏源标题、摘要或路径。跨服务端自动 transfer/谱系融合不在首版。

## 8. API、SDK 与 SolidJS 交接契约

保留 `POST /session/:sessionID/fork` 及旧响应 `Session.Info`。旧 `{messageID}` 映射 legacy/before，空 body 映射本地末尾；只为原生权威历史自动选择 native-copy。旧 ACP/external 请求若未明确策略，返回 `STRATEGY_REQUIRED`，不能沿用当前复制后掉 channel 的行为。旧调用可不带 requestID，此时服务端生成且不承诺跨未知网络重试幂等；新 UI 必须提供稳定 requestID。同一端点仅在 ready 返回普通成功，未完成返回可轮询的结构化错误/操作句柄，不把 preparing 包成 ready 的 Session.Info。

建议新增 `GET /session/:id/fork-capabilities`、`GET /session/fork/:forkID`、显式安全 retry 及 seed preview 接口；成功 Session.Info 增加可选轻量 fork 摘要。能力返回每种 strategy 的可用锚点、禁用原因、重启能力和警告，创建时再校验，不能只靠前端禁用。

图查询独立于侧栏分页，建议 `GET /session/graph`：支持 focus、authorized scope、direction、relationTypes、depth、limit、cursor。默认 depth=2/limit=100，硬上限 depth=32/limit=1000，先返回祖先路径/邻接计数，深链分段续传；游标绑定查询条件和图 revision，过期重新对账。返回轻量 nodes/edges、truncated、nextCursor、各节点未展开计数及 snapshotVersion，不取聊天正文。100/500/1000 节点验证基线后再收紧性能门槛，不编造已达标数字。

节点含 session identity、kind、真实 location、archive/runtime/fork 状态、可打开性；边含独立 ID、type、strategy、anchor 精度与状态。未知/受限/被删节点分别表示，标题不参与 identity。graph cache 按 server/scope/filters 隔离；事件乱序、SSE 重连或 revision 缺口触发局部或全量对账，不复用流式 token 更新做全图布局。

会话头部和管理入口接同一图模型/布局层；fork 对话框、消息菜单与节点菜单复用能力与创建流程。节点点击按真实 server/location/directory 打开既有标签，锚点按 store 跳转；消失时显示原因而非猜测相邻消息。支持键盘、图例、文本状态、折叠/搜索/视口保留，窄屏图与详情切换。前端生成 SDK/OpenAPI 与所有新增结构化错误同步更新，`children` 文案纠正为子会话而非 fork 后代，不改变其行为。

## 9. 验收矩阵与后续命令

| 验收组 | 必须断言 |
| --- | --- |
| 迁移/同步 | 空库、旧库；两个实验开关 on/off；独立 aggregate 持久化、逐组重放、重复/乱序、缺失源；无标题回填；范围权限隔离 |
| 锚点 | before 首条为空、before 用户输入恢复但未发；after 完整回复；末尾/空会话；非法/异 store/已删/处理中/revert 隐藏点拒绝；compaction 不能泄露未来摘要 |
| 原生/双存储 | A->B->C 和宽分支独立；消息/part/引用/指令状态映射；legacy/v2 视图一致且不会重复消费；v2-only 显式 seed；无源执行句柄和副作用绑定 |
| 幂等/恢复 | 并发同 key 一个目标；不同 payload 冲突；每阶段注入崩溃；重启中间态；权限先验；删除后 key 不复活；迟到回调不覆盖状态 |
| ACP fixtures | fork 缺失/null/{}；无历史锚点；返回相同 ID；返回新 ID 但未激活；load/resume 不支持；认证/模型/模式失败；创建前/中/响应后断连；未知结果不得自动重发或降级 |
| seed/咨询 | live 与历史投影；源调用及父记录不被 fork 修改；目标独立继续；超限/缺附件须确认；首问不自动执行；发送/重启/再 fork 无重复 seed；未知投递不补发 |
| 生命周期/transfer | 源删除、归档、子智能体递归删除、目标删除、项目端点消失；move 保持关系并正确导航，copy 新关系；失败不影响其他分支 |
| 图/API | 所有五类来源入图，旧未知独立节点；不用正文和侧栏缓存；跨 scope 越权拒绝；深链/宽扇出分页；SSE 重连对账；键盘/窄屏/颜色无关状态 |
| 所有创建入口 | HTTP 旧/新 payload、CLI run fork、对外 ACP fork、旧对话框、消息菜单、图节点、transfer copy 均写同一可信契约，错误路径不漏 gate |
| 真实继续对话 | 在隔离数据中给源独有信息，fork 后分别给 A/B/C 新标记并追问，验证既继承正确前缀又不串线；重启后重复；读取自身后端日志，对应新 ACP ID；外部应用并发变更明确 agent-tail 语义 |

实现阶段新增独立的 lineage/fork/graph fixture 测试文件；每次交接列实际存在的文件、完整命令、退出码及未解决风险，不能把“拟新增”写成已测。现有回归从包目录执行：

```sh
# cwd: packages/opencode
bun test test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts
bun test test/server/httpapi-session.test.ts test/server/external-session.test.ts
bun test test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts
bun run typecheck

# cwd: packages/app
bun run test:unit
bun run typecheck

# cwd: packages/sdk/js
bun run script/build.ts
```

第五步执行真实 ACP 和开发桌面验证：先检查开发 Electron/CDP 9222 是否运行；后端变更先在 `packages/opencode` 执行 `bun run script/build.ts` 重建 sidecar，再启动/重启开发 Electron（不退出安装版 OpenCode），从仓库根运行 `bun packages/desktop/scripts/cdp.ts targets` 等验证。UI 改动还必须在 Kettu 浏览器 `browser_navigate` 打开本地前端（独立 backend 4096、app 4444）检查。真实测试发送与接收由实施者执行，并交截图/脱敏日志，不交给用户代测。第六步独立审查迁移、删除、能力、幂等与访问范围；未解决缺陷不得宣称完成。

## 10. 本步证据与交接

已读适用 `AGENTS.md`：工作树根、`packages/opencode`、`packages/app`、`packages/desktop`、后端 test/server、HTTP API 目录。初始工作树 clean。未修改生产代码、数据库或安装版应用；只新增本文，并按本工作流末尾明确要求提交本规格文件，不推送、不发布、不切分支。功能实施须等用户确认。

| 核对点 | 当前代码证据 |
| --- | --- |
| 原生复制、无谱系和 channel 继承 | `packages/opencode/src/session/session.ts:983` |
| 子会话递归删除及清除 session aggregate | `packages/opencode/src/session/session.ts:807` |
| 两种消息存储 | `packages/opencode/src/session/session.sql.ts` 的 MessageTable/SessionMessageTable；`prompt.ts:1832` 的临时双写 |
| v2 不可执行 | `packages/opencode/src/v2/session.ts` 的 create/prompt/compact/wait |
| transfer 直写与伪删除通知 | `packages/opencode/src/session/transfer.ts:201`，copyHistory 和 move 分支 |
| projector 与日志开关 | `packages/opencode/src/session/projectors.ts`、`projectors-next.ts`；`src/sync/index.ts:400` |
| session-only 同步枚举 | `packages/opencode/src/control-plane/workspace.ts`，EventSequenceTable 的 sessionIDs/ids 查询及 replay |
| ACP 当前启动与宽松恢复 | `packages/opencode/src/agent-backend/acp-client.ts:278`；`channel.ts:350` |
| 投影不可直接 fork 的旧 guard | `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts:1137`；`packages/app/src/components/dialog-fork.tsx:58` |
| 对外 ACP 与其他 fork 入口 | `packages/opencode/src/acp/agent.ts:676`、`src/cli/cmd/run.ts`、`packages/app/src/pages/session.tsx:3533` |

本步实际检查：

- `bun --version`：1.3.9。
- 对主项目已安装 SDK 只读检查（该工作树尚无 node_modules）：确认 package 版本 0.21.0；读取 Zod schema 与 ClientSideConnection prototype，断言 fork 能力空对象有效、方法存在、请求没有 message/cursor/anchor/idempotency 字段。退出码 0；实际字段为 `_meta, additionalDirectories, cwd, mcpServers, sessionId`。这不是对任何真实 advisor 的 fork 测试。
- 工作树 `packages/opencode` 执行 `bun test test/session/code-mode-state.test.ts test/session/instruction-state.test.ts`：退出码 1，0 pass / 2 fail / 2 errors，加载期缺 `@opencode-ai/core/util/log` 与 `effect`，测试体未执行。不是已证明的业务回归；后续先在该工作树按锁文件安装依赖再重跑。本步为文档核对，不借用主项目依赖改变源码，也不启动应用。
- 文档结构/关键条款静态检查、`git diff --check` 与规格提交结果由本步报告附上；没有功能测试或性能达标结论。

可复现 SDK 检查（仅本机已安装目录）：

```sh
bun -e 'import { strict as assert } from "node:assert"; const root="/Users/lelouch/apps/opencode/packages/opencode/node_modules/@agentclientprotocol/sdk"; const p=await Bun.file(root+"/package.json").json(); assert.equal(p.version,"0.21.0"); const z=await import(root+"/dist/schema/zod.gen.js"); const a=await import(root+"/dist/acp.js"); const keys=Object.keys(z.zForkSessionRequest.shape).sort(); assert(keys.includes("sessionId") && keys.includes("cwd")); assert(!keys.some(k=>/cursor|message|anchor|idempotency/i.test(k))); assert.equal(typeof a.ClientSideConnection.prototype.unstable_forkSession,"function"); assert(z.zSessionCapabilities.parse({fork:{}}).fork); console.log(JSON.stringify({version:p.version,requestKeys:keys,checks:"passed"}))'
```

交接实际文件：`specs/session-fork-graph.md`，同时提交本步新建 document artifact 供审批。未解决风险：真实适配器 fork/激活/恢复差异、远端创建与首问的结果未知、v2-only seed 的有损预览、独立 fork aggregate 的同步兼容与删除内容清理、双消息镜像映射及性能基线，均须按上述矩阵实施并举证。本步不自行开始下一工作流阶段。
