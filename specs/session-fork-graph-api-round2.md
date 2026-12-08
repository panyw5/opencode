# 图查询与同步：第二轮交接

2026-12-08，工作流第 3 步 round 2。起点 `53fab8fcb9`，初始工作树干净。
保留上一轮 UI、验证与引擎修复，不切分支、不推送、不发布、不退出安装版 OpenCode。
本轮没有开始后续 UI 工作或独立审查。

## 本轮修复

1. **断线删源不再留下副本可读内容。**
   权威端删除 session 后会清除该 session aggregate，断线副本拿不到短暂的
   `session.deleted`，只能补拉独立 fork tombstone。此前 projector 只清理 target，
   source 的旧 Session/消息/事件仍在，图甚至显示 live。
   `src/session/lineage-projectors.ts` 现在对任一被删端点清理会话投影、搜索索引、
   transient streaming text、消息级联和旧 session 日志/水位，但不删除 fork 关系或独立后代。
   原始失败记录 `/tmp/opencode-graph-api-r2-before.log`：get(source) 错误地 Success。

2. **事务内谱系事件实时中继。**
   `src/session/lineage.ts` 的 `append` 统一包装同步事务 outbox；位置、seed admission、
   transfer copy、retry 和删除入口已接入。事件在 COMMIT 后发往 GlobalBus/SSE，
   使用持久日志的同一 ID/seq 和端点所属 project/workspace，不生成新关联或新远端 ID。
   原来只落库、不发实时事件，在线副本必须等下一次序号缺口/断线才能知道删除；
   实际双进程的 `connected-source-tombstone` 先超时，证据
   `/tmp/opencode-graph-api-r2-outbox-before.log`。
   `src/storage/db.ts` 同时使失败 savepoint 丢弃其待发通知，外层 rollback 也不发送。
   `src/sync/index.ts` 保证持久 delta 先于触发重新读取的 metadata 通知，避免副本 UI 抢读旧投影。

3. **中继的范围校验覆盖 metadata，不只覆盖 SQL replay。**
   `src/sync/scope.ts` 的 `allowsEvent` 在中继入口验证 project/workspace、可选目录、
   fork 双端点/位置；无范围证明的普通数据不向前端转发。连接心跳仍可工作。
   已持久 tombstone 的晚到 session/message 更新被丢弃；终态删除通知仍可清除客户端缓存。
   既有 owner/CAS 和 schema/aggregate 校验保留。
   之前真实两后端中 foreign project 的 session.created 虽被 replay 拒绝，仍被转发；
   `/tmp/opencode-graph-api-r2-pair-before.log` 的 relay assertion 先失败。
   现已从真正中继的 `/global/event` 验证 foreign ID 不出现，而后续本项目 marker 正常到达。

4. **会话身份不可被 sync patch 改写。**
   仅 `session.updated` 的 info.id 必须等于 aggregateID。消息自己的 message ID 不受此限制，
   正常消息/part 同步保持可用。新回归先复现了旧 authorizer 接受改写。

5. **V2 codec 与既有 SDK 契约一致。**
   真实 `noReply` 输入暴露 `session.next.*` 的 DateTime 被直接 JSON 成 ISO 字符串，
   但声明的编码是毫秒数；授权校验在 timestamp 卡住，后续 message seq 一直缺口。
   `src/sync/index.ts` 新增明确的 encode/decode 边界，持久日志和 sync SSE 用 codec 编码，
   projector 用解码后的 DateTime；对已存的 canonical ISO 顶层 timestamp 做精确兼容，
   不按模糊日期猜测，不改会话身份/历史关联，非法值仍拒绝且不推进水位。
   迁移桥的结构化 Prompt 会通过 codec 材料化 Schema.Class，不能把新校验变成 prompt 500。
   `src/bus/index.ts` 只为跨进程 V2 metadata 提供 encoded globalProperties；进程内 typed bus
   仍拿原始 typed data。普通 legacy 日志保留原表示，包括已有 fractional timestamp 兼容性。
   `SyncScope.history` 将旧 V2 记录正规化后发送，历史库无需破坏性重写。
   HTTP/SDK schema 本来就声明毫秒数；生成器重跑通过且无 SDK 差异。

## 实际文件

- 生产：`packages/opencode/src/{bus/index.ts,control-plane/workspace.ts,sync/index.ts,sync/scope.ts}`。
- 生产：`packages/opencode/src/session/{lineage.ts,lineage-projectors.ts,projectors.ts,fork.ts}`、`src/storage/db.ts`。
- 新测试：`packages/opencode/test/sync/lineage-reconciliation.test.ts`。
- 新验证工具：`packages/opencode/script/validate-fork-sync.ts`。
- 交接：本文及第一轮文档的指向更新。没有新 schema 表/迁移/依赖或 UI 生产改动。

## 验证命令与结果

cwd `packages/opencode`：

```sh
bun test --timeout 30000 test/session/graph.test.ts test/sync/lineage-reconciliation.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/storage/db-hardening.test.ts test/bus/bus-effect.test.ts
bun run typecheck
```

允许本机隔离监听后退出 0：**251 pass / 1 既有 skip / 0 fail / 1087 assertions**，42.19s。
`/tmp/opencode-graph-api-r2-backend-final.log`。后端 typecheck 退出 0。
新文件单跑为 6 pass / 40 assertions，涵盖删除内容、Codec/legacy ISO/结构化 Prompt、
事件顺序、回滚/savepoint、metadata/晚到帧范围和 ID 不变性。

cwd `packages/app`：

```sh
bun test --preload ./happydom.ts ./src/components/session-graph/model.test.ts ./src/context/session-graph-cache.test.ts ./src/i18n/parity.test.ts
bun run typecheck
```

退出 0：**25 pass / 1392 assertions**；`/tmp/opencode-graph-api-r2-app-final.log`。
前端 typecheck 退出 0。本轮未修改 UI 或重跑全量 app 单测；此前未修改的
slash-popover provider-chip 失败仍见上一步交接，未冒称整个仓库全绿。

cwd `packages/sdk/js`：`bun run script/build.ts` 退出 0，
`/tmp/opencode-graph-api-r2-sdk-final.log`；无生成差异。根目录 diff/check 通过。

中间失败保留：最初 source/ID 两项红例；foreign relay assertion；在线 tombstone 超时；
真实 V2 时间戳/Prompt 编码的失败日志及其各自临时根。中间全量还暴露了过宽 encoder
破坏 fractional legacy timestamp（已收窄并修复），以及一次 workspace not-actively-syncing
30s 超时。两文件隔离重跑 72 pass，最终上面完整矩阵也通过。
日志 `/tmp/opencode-graph-api-r2-backend-attempt.log`、`retry.log`（同前缀）。
没有改旧断言、跳过红例或放宽授权来获取通过。

## 真实双进程 HTTP/SSE

```sh
# cwd packages/opencode; creates its own private root and shuts down only its children
bun run --conditions=browser script/validate-fork-sync.ts
# Optional: keep the successful own backends for inspection; Ctrl+C cleans up
FORK_SYNC_KEEP=1 FORK_SYNC_AUTHORITY_PORT=52359 FORK_SYNC_REPLICA_PORT=52458 bun run --conditions=browser script/validate-fork-sync.ts
```

不是伪造 API response 或共享内存 DB。两个独立服务、独立 HOME/XDG/SQLite，注册测试
workspace adapter，真正走 `Workspace.syncWorkspaceLoop`、HTTP history 和全局 SSE。
环境为 allowlist，不继承模型密钥或用户 auth/config；server 模式也强制检查私有 HOME/XDG。
只关闭工具自己创建的 PID。使用 `noReply` 真实写入并同步用户输入，不调用 LLM/ACP，
**不把这解释成新的真实模型上下文继续对话验收**。

最终通过 `/tmp/opencode-graph-api-r2-pair-final.log`：

- 在线 A -> B -> C 与改名；B 的输入在副本读回，A/C 仍无消息。
- 副本停止期间删除 A、归档 C、新 fork D；重启副本后补齐为四节点/三边。
- 权威服务重启并续传新改名，水位追赶正常。
- foreign project metadata 不经此 workspace 中继泄漏；自身后续 marker 正常送达。
- 在线删除 C，其删除占位实时送达，独立 D 保持 live；重复删除/帧不会恢复旧内容。

最终私有根 `/private/tmp/opencode-fork-sync-sJ2XK7`：authority 52359、replica 52458。
`result.json` 只有测试身份/结果，无凭据。已亲自读取 `authority.log`、`replica.log`，
确认被拒绝的 foreign/晚到 sync 帧和实际 tombstone projector 行为。
测试源 `ses_ffe5daae6a066ffeElBhg6taNx`，分支 `ses_ffe5daae6a056ffehMsbyzDCE0`。

## 浏览器、CDP 与下一步

Kettu 前端 4459 连接隔离 authority52359；实际页面 HTTP200，读到用户输入 marker；
既有图 UI 打开后四节点/三边、两个无标题删除占位。浏览器直接读 replica52458 图接口
也是 200/4/3/2。开发 Electron CDP9222 首先识别为 5198 页面，只读 title 与隔离 replica
API，再次得到同结果；没有导航/关闭安装版应用、操作 display lease 或假设快捷键。
这是**源码后端在浏览器/开发 renderer 中的接口验证**；本轮没有重建/替换现有开发
Electron 的内嵌 sidecar，也不把旧 sidecar 说成已验证本轮代码。后续验证步需按约定重建。

接口接线约束：控制端查询 remote workspace 必须显式带 `workspace`。浏览器实测
不带 workspace=409、带正确 workspace=200；不允许后台按 focus 自动扩大 scope。
下一 UI 步应把当前会话的 workspace 透传到 graph watch/操作/锚点，并覆盖控制端远端
会话入口；当前 `components/session-graph/dialog.tsx` 的 watch 尚未提供这个字段。
直连 authority 的图可用不代表控制端该 UI 接线已经验收；本步不绕过这个差异。

余下边界：同一 workspace/项目的双进程短时重启路径已真实验证；跨主机长时网络故障、
多工作区迁移/撤权与部分授权边的完整 UI、所有真实 vendor/签名/多模态会话仍属后续
验收范围。跨服务端谱系融合/remote warp 的首版显式限制不变，不新增合并、任意重连、
标题关联或磁盘隔离。图 scoped fingerprint、限额与上一轮缓存进度修复未被回退。
独立代码审查仍由工作流第 6 步承担。
