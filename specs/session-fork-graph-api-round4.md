# 图查询与同步：第四轮交接

2026-12-09，工作流第 3 步 round 4，基线 `cfd577c8a8`。初始工作树干净。
已读适用 AGENTS 与 `session-fork-review-round4-handoff.md`，保留上一步的
列表撤权代次、持久 excluded ledger、final-pull/claimChecked 和全部负向断言。
本轮不冒称这些既有修复为新增，不切分支、不推送、不发布，不退出安装版。

## 实际修改

- `packages/opencode/src/sync/index.ts`：workspace-import 专用严格前缀验证。
  已有 seq 不再自动视作成功，必须匹配 event ID、aggregate、seq、type 和经既有
  codec 规范化的语义数据；不同对象键序、V2 ISO/millis 兼容表示仍能幂等重试。
  缺少可证明 journal、不同 ID、篡改内容或 owner 不符均返回显式冲突，不合并。
  普通 checkpoint-covered live replay 保留原有 duplicate no-op，不能借此要求
  projection-only 副本伪造历史。复用事件主键查询，无新索引、迁移或依赖。
  明确 owner 的新 replay 可接管 null owner，不能覆盖其他非空 owner。
- `src/server/routes/instance/httpapi/{groups,handlers}/sync.ts`：声明
  `SYNC_REPLAY_CONFLICT` HTTP409，不在响应中暴露聊天内容。新增只读
  `GET /sync/capabilities`，返回 version/project/workspace 和
  `workspaceImport: verified-prefix-v1`。replay/steal 可带 `expectedWorkspace`，
  变化时在 mutation 前拒绝。workspace-import 成功返回 verified/session/workspace；
  steal 返回 session/workspace。旧非 import replay 响应不变。
- `src/control-plane/workspace.ts`：远端目的地在 claim/patch 前协商能力并精确匹配
  source project、destination project/workspace，10 秒受限请求；旧/错误/不可达
  peer 显式拒绝，不降级。每批 replay 和最终 steal 检查具体回执后才恢复目的地授权。
  保留源 final checkpoint、原子 checked claim、禁止私有 fork 执行材料跨主机迁移。
  公开 warp 仍沿用既有400错误包装，不把内部409冒称外层契约。
  SSE 每10秒心跳，新增25秒无数据监测与 transport cause 重连；保持中断语义，
  网络失败不冒充授权撤回或清掉合法离线投影，不回退 raw-history 协议。
- `packages/sdk/js/src/v2/gen/{sdk,types}.gen.ts`：运行生成器获得上述 API/错误/字段，
  非手改生成文件。前端图独立缓存、游标、范围隔离和列表撤权实现保留，无 UI 生产修改。
- `test/sync/{index,lineage-reconciliation}.test.ts`、`test/server/httpapi-sync.test.ts`、
  `test/control-plane/workspace.test.ts`：真实 prefix 冲突、缺 journal、owner、规范 codec、
  幂等回执、scope 漂移、旧 peer/错误 scope/缺回执、SSE EOF 和静默连接测试。
- `script/validate-fork-sync.ts`：增加分歧迁回拒绝、两端历史保留，以及正常迁回
  10+7 事件多批导入、三条真实 noReply HTTP 输入保留。保留此前所有断线/重启/删除/
  archive/隔离断言，不仅检查本轮 happy path。

## 验证命令

cwd `packages/opencode`，本地隔离监听端口已允许：

```sh
bun test --timeout 40000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts test/storage/db-hardening.test.ts test/bus/bus-effect.test.ts test/server/httpapi-proxy-body.test.ts
bun test --timeout 40000 -t 'SSE body failure or silence' test/control-plane/workspace.test.ts
FORK_SYNC_KEEP=1 FORK_SYNC_AUTHORITY_PORT=64958 FORK_SYNC_REPLICA_PORT=64959 bun run --conditions=browser ./script/validate-fork-sync.ts
bun run typecheck
```

cwd `packages/app`：

```sh
bun test --preload ./happydom.ts src/context/global-sync/session-list-snapshot.test.ts src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts
bun run typecheck
```

cwd `packages/sdk/js`：`bun run ./script/build.ts`、`bun run typecheck`。
cwd repo：`SKIP_REMOTE_WEB=1 bun run --cwd packages/desktop predev`。

最终矩阵退出0：**310 pass / 1既有skip / 0fail / 3538 assertions**，81.77s，
`/tmp/fork-api-r4-matrix-final.log`，26文件，含既有十二个独立 SQLite 子阶段与 ACP
fixtures。断流/静默子集2pass/2122 assertions（轮询计数随调度变化），28.34s，
`/tmp/fork-api-r4-sse-after.log`。HTTP最终3pass/1skip/33 assertions，
`/tmp/fork-api-r4-http-final.log`。app聚焦55pass/469 assertions，
`/tmp/fork-api-r4-app-focused.log`。backend/app/SDK/desktop类型检查及SDK生成均退出0，
`/tmp/fork-api-r4-{typecheck,app-types,sdk-types,desktop-types,sdk}.log`。
Prettier、`git diff --check`通过。未跑本轮全app/E2E，不掩盖上步已知失败。

## 实际链路与证据

`/tmp/fork-api-r4-sync-final3.log`：**SYNC_PASS**，根
`/private/tmp/opencode-fork-sync-6d7w1T`。独立 HTTP/SSE/SQLite authority64958、
replica64959，在线输入/改名/fork、离线删源/归档/新增、双端重启、后续增量、
foreign relay 排除、持续 tombstone、detach 排除、分歧回迁拒绝、正常多批回迁均通过。
最终原家族4节点/3边/2删除占位。亲读两端日志，authority 确认 prefix conflict seq1，
正常迁回两批 events10 和7。安全 `result.json` 只有自建 IDs/URL/断言，不含凭证/原始聊天。
保留自有 pair 只用于浏览器读取，检查后关闭。

Kettu browser4479/API4199 HTTP200，实际打开自建 branch，显示用户 marker 与本地
合成回复 silver-47，图2节点/1fork边、可信来源锚点与能力详情；浏览器直接读取
replica 图为200/4/3/2。无 UI 像素变更，不重新声称全套 E2E 已跑。

已先检查无开发 Electron、9222和隔离端口空闲，安装版 PID57508保持运行。
重建并 staged Bun/Node sidecar（61 migrations），复用私有验证 stack：

```sh
FORK_REVIEW_ROOT=/private/tmp/opencode-fork-api-r4-check bun run --cwd packages/opencode ./script/validate-fork-review.ts stack
FORK_TEST_RENDERER=http://localhost:5199/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-api-r4-check/electron-project FORK_TEST_CONFIG=/private/tmp/opencode-fork-api-r4-check/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-api-r4-electron.png bun packages/desktop/scripts/validate-session-fork.ts
```

首次重建 CDP 实际 source/branch 对话返回 silver-47，渲染2节点/1边，实际 sidecar
`/sync/capabilities` 为200/version1。之后追加 SSE watchdog 后再重建并复查，最终结果
如下。仅本地 synthetic fixture，不证明真实 vendor 模型/ACP 推理或跨主机网络。

最终重建 `/tmp/fork-api-r4-build-final.log`；最终 stack root
`/private/tmp/opencode-fork-api-r4-check-last`（替换上述命令的ROOT/DIRECTORY/CONFIG），
CDP source `ses_ffe5da8d84708ffegaYWHY7oSc`、branch
`ses_ffe5da8d84608ffe48lL1c5OYo`，答复silver-47，图2节点/1边。
`/tmp/fork-api-r4-electron-final.log`与已亲看截图
`/tmp/fork-api-r4-electron-final.png`。实际Node sidecar PID22477，私有 onboarding
`8ae152b3-613d-4310-a414-6aebfd76b207`的`data/opencode/log/2026-12-08T193534.log`
已亲读，记载61 bundled migrations、memory DB。最终实际能力响应200，未选workspace
省略字段，与生成SDK相符；这是实际sidecar检查，不只是renderer读取源码服务。

两个自有终端全程复用，检查完关闭；最终端口4199/4298/4299/4479/5199/9222/
64958/64959无监听，安装版PID57508仍运行。只关闭本轮拥有的进程组与开发实例，
没有选择/退出安装版或使用display lease API。构建产生的models-snapshot.js变动
恢复为本轮开始值，未夹带模型目录生成噪音。安全证据result.json保留在上述sync根。

## 失败记录与边界

- 最初两个新增严格 replay 测试在旧代码上0pass/2fail，
  `/tmp/fork-api-r4-replay-before.log`。有意冲突断言修后保留。
- 直接沙盒执行 HTTP fixture 被禁止监听端口，45fail的日志为
  `/tmp/fork-api-r4-negotiation.log`，不算逻辑回归；改用可见终端重跑。
- 两次实际重启卡在 post-restart-delta：`sync-final.log`、`sync-retry.log`
  （均 `/tmp/fork-api-r4-` 前缀）。正常 EOF 测试原本通过，不称它为已复现的失败。
  新增静默连接测试证明缺心跳监测的缺口，25秒后重连通过。第三次实际运行曾在
  远端已记录409后调用方超时（`sync-final2.log`），后续完整最终运行通过；不隐去
  此次瞬时传输失败，也不声称 watchdog 已证明修复所有底层 TCP/Bun 行为。
- 初次 browser fixture 试图对未答复 user-tail 直接 fork，被既有 UNSAFE_ANCHOR
  正确拒绝；后来先获得本地合成 assistant 回复再 fork，没有放松锚点校验。
- 前序全 app slash-popover openai/chatgpt 既有失败仍在上步交接，本轮只跑聚焦55项。
  E2E项目既有类型问题未改变，不冒称全仓 green。私有 onboarding 开发日志仍有
  credential-vault/quick-assistant 路径及未发布 plugin 背景告警，合成会话检查通过，
  不代表生产打包零告警。Bun directory-mismatch 退出提示保留。
- 需要对端升级 verified-prefix-v1；缺 journal 的 projection-only session 不能靠猜测
  回迁。冲突不自动合并、另建来源或清除 excluded ledger；显式人工恢复仍需单独设计。
  无跨主机长时故障、10k+/GPU或大历史分页/哈希成本证明；图限额不变。无本轮新真实
  ACP/全部多模态签名验收，不复用远端身份，不静默 seed/backend 降级。
- 重放每批可恢复，但没有分布式原子事务；已确认的远端追加在后续传输失败时可能保留，
  同一 journal 重试幂等，未经最终接管确认不恢复本地授权。无任意重连/多来源融合。

本步只交接口同步及实际验证，后续步骤、独立审查仍由 Kettu 流转。
