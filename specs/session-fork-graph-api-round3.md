# 图查询与同步：第三轮交接

基线 `79e56ca6b9`，2026-12-08 至 12-09 工作流第 3 步 round 3。初始工作树干净。
已读适用 AGENTS、独立审查 `art_01M9AXW3G62QFRFAS62GG0TY56` v3 和
`session-fork-review-repair-handoff.md`。保留引擎修复 `2a4db59632`、格式提交及前序
checkpoint、边界占位、请求日志、草稿、缓存多页进度与 UI 修复，不重复归为本轮成果。
不切分支、不推送、不发布、不退出安装版 OpenCode；本步不启动后续步骤或独立审查。

## 本轮实际修复

只有两处生产/测试文件变化，另有交接文件：

- `packages/opencode/src/control-plane/workspace.ts`
- `packages/opencode/test/control-plane/workspace.test.ts`
- 本文与 `session-fork-graph-api-handoff.md` 的最新交接指向。

### 并发 checkpoint 不能复活已撤销授权

后台重连和 `sessionWarp` 的显式源同步都可调用 syncHistory。旧实现没有响应代次：
先挂起一个合法 200，再由较新的拉取收到 403 并清除投影，释放旧 200 后仍会 apply，
使已撤销会话和 manifest 再次出现。真实 Effect HTTP 时序复现记录：

```text
CHECKPOINT_RACE older_success_held
CHECKPOINT_RACE newer_denial_applied
CHECKPOINT_RACE older_success_released
CHECKPOINT_RACE final_source=Success contained=true
```

现有每工作区请求代次与连接生命周期身份。只应用仍属于当前注册项目、当前工作区
生命周期且未被较新拉取/拒绝取代的响应；旧结果明确丢弃并报告内部同步冲突，不改
权威历史，不推进旧结果的投影/水位。停止同步移除生命周期；旧生命周期的拒绝也
不能撤掉新生命周期的授权。401/403 会 fence 先前已开始的所有响应。
不同工作区状态独立，未使用全库图时钟或放宽 raw replay 来规避问题。

同一回归修复后捕获 `final_source=Failure contained=false`，独立本地会话仍存活。

### 看到 401/403 响应头即撤权

原代码先读取错误正文，再撤销授权。若响应头已经拒绝，但正文一直不结束或读取失败，
旧授权会至少保留到正文超时。现在先应用撤权并返回安全的授权错误，不等正文，也不
把任意授权错误正文写入日志。新增 401、403 两个刻意不结束正文的 HTTP 回归，
断言在三秒观察窗口内投影与 manifest 撤销、状态变 error，独立本地会话不受影响。

### 非法 peer 失败可见，最后有效离线投影不被误删

合法 JSON 但错误的 checkpoint version/scope/内容现在被转换成内部同步错误，
不再以未捕获 defect 卡在 connecting。保留最后有效投影，显示 error，不降级到
不安全的 raw history；peer 恢复合法协议后正常重连。

checkpoint 请求与每次 SSE 连接尝试使用 Effect `HttpClient.withScope`，退出/失败时
触发其 AbortSignal。测试直接观察到作用域请求 abort；没有把 Bun 的即时 TCP close
或 Web ReadableStream.cancel 回调时机当成已经证明的网络行为。
checkpoint v1、HTTP schema、owner/CAS、私有 seed 不迁移和 peer-upgrade 约束均不变。

## 命令和结果

cwd `packages/opencode`，允许本地隔离测试端口：

```sh
bun test --timeout 30000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts
bun run typecheck
```

最终完整矩阵退出 0：**279 pass / 1 既有 skip / 0 fail / 1339 assertions**，59.80s。
`/tmp/fork-api-r3-backend-final.log`。包含前序十二个独立 SQLite checkpoint 子阶段，
不是只运行本轮新例。新增四例及既有 reconnect-denial 聚焦命令：

```sh
bun test --timeout 15000 test/control-plane/workspace.test.ts -t 'headers revoke|invalid checkpoint peers|late authorized checkpoint|authenticated reconnect denial'
```

5 pass / 184 assertions，`/tmp/fork-api-r3-fences-final.log`。轮询断言数受调度影响，
不是固定性能门槛。后端 typecheck 退出 0。

cwd `packages/app`：

```sh
bun test src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/scope.test.ts src/components/session-graph/model.test.ts
bun run typecheck
```

43 pass / 425 assertions，`/tmp/fork-api-r3-app-focused.log`；类型检查退出 0。
本轮无 UI 生产修改，没有重新声称完整 UI/E2E 或全 app 单测通过；前序未修改的
slash-popover provider-chip 失败仍保留在上一步交接。

cwd `packages/sdk/js`：`bun run ./script/build.ts`、`bun run typecheck` 均退出 0，
生成记录 `/tmp/fork-api-r3-sdk-generate.log`，无生成差异。没有新表、迁移、依赖或
HTTP payload/error schema；新增 409/502 是内部 peer 拉取错误状态，不冒充新的 REST 契约。
Prettier 和 git diff/check 通过。

## 实际双后端、浏览器与日志

复用本步同一终端执行：

```sh
# packages/opencode; default command cleans up only its own processes
bun run --conditions=browser script/validate-fork-sync.ts
# This run kept its own pair temporarily for read-only browser inspection
FORK_SYNC_KEEP=1 FORK_SYNC_AUTHORITY_PORT=52459 FORK_SYNC_REPLICA_PORT=52460 bun run --conditions=browser script/validate-fork-sync.ts
```

`/tmp/fork-api-r3-sync.log` 为 **SYNC_PASS**，根
`/private/tmp/opencode-fork-sync-pu0wy7`。独立 authority/replica HTTP/SSE 和 SQLite，
不是共享内存 mock：在线创建/改名/输入同步、离线删源/归档/新增、双方重启、后续增量、
foreign relay 排除、在线来源 tombstone 和独立后代均通过，最终 4 节点 / 3 边。
使用真实 HTTP `noReply` 用户输入，不调用模型或 ACP，不声称新增真实模型推理验收。
已亲读 authority.log、replica.log 中 manifest 对账/撤回/边界过滤记录。

Kettu `browser_navigate` 4479（authority52459，另转发 replica52460）返回 HTTP 200；
实际页面显示输入 marker，既有图 UI 显示四节点、两个无标题/不可打开的删除占位；
浏览器直接读 replica 图为 200/4/3/2。现有开发 Electron 先识别为 renderer5199/CDP9222，
只读调用同一隔离 replica API 也为 200/4/3/2。没有停止该开发实例、改变它的路由、
使用 display-lease API 或假设快捷键。现有内嵌 sidecar 未重建，不将此只读 API 检查
冒称本轮嵌入 sidecar 的重新验收；后续验证步骤仍应重建再做原生继续对话。

本轮只开两个终端并复用，交接前关闭自己的 pair/前端终端，不动其他终端/应用。
安全结果文件 `result.json` 只有测试身份和断言摘要，不含配置、认证、数据库或原始聊天。

## 早期失败与边界

- 初次竞态夹具已捕获上述错误恢复，但析构顺序导致整项超时；不把超时算通过。
  `/tmp/fork-api-r3-checkpoint-before.log` 保留旧状态证据。修正隔离 HTTP server 的
  finalizer 顺序后，固定回归正常完成；`checkpoint-after.log`、`peer-fences.log`（同前缀）。
- 探索时 Web cancel/TCP close 回调未及时观察到，不能据此宣称实际连接关闭已证明。
  最终测试改为观察实际传给 fetch 的作用域 AbortSignal，并仍检查错误、缓存保持、
  无 raw-history 降级和合法 peer 恢复；未删除权限/投影断言以取通过。
- 没有新增跨主机长时故障、所有 vendor/multimodal、10k+/GPU 或大历史 checkpoint
  分页预算证明；上一步的全量 history/hash 成本风险不变。图查询仍独立且限额不变。
- 私有执行材料跨主机迁移仍显式禁止，旧边不猜标题，fork 不复用 parentID；无合并、
  任意重连、远端 ID 复用、probe prompt 或静默 seed/backend 降级。
- 后续 UI/验证与独立审查仍由 Kettu 流转；本步不宣称整个任务完成或审查通过。
