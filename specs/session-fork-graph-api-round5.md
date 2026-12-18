# 图查询与同步：第五轮交接

2026-12-09，基线 `8a1f977f8d`，指定工作流分支，初始工作树干净。
已读适用 AGENTS 和 `session-fork-activation-round5-handoff.md`。保留上一步
ACP close/真实持久 channel 激活、同 ID 恢复、结构化409，以及第四轮所有同步/
撤权/范围/严格前缀与禁止静默降级修复。不切分支、推送、发布或退出安装版。
本步不启动后续 UI/验证/独立审查，仍由 Kettu 流转。

## 修复与实际文件

### 无 Journal 的实际 HTTP Checkpoint

最初双后端脚本虽然输出 SYNC_PASS，保留进程后亲读 replica 日志发现迁回后的每次
心跳都报 invalid checkpoint，不能将原脚本成功当作持续同步完成。实际自建 SQLite
和 packet 诊断定位：HTTP 响应的 `sessions[0].events` 是 null，接收解码报
`Expected array | undefined, got null`。原 producer 在 journal 因旧定位事件而
不能合法导出时，仍将 `events: undefined` 放入对象；响应 codec 将该显式值编码
为 null，而不是省略字段。这也影响其他 projection-only/无完整合法 journal 的会话。

`packages/opencode/src/sync/checkpoint.ts` 现在只在存在可导出 journal 时添加 events。
不把无 journal 冒充空历史，不接受非法 null，也不放宽 endpoint/owner/范围、hash 或
replay 校验。JSON hash 原本就省略 undefined，所以无新协议版本/迁移/存量哈希重写。
不更改 parentID、删除语义、远端身份或私有 seed/control 材料政策。

`test/server/httpapi-sync.test.ts` 在真实 replay/steal 后请求实际 HTTP checkpoint，
断言无 events 字段、Packet 解码成功，并真实 apply 后取得 known hash。旧代码失败
为 events=null（`/tmp/fork-api-r5-checkpoint-before.log`，1fail），修后3pass/1既有skip/
37 assertions（`/tmp/fork-api-r5-checkpoint-after.log`）。不是仅测试内存对象。

`script/validate-fork-sync.ts` 增加正常迁回后权威改名、副本重启、重启后再次权威改名
并等待图中真实新标题的断言，保留先前所有断线、源删除、隔离、分歧拒绝与多批输入
断言。安全 result 增加 reconciledAfterReturn/restartedAfterReturn。不能再仅因
warp204和当时双方内容一致就声称后续对账成功。

### ACP 激活后的只读图边界

`test/server/httpapi-session-graph.test.ts` 对 message/prompt_async 两条忙 writer
拒绝路径补充：图节点、操作、能力查询仍与已完成的创建谱系一致，且 ACP fixture
日志逐字不变，不能因只读查询而 load/prompt/fork。显式释放外部测试 writer 并按
同 ID 继续后，删除源仍保留 live 目标、deleted 来源占位、唯一谱系边及远端身份。
聚焦8pass/163 assertions，`/tmp/fork-api-r5-http.log`。

公共 HTTP/SDK shape 未变化；重新运行生成器无生成差异，无新依赖或迁移，无前端
生产修改。未把上一步真实6个 Codex 分支/Claude 激活验收重新归为本轮结果。

## 最终验证

cwd `packages/opencode`，使用本地隔离监听端口：

```sh
bun test --timeout 40000 test/session/graph.test.ts test/sync/graph-scope.test.ts test/storage/session-fork-migration.test.ts test/server/httpapi-session-graph.test.ts test/server/httpapi-sync.test.ts test/server/workspace-routing.test.ts test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts test/server/httpapi-workspace.test.ts test/server/httpapi-workspace-routing.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts test/sync/lineage-reconciliation.test.ts test/sync/checkpoint-process.test.ts test/control-plane/workspace.test.ts test/storage/db-hardening.test.ts test/bus/bus-effect.test.ts test/server/httpapi-proxy-body.test.ts
FORK_SYNC_KEEP=1 FORK_SYNC_AUTHORITY_PORT=64958 FORK_SYNC_REPLICA_PORT=64959 bun run --conditions=browser ./script/validate-fork-sync.ts
bun run typecheck
```

最终矩阵 **316pass / 1既有skip / 0fail / 3391 assertions**，82.29s，
`/tmp/fork-api-r5-backend-final.log`，含全部26文件和十二个独立 SQLite 子阶段，
不是只跑新断言。初次基线矩阵同样316pass，但在新增 HTTP 断言/修复前，不替代最终结果。

cwd `packages/app`：

```sh
bun test --preload ./happydom.ts src/context/global-sync/session-list-snapshot.test.ts src/context/global-sync/event-reducer.test.ts src/context/session-graph-cache.test.ts src/components/session-graph/fork-draft.test.ts src/components/session-graph/model.test.ts src/components/session-graph/scope.test.ts
bun run typecheck
```

**57pass / 484 assertions**，`/tmp/fork-api-r5-app.log`，包含上一步新增撤权重查/
恢复授权测试。backend/app/SDK/desktop typechecks 均退出0，日志
`/tmp/fork-api-r5-{backend,app,sdk,desktop}-types.log`。SDK cwd `packages/sdk/js`：
`bun run ./script/build.ts`、`bun run typecheck`，退出0，无生成差异，最终生成日志
`/tmp/fork-api-r5-sdk-final.log`。Prettier 与 diff check 通过。

### 双后端持续对账

最终 **SYNC_PASS** `/tmp/fork-api-r5-sync-final.log`，根
`/private/tmp/opencode-fork-sync-UelQh8`。authority64958/replica64959是独立进程/SQLite，
实际 HTTP/SSE：在线创建/改名/输入/fork、离线删源/归档/新增、双端重启、其他项目
事件排除、detach持久排除、分歧迁回明确拒绝且保留两份历史、正常迁回10+7事件并
保留三条输入，之后权威更新、副本再重启、再次增量均通过。原家族4节点/3边/2删除占位。
亲读 authority 的 seq1 prefix conflict 与两批 replay complete，replica 的
authoritative workspace reconciled：6 aggregates，后续心跳sessions0/forks0。
最终日志无 invalid checkpoint。KEEP只为只读浏览器检查，之后关闭。

最初运行 `/tmp/fork-api-r5-sync.log` 根 `.../opencode-fork-sync-JYYwyz` 保留为
漏测证据，不冒称修前持续同步通过；诊断检查自建数据库 event_sequence 和 excluded
ledger，未改用户数据库。第一次诊断命令误用 bun run -e 仅打印 usage；更正后的
`/tmp/fork-api-r5-checkpoint-debug2.log` 才是实际解码失败证据。

### 浏览器与真实内嵌 Sidecar

Kettu browser4472/API4192 HTTP200，实际读取上步的私有 Codex 验收分支及来源已删除
占位，显示2节点/1边、真实remote-tail锚点和ready操作。本轮仅只读这些已有ACP消息，
不重新执行其付费提示。最初跨端口 browser evaluate 一次9秒超时，不作为成功；
最终 browser_navigate 直接打开新隔离 replica API为200，浏览器同源读取确认4/3/2。

先确认没有开发 Electron，安装版PID57508仍运行。复用两个终端之一重建Bun/Node
sidecar61migrations，`/tmp/fork-api-r5-build-final.log`，然后：

```sh
SKIP_REMOTE_WEB=1 bun run --cwd packages/desktop predev
ELECTRON_EXEC_PATH=/private/tmp/opencode-fork-v5/electron-runtime/Electron.app/Contents/MacOS/Electron FORK_TEST_ROOT=/private/tmp/opencode-fork-v5 bun packages/opencode/script/validate-fork-live-stack.ts
FORK_TEST_RENDERER=http://localhost:5192/ FORK_TEST_DIRECTORY=/private/tmp/opencode-fork-v5/electron-api-r5-final-project FORK_TEST_CONFIG=/private/tmp/opencode-fork-v5/config/opencode/opencode.json FORK_TEST_SCREENSHOT=/tmp/fork-api-r5-electron-final.png bun packages/desktop/scripts/validate-session-fork.ts
```

最终 source `ses_ffe5da88433edffeIfAcHzLXzY`，branch
`ses_ffe5da8843060ffen52JBaHF75`，实际发送/接收 silver-47，并显示2节点/1边；
`/tmp/fork-api-r5-electron-final.log`，截图已亲看。该命令使用现有私有配置通过
本地网关8090调用 DeepSeek，提示中的标记是自建测试数据，并非固定回复/mock模型。
本轮早期进度曾误称合成夹具，已核对并更正；不声称未调用模型或新增ACP验收。
没有打印/交付配置或认证，也没有覆盖上一步的ACP测试报告。

实际Node sidecar PID2237、renderer5192/CDP9222，私有onboarding
`cfc95b42-914a-45af-9469-23462e9237c9`的`data/opencode/log/2026-12-08T210714.log`
亲读，记载61 bundled migrations、memory DB。不是renderer只读源码服务冒充内嵌测试。
两轮本步自有stack启动标记都留在private root的append-only日志中；最终源backend1516、
web1733、desktop launcher1734。关闭后上述进程与2237均退出，验证端口
4192/4472/5192/4292/9222/64958/64959均无监听，安装版57508仍在运行。
自有终端全部关闭，构建产生的models-snapshot漂移恢复为本轮开始值。

## 剩余边界

没有新增全app/E2E、所有模型/ACP供应商、完整多模态/签名、10k+/GPU或跨主机长时
故障证明。前序slash-popover测试失败、E2E项目类型问题和私有onboarding路径/plugin
背景告警仍见上一步交接，不冒称全仓green或零告警。Bun目录mismatch退出提示保留。
checkpoint-v1/verified-prefix-v1升级及大历史hash/全量成本风险不变；旧有错误producer
在无journal路径仍会被当前严格接收端显式拒绝，需要升级，不偷偷补空历史或放宽解码。
projection-only的合法缺journal不等于可再导出完整历史；迁回或私有执行材料迁移的
限制不变。没有合并、多来源融合、任意重连、远端ID复用、磁盘隔离或标题猜旧谱系。
后续应独立审查本轮wire omission与持续回迁断言，仍由Kettu调度。
