# 统一 Fork：后端交接

日期：2026-12-08。工作流第 2 步；不代表图查询、SDK、关系图 UI 或真实适配器验收完成。

## 实际实现

- `packages/opencode/src/session/fork-schema.ts`：旧 `{messageID}` 与扩展请求、独立 forkID、来源类型、请求/解析锚点、状态、seed、远端身份与结构化错误。
- `lineage.sql.ts`、`lineage.ts`、`lineage-projectors.ts`（同目录）：无端点级联 FK 的 `session_fork`，私有冻结材料，唯一目标/请求/远端身份索引；独立 aggregate、CAS revision、删除 tombstone、位置更新与 seed admission。
- `fork.ts`：`normalize`、无副作用 `preview`、`execute`、显式 `retry/cancel`、启动 `recover`。来源范围及锚点先校验；同一请求返回同一目标，不同 payload 冲突。事务冻结 legacy/v2 与指令快照；失败目标不能输入；删除后 key 不复活。恢复不会将另一个仍存活的本机进程或其他主机的操作误判为崩溃。
- `fork-history.ts`、`fork-mirror.ts`：共享历史复制，重映射 message/part/assistant parent/compaction tail，复制截止点内指令与 CodeMode 快照；去除活动执行关系，patch 仅历史，旧计费不重复计入。v2 从权威 legacy 前缀重建，有真实映射标记，不猜源 v2 ID。
- `fork-remote.ts`、`agent-backend/acp-client.ts`：锁定 SDK 0.21.0 的实际 `sessionCapabilities.fork` 与 `unstable_forkSession`；只支持 agent-tail；持久化 remote-requested/new ID；拒绝空/复用 ID，使用全新进程严格 load 验证后才 ready；未知结果禁止自动重发，无静默 seed。独立 fork 重放同时恢复 ACP channel 绑定，缺绑定时不能走 session/new。
- `session.ts`、`transfer.ts`：旧 Session.fork 委托引擎；目标不继承 parent/external/share/favorite/任务和运行句柄。transfer copy 共享清洗与谱系登记、同事务 ready；move 只更新实际端点，不把伪 Deleted 通知当删除。v2-only/未完成回合不能伪装完整 native copy。
- `projectors.ts`、`sync/index.ts`：fork 日志和序号不依赖实验开关；真实删除事务内追加独立 tombstone；session 删除日志清理不删除 fork aggregate；重放 session 删除不再产生竞争的 fork 日志。
- `prompt.ts`、`run-state.ts`、`input.ts`、`agent-backend/channel.ts`：prompt/shell/command/runner/inbox gate；seed 仅在首次主动消息 admission 时使用；原生持久去重，ACP 发送前记 unknown，成功后 admitted，不确定时拒绝自动补发。源咨询保持只读。
- HTTP 旧入口保留：`POST /session/:id/fork` 原响应仍为 Session.Info；扩展 payload 完整传入引擎，不丢弃 strategy/requestID；声明 `SessionForkError`（409，code/message/forkID）。旧外部调用返回 STRATEGY_REQUIRED，而非解除保护后复制聊天。

迁移均由 Drizzle 生成，未手造旧 journal：

1. `packages/opencode/migration/20261208044351_session_fork/{migration.sql,snapshot.json}`
2. `packages/opencode/migration/20261208050152_session_fork_remote_identity/{migration.sql,snapshot.json}`

迁移不扫描标题、不推断旧谱系，不改变旧 parent/external/channel 数据。

## 验证

以下命令 cwd 均为 `packages/opencode`，除非注明。依赖已用 `bun install --frozen-lockfile` 安装；未修改锁文件。

```sh
bun test test/session/fork.test.ts test/session/fork-acp.test.ts test/session/lineage.test.ts test/storage/session-fork-migration.test.ts test/session/code-mode-state.test.ts test/session/instruction-state.test.ts test/session/messages-pagination.test.ts test/session/input.test.ts test/sync/index.test.ts test/v2/session-message-updater.test.ts
```

退出 0，130 pass / 0 fail，468 assertions。覆盖新/旧库、两实验开关四组合、缺源及重复 aggregate 重放、A-B-C/宽分支、子智能体父递归删除、锚点归属/前后/隐藏后缀、幂等冲突、配置与句柄清洗、冻结材料丢失恢复、取消/迟到回调、v2-only seed、遗漏确认、seed 去重/未知投递、指令/CodeMode/compaction 映射及 ACP fixtures。日志：`/tmp/opencode-fork-final-backend.log`。

```sh
bun test test/server/httpapi-session.test.ts test/server/external-session.test.ts -t 'copies conversation|moves a session|fork payload|imports once'
```

退出 0，4 pass / 0 fail，40 assertions。覆盖 HTTP 扩展 payload 幂等、外部来源显式策略、transfer 新边与 move 位置/不误删。日志：`/tmp/opencode-fork-api-focus.log`。

```sh
bun test test/server/httpapi-session.test.ts test/server/external-session.test.ts test/agent-backend/acp-client.test.ts test/session/channel.test.ts test/session/external.test.ts
```

允许本机随机端口监听后退出 1，67 pass / 2 fail，393 assertions。两项失败：missing-session abort 期望 200 实得 500；不存在 revert boundary 的测试期望成功实得 NotFound。两项在未修改主项目 `37112a99340e1bdd68a328136648556535ea270d`、相同测试命令 `-t 'returns declared|serves remaining'` 同样失败，不属于本次新增回归。日志：`/tmp/opencode-fork-final-regression.log`、`/tmp/opencode-fork-baseline-http.log`。

沙箱运行还曾出现 NodeHttpServer 绑定 port 0 的 EADDRINUSE；允许本地监听后 ACP 标题测试通过。早期组合运行有 ACP exit fixture 偶发失败，单跑及最终组合均通过；不隐藏该观察。

```sh
bun run typecheck
# 仓库根
git diff --check
```

均退出 0。未生成 SDK，留给下一阶段统一生成 API/SDK 变更。

## 隔离烟测

本步自己的 Kettu 终端运行源码后端 4199、前端 4449；XDG、HOME、SQLite 全部指向 `/tmp/opencode-fork-smoke*`，模型目录固定为仓库 models-api fixture，未使用真实模型凭证。

- 实际 HTTP 创建 A -> B -> C，删除 A 后 B、C 仍存在；B 无 parentID。SQLite 只读核对两条 ready 边与 A 的 sourceDeleted。
- 重启源码后端后，Kettu `browser_navigate http://127.0.0.1:4449` 返回 200，首页仍列出 B、C。最初 live models catalog 缺 temperature 导致 /provider 500，改用固定 fixture 后消失，未为此修改生产模型代码。
- 扩展 HTTP payload 再测：同 requestID 两次得到同一目标，删除源后目标仍可读。最终源 `ses_ffe5dabe31f3dffe71vmIJBoIc`、目标 `ses_ffe5dabe31f2effeY28E4WHeIK`，仅属于上述隔离数据库。后端日志 `/tmp/opencode-fork-smoke/data/opencode/log/dev.log` 有对应 prepared/ready。
- 首页分支卡片点击被浏览器工具报告不可见，未把它记为成功打开会话。未进行关系图 UI 验收。
- 仓库根 `bun packages/desktop/scripts/cdp.ts targets` 普通/允许本机连接两次均退出 1：9222 不可连接。本步未启动开发 Electron，未声称 CDP 验收通过；第五步需要重建 sidecar、启动开发 Electron 后完成实际验证。没有退出安装版 OpenCode。

## 下一阶段与风险

1. 第三步接能力/preview/operation/retry/cancel/graph 查询 API、访问范围与轻量 fork 摘要；将独立 fork aggregates 纳入 workspace 的授权枚举、水位和按 aggregate 分组传输，不能把 forkID 送到 Session.get。当前只完成持久事件/projector及独立重放测试，未宣称端到端 workspace 传输完成。
2. `SessionFork.preview/retry` 需要 SessionHistory、SessionStatus、SessionLineage、SyncEvent 服务；HTTP fork 已经使用 Session.fork 内部捕获的稳定依赖。新 UI 必须固定 requestID，按 preview hash 确认 seed/遗漏；不要把 409 operation 状态当作成功 Session.Info。
3. seed 首版明确不自动读取/打包源附件或工具结果；预览列出遗漏并确认，256 KiB 超限拒绝，不截断。v2-only 明示 seed，不能返回空 v2 克隆。未知 ACP 投递没有自动 resend 操作；用户需明确处理/另建请求。
4. 真正的 advisor 进程、认证、fork 后激活/跨重启、原生模型签名历史与首问未知结果，仍由第五步用隔离数据真实验证；本步只有 subprocess fixture 的实际协议与继续对话证据。远端未知结果可能有孤儿，不做盲目回收。
5. 恢复对不同 host 或仍存活 ownerPID 保守跳过；若 PID 被复用，可能需显式取消/另开请求，不能为自动恢复杀进程。同步接入需要保留原 aggregate 所有权，不在副本启动时接管远端 preparing。
6. 第四/五步处理图 UI、键盘/窄屏、锚点编辑器恢复、缓存对账与性能基线；第六步独立审查。未合并、未任意重连、未自动创建 worktree/隔离磁盘文件。

本步按工作流末尾明确要求仅提交当前工作分支；不切分支、不推送、不发布。所有已有用户修改保持不动；开始时工作树 clean。
