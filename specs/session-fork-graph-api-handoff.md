# 统一 Fork 图：API、SDK 与同步交接

日期：2026-12-08。工作流第 3 步；只交接口、同步和独立缓存，不代表关系图 UI、真实 advisor 或开发 Electron 验收完成。

第二轮更新见 `specs/session-fork-graph-api-round2.md`。该文与上一步
`session-fork-repair-handoff.md` 优先于本文第一轮的运行状态、全库时钟和未验证清单；
当前图游标已由上一步改为 scoped fingerprint，本轮补齐实际双后端同步验证与修复。

第三轮最新接口交接为 `specs/session-fork-graph-api-round3.md`：保留 checkpoint v1，
补上并发拉取/撤权代次、防迟到恢复、拒绝响应头即时撤权与连接请求生命周期。

第四轮最新交接见 `specs/session-fork-graph-api-round4.md`：承接独立审查修复
`cfd577c8a8`，补迁回时的严格历史前缀验证、对端能力与范围确认、生成 SDK、
SSE 静默连接监测及实际双后端回归。以该文的最新结果和限制为准。

第五轮最新交接见 `specs/session-fork-graph-api-round5.md`：承接 ACP 激活修复
`8a1f977f8d`，补只读查询不会激活 writer 的 HTTP 断言，并修复无可导出 journal
的 checkpoint 将 undefined 编码成 null、导致迁回后持续对账失败的问题。
本轮实际命令、结果、失败证据和剩余风险以第五轮文档为准。

## 实际文件

- `packages/opencode/src/session/graph{,-schema,-scope,.sql}.ts`：轻量 DTO、授权范围、图遍历、祖先路径、签名游标、能力提示、图时钟 schema。
- `packages/opencode/migration/20261208053000_session_graph_clock/{migration.sql,snapshot.json}`：Drizzle 生成的表与 snapshot；SQL 补充同事务触发器。只在图元数据、fork、首末消息改变存储类型时推进时钟，不随 token/cost/time.updated 更新推进。`src/storage/db.ts` 在兼容修复重建 session_message 后恢复派生触发器。
- `packages/opencode/src/server/routes/instance/httpapi/groups/{session,sync}.ts`、`handlers/{session,sync}.ts`：HTTP 契约和边界错误映射。`middleware/instance-context.ts` 与 `server/shared/workspace-routing.ts`：图/能力/操作只读请求走轻量上下文；不把 graph/forkID 当 sessionID，也不从能力/预览的请求源 ID 自动扩大目录范围。
- `packages/opencode/src/sync/scope.ts`、`src/control-plane/workspace.ts`：授权 aggregate 枚举与水位、分组排序、重放校验、断线/序号缺口对账、显式 workspace 导入。
- `packages/opencode/src/session/{lineage,lineage-projectors,projectors,session}.ts`：位置/工作区更新同步端点；locationID 进入正式 Updated 契约，不再投影后另写；副本不为远端拥有的 fork aggregate 追加位置/删除事件。远端 locationID 保留在来源端点，不强行写入不存在的本地位置外键；双端已删除且仅剩 fork 日志时也能重放。原有 fork、parentID 和删除政策未合并。
- `packages/sdk/js/src/v2/gen/{sdk,types}.gen.ts`：运行生成器得到的 SDK，不是手改生成文件。
- `packages/app/src/context/session-graph{,-cache}.ts*`、`src/app.tsx`：独立图缓存及已挂载的 Solid Provider，不依赖侧栏分页或聊天缓存。本步没有关系图入口或画布。
- 测试：`test/session/graph.test.ts`、`test/sync/graph-scope.test.ts`、`test/server/httpapi-session-graph.test.ts`（后端），`src/context/session-graph-cache.test.ts`（前端）；扩展已有 `test/storage/session-fork-migration.test.ts`。

## HTTP 与下一步用法

所有接口沿用 Authorization、directory/workspace 路由上下文；服务端身份是所连接的后端，不接受客户端伪造 serverID 扩权。

| 方法与路径 | 契约 |
| --- | --- |
| `GET /session/graph` | `focus?`、`scope=directory\|location\|project`、`projectID?`、`locationID?`、`direction=ancestors\|descendants\|both`、逗号分隔 `relationTypes`、`depth`、`limit`、`cursor` |
| `GET /session/:sessionID/fork-capabilities` | 无历史正文、无适配器进程启动的保守能力提示 |
| `POST /session/:sessionID/fork-preview` | 新 Request 去掉 sourceSessionID；返回 snapshot、previewHash、omissions、显式参考上下文 text |
| `GET /session/fork/:forkID` | 当前范围内的操作状态；不把 preparing/failed 当普通成功会话 |
| `POST /session/fork/:forkID/retry` | 仅引擎证明可安全重试时执行，继续使用原目标 |
| `POST /session/fork/:forkID/cancel` | 显式取消 preparing/failed；ready 应走删除而非取消 |
| `POST /session/:sessionID/fork` | 上一步旧/新 payload 保持；本步生成 SDK 已包含策略、确认、请求键及结构化 409 |

`GET /session/:id` 可带轻量 `fork: {id,status,phase}`。完整私有冻结材料不进入图 DTO。

图默认 depth=2/limit=100，硬上限 depth=32/limit=1000。祖先路径优先且单独最多追溯 32 层，所以 depth=0 仍可返回祖先；深链到边界用未展开计数提示，再 refocus。祖先集合按页返回，合并 `ancestors/ancestorEdges` 得到路径，不构造指数数量的完整 path 数组。

节点包含 native/subagent/acp/consultation/v2、live/deleted/missing/restricted、可打开性、真实位置、归档、运行状态及 fork 状态。范围外端点只有 ID/受限状态，不返回标题、路径、锚点或继续穿透遍历；已经移动的活节点以实际行授权，不能用旧快照兜底。删除端点没有标题。项目范围内不在当前运行目录的状态用 unknown，不伪称 idle。

边区分 fork/subagent/consultation；fork 边有 strategy、requested anchor、resolvedAnchor（含 store/cutoffID/精度）、状态和 revision。没有标题推断的旧边。图读取仅选择会话元数据、端点和消息存在性，不解码/加载聊天正文，不调用 Session.messages。

`snapshotVersion` 为后端图时钟/运行状态的不可见版本摘要；游标 HMAC 绑定当前进程、完整查询和版本。改名、归档、删除、谱系或存储类型变化会拒绝旧快照；重启后旧游标也会显式失效。分页边在第二个端点交付时返回，可跨页合并；每个节点有相对已交付前缀的 incoming/outgoing 未展开数量。

能力里的 `check-required` **不是可用能力已协商**：native-copy 必须校验历史，ACP 必须重新 initialize 并核对 SDK 0.21.0 的 fork/load，context-seed 必须预览确认。未启动 advisor 的图查询不会凭旧 capability/config 标为 available。v2-only 禁用 native-copy；外部咨询仍不能直接继续原调用。ACP 原生策略只列 agent-tail，创建时仍执行上一步严格能力验证与独立 ID/恢复验证。

Solid 入口为 `useSessionGraph().watch(input)`，返回响应式 `state` 与 `refresh()/next()`；必须在受 Solid owner 管理的组件内调用。输入支持 getter 属性，目录/焦点/过滤器变化应走响应式 getter 或 keyed 重挂载，不要把首次参数缓存成不可变旧值。Graph Provider 已位于 GlobalSDK 下，不要再为 UI 创建侧栏派生图。

缓存 key 覆盖 server URL/runtime version、domain、project/location/directory/workspace、焦点与过滤器。空闲 LRU 最多 32 项；单查询预算 5000 节点，到限明确要求 refocus。合并边时修正此前节点的未展开计数。失效时立即清除旧 DTO，abort/generation 防止迟到请求覆盖新快照；过期游标只无游标重查一次，错误可见，不无限重试。创建/改名/归档/状态/删除/fork、v2 历史创建、SSE 重连和乱序缺口触发重查；token delta 与纯计费更新不反复刷新图。

## 同步边界

`/sync/history` 仅返回当前项目/工作区授权的 session 和 fork aggregates；客户端传入的其他水位键不能扩大枚举。fork 原始事件包含双端点，因此只有两端都授权（同时校验实际活节点）才传输；图查询另外提供受限边界占位，不能通过完整操作/历史事件绕过脱敏。

workspace 对账带独立 fork 水位，按 aggregate 分组、seq 排序重放，绝不把 forkID 送进 Session.get。保留缺源和 tombstone，重复事件忽略；有序号缺口时从 durable history 对账。收到的 schema、aggregate identity、project、workspace/端点范围均校验，保留同步 owner；远端 preparing 不由副本接管。位置更新/删除只由 aggregate 所有者产生，不因本地投影清理伪造远端删除。

保留普通会话的远端 warp：`workspaceImport=true` 显式允许导入本项目的新 session aggregate，接收方以目标 workspace 的 owner 水位限制后续分批和 steal；不能借此覆盖既有异范围 ID，也不能导入 fork aggregate。**跨服务端 fork 谱系迁移/融合不在首版**，有谱系的会话 remote warp 在取消输入/claim 之前显式 409，不能静默丢边；同服务器 SessionTransfer copy/move 和本地 workspace 位置变化仍支持。两个端点分属不同 scope 时不导出原始双端点 aggregate。

## 测试命令与结果

以下 cwd 为 `packages/opencode`，除非另注。锁文件未改。

```sh
bun test test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts
```

最终完整命令重跑退出 0，164 pass / 1 skip / 0 fail，621 assertions（已有 structured-validation 测试原本 skip）。日志 `/tmp/opencode-graph-final-backend.log`。另有后端图/API/sync 聚焦命令退出 0（13 pass / 107 assertions，`/tmp/opencode-graph-final-api.log`）。包含最终图 DTO 的 resolvedAnchor、范围校验和远端未知 location/tombstone 重放修复；重复元数据事件降噪由最终缓存单测覆盖。

覆盖空/旧库与兼容表重建、40 层深链/32 上限、1000 宽节点、分页边/祖先/计数、过期/伪造/异查询游标、全部来源类型、存储类型切换、源删除、改名归档、项目/目录别名/location/workspace 隔离、外部只读 seed preview、独立 aggregate 分组/重复/缺口重放、远端所有权与显式 import。

```sh
bun test test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts
bun run typecheck
# cwd packages/sdk/js
bun run script/build.ts
# cwd packages/app
bun test --preload ./happydom.ts ./src/context/session-graph-cache.test.ts
bun run typecheck
bun run test:unit
# cwd repository root
git diff --check
```

- workspace 两文件允许本地测试端口后退出 0，18 pass / 0 fail / 65 assertions；`/tmp/opencode-graph-workspace.log`。默认沙箱先出现 port 0/EADDRINUSE，并非略过后声称通过。
- 后端/前端 typecheck、SDK 生成构建、diff 检查退出 0；SDK 日志 `/tmp/opencode-graph-sdk.log`。
- 独立缓存最终退出 0，6 pass / 0 fail / 31 assertions。
- app 全量退出 1，2290 pass / 1 fail，10972 assertions；失败为未修改的 `components/prompt-input/slash-popover.test.ts:94`，provider chip 断言 expected openai / received chatgpt。单文件在本工作树也复现，`/tmp/opencode-graph-mention-isolated.log`。后续新增 1 个缓存测试已单测通过。未为此修改无关 UI。主项目 baseline 重跑在清理其 Vite cache 时被只读范围挡住（EFAULT），因此不声称已证明 baseline 全量同样失败。全量日志 `/tmp/opencode-graph-app-unit.log`。
- 三个既有 HTTP 文件的首次合跑退出 1（30 pass/13 fail）：11 项因测试端口受限，允许后上面的 workspace 18 项全过；其余为上一步已记录的 missing abort/revert boundary 两项断言。日志 `/tmp/opencode-graph-regression.log`。
- 旧 `test/control-plane/workspace-sync.test.ts` 无法加载已经不存在的 `src/control-plane/adaptors`，组合命令退出 1；未把此文件算作通过。新 `test/sync/graph-scope.test.ts` 覆盖本步实际实现的同步路径，但不是双真实后端长时压力测试。

100/500/1000 节点本机重复基线约 0.39–0.48 秒，完整日志有各轮具体数字；这是实测元数据基线，不承诺更大数据库或高频变动下的性能。查询 SQL 工作量仍随可达元数据增长，尚无 10k+ 或跨机器延迟基线。全库图时钟使无关范围变动也可能使游标过期，是安全但保守的首版取舍。

## 实际开发验证与剩余风险

本步独立 Kettu 终端后端 4198、前端 4448；HOME/XDG/SQLite 在 `/tmp/opencode-graph-smoke`，models 使用仓库 fixture，未发送真实模型消息。未关闭或修改安装版 OpenCode，未停止已有 4096/4444/4199/4449 服务。

- 实际 HTTP 创建 A -> B -> C；Kettu browser_navigate 打开 4448 返回 200，首页渲染可见，连接隔离 4198。
- 浏览器内实际导入生成 SDK 查询两页，得到节点 2+1、边 2 和三种能力策略；实际导入缓存模块合并得到 3 节点/2 边、stale=false。不是关系图 UI 验收。
- 仅重启本步 4198 后，使用 `/tmp` 目录别名仍读到 4 节点/2 边；删除 A 后图返回 A=deleted、B/C=live，两条边保留。再次重启后 Kettu 浏览器读取同结果，首页仍列 B/C。
- 隔离 ID：A=`ses_ffe5dabcf1c54ffe2OsyUDv6bq`、B=`ses_ffe5dabcf1c45ffeIXHmwcoCqH`、C=`ses_ffe5dabcf1c2dffeiQP4eNsKxa`。已亲自读取 `/tmp/opencode-graph-smoke/data/opencode/log/dev.log` 的 graph query 与生命周期记录。
- 浏览器初次冷加载出现 ERR_NETWORK_CHANGED，重新导航后首页和 API/SDK 检查成功；不把首次请求写成无错误。
- 根目录 `bun packages/desktop/scripts/cdp.ts targets` 普通/允许本机连接两次均退出 1，9222 不可连接。本步未启动开发 Electron、未构建 sidecar，未声称 CDP 验收通过。第 5 步须先重建 sidecar，再启动/验证开发 Electron，不能退出安装版应用。

后续第 4 步接图入口/画布/布局/折叠搜索/键盘窄屏/真实位置导航/锚点跳转与状态文案，复用此 Provider 和 fork API。第 5 步仍须真实 ACP/advisor 激活与重启继续对话、签名历史、seed 首问未知结果、开发 Electron/CDP 与真实 workspace 对账验证；本步只有 ACP fixture 回归。私有冻结 seed 材料没有被当作图或原始双端点跨 scope 数据随意传输；有损 seed 的执行/迁移限制仍遵守引擎 gate，不能把图节点可见当成远端可执行性已通过。

第 6 步保留独立审查，重点复核授权、aggregate owner、兼容迁移触发器、游标一致性、remote warp 的显式边界及大图查询成本。没有合并、多来源融合、任意重连、自动 worktree 或磁盘隔离。本步按工作流明确要求在当前分支提交，不切分支、不推送、不发布。
