# Copy、Fork 与 ACP 会话管理调查

后续验证见[原生历史分叉与 CLI 独立会话](native-session-fork-and-cli.md)。该轮使用本机模拟模型完成了带历史的跨协议实验，补充了下文空会话探测的边界。

2026-12-15，macOS arm64。基于 `2085145aea` 工作树和本机 PATH 中的适配器。版本取自 ACP initialize，可能与应用托管版本或自定义命令不同。运行时应以实际握手为准。

## 操作语义

| 操作 | 历史与身份 | 提交方式 |
| --- | --- | --- |
| 本地 Fork | 根据 before、after 或可见末尾选历史前缀，新会话、新消息和部件 ID，记录来源 | 分阶段准备、复制、完成，可按原请求恢复 |
| 跨项目 Copy | 对可见末尾执行原生复制，保留标题，目标使用新身份，清空源项目权限、模型、任务和运行绑定 | 在目标项目通过检查后，以一次数据库事务写入目标、历史、搜索索引、镜像和谱系。来源标为 transfer-copy |
| Move | 保持会话 ID 和消息 ID，迁移目录、项目及已有关系的端点 | 在原记录上更新，提交后通知两个目录 |
| ACP 原生 Fork | 同一适配器从智能体实际末尾创建独立 ID | 校验新 ID、释放准备进程、在实际通道严格恢复，成功后才可续聊 |
| 携带参考上下文新建 | 从可见文本构造带角色标记的参考资料，用户确认后在首次发言时带入 | 256 KiB 上限，列出省略的附件和工具结果。使用 ACP 目标也要求能重启加载新会话 |

原生两条路径共享 [快照读取与校验](../packages/opencode/src/session/fork.ts#L148)、[创建目标与谱系参数](../packages/opencode/src/session/fork.ts#L313)、[复制执行](../packages/opencode/src/session/fork.ts#L624) 和 [历史引用重映射](../packages/opencode/src/session/fork-history.ts)。跨项目入口保留 [来源及目标限制](../packages/opencode/src/session/transfer.ts)，包括外部会话和 ACP channel。不会通过复用同一远端 ID 让两个本地会话并发写入同一历史。Copy 的每次独立请求仍会创建新目标，调用方遇到提交结果不明时应先检查目标。

## 11 种 ACP 适配器实测

逐个使用隔离的 HOME、XDG、临时工作目录 A 和 B，空 MCP 列表，协议版本 1。没有使用真实会话、读取用户凭据或向外部模型投递问题。对声明支持列表的适配器调用 session/list，再调用 session/new。拿到 ID 后尝试已声明的 session/fork，退出进程并重启，以同一 ID 在 A 和 B 依次检查 session/load，只有 DSH 使用 session/resume。列表成功只代表请求成功，可能为空。表中 L、R、F 分别为握手声明的 loadSession、resume、fork，破折号表示本次握手未声明这三项。需要认证指返回 -32000。

| 适配器与握手版本 | 实测启动命令 | 声明 | 列表实测 | 新建、重启与分叉实测 |
| --- | --- | --- | --- | --- |
| Codex 2.2.2 | `codex-acp` | L R F | 需要认证 | 新建需要认证 |
| Claude 0.94.0 | `claude-agent-acp` | L R F | 成功 | 空会话新建成功，fork 返回 -32603，A/B 加载均为 -32002 |
| Grok 未报告版本 | `grok agent stdio` | L R | 成功 | 新建需要认证 |
| DeepSeek Harness 0.0.1 | `dsh acp` | R | 成功 | 新建成功，重启后 A 恢复成功，B 返回 -32602 |
| Pi 0.0.34 | `pi-acp` | L | 成功 | 新建需要认证 |
| Cline 3.0.76 | `cline --acp` | L | 未声明 | 新建需要认证 |
| Factory Droid 1.29.0 | `droid exec --output-format acp-daemon` 和 `acp` 两种格式 | L R F | 均成功 | 两种格式新建均需要认证 |
| Qoder 1.1.92 | `qodercli --acp` | L R F | 需要认证 | 新建需要认证 |
| Antigravity 1.5.31 | `agy acp` | L R F | 需要认证 | 新建需要认证，备用命令 `antigravity` 未安装 |
| Devin 3000.17.16 | `devin acp` | L | 成功 | 空会话新建成功，A/B 加载均返回 -32016，提示找不到会话 |
| Kiro 3.10.3 | `kiro-cli acp --agent-engine v3` 和 `kiro-cli acp` | — | 未声明 | 两种模式新建均需要认证，已登录时应重新握手 |

**5 种适配器声明 Fork，以上空会话探测均未验证带历史的原生分叉成功。** 空会话可能尚未落盘。Claude 和 Devin 的结果只约束上述空会话场景。DSH 的 resume 成功也无法证明会重放全部历史。当前 SDK 0.21.0 的 fork 请求携带源 ID、cwd 和 MCP 配置，缺少历史锚点。任何跨目录支持都需要单独验证目标实际 cwd 和新会话的写入归属。

## 本机 CLI 与存储边界

以下是通过各 CLI 的帮助文本和项目源码核对的机制，未直接修改厂商的持久化文件。

| CLI | 查询、恢复、目录与分叉线索 |
| --- | --- |
| Codex | `resume`、`fork` 有工作根目录选项。`migrate-rollouts` 说明还存在分页线程历史，复制单份旧记录不足以验证迁移 |
| Claude | `--resume` 加 `--fork-session` 创建新身份，`--no-session-persistence` 可禁用落盘 |
| Grok | `sessions`、`--cwd`、`--resume`、`--fork-session`。CLI 可以分叉，实测 ACP 未声明 F |
| DSH | 启动器向应用转发 `--resume`。本机实测会校验目录，当前 OpenCode 严格恢复依赖 L |
| Pi | `--session-dir` 定义存储及查找位置，`--session` 可按文件或 ID 打开，`--fork` 可派生到当前目录。ACP 和 native RPC 要分别验证 |
| Cline | `history` 管理已保存会话，`--config` 指定配置目录，`--id` 按 ID 恢复。CLI 可查历史，实测 ACP 未声明 list |
| Droid | `--fork`、`--resume`、`--cwd` 和本地 `search`，两种 ACP 模式都需独立身份验证 |
| Qoder | `--list-sessions`、`--resume`、`--fork-session`、`--cwd`，可关闭会话持久化 |
| Antigravity | `--conversation`、`--resume` 和 `--project`。列表可能跨存储区；项目已有[链接原会话数据库以恢复](../packages/opencode/src/agent-backend/antigravity-stores.ts#L28)的兼容处理，链接仍指向原身份 |
| Devin | `list` 按当前目录列举，`--resume` 恢复。本地与云端模式需分开验证 |
| Kiro | `--resume`、`--resume-id`、`--resume-picker`，可按目录选择。隔离环境的握手只说明登录前的状态 |

## OpenCode 侧的实现证据与验收

- [注册表](../packages/opencode/src/agent-backend/schema.ts)、[托管配方](../packages/opencode/src/agent-backend/catalog.ts)、[命令候选](../packages/util/src/acp-command.ts) 覆盖 11 种配置，其中 7 种有托管配方。调查覆盖本机安装版本，未穷举所有托管历史版本。
- [列表和预览](../packages/opencode/src/agent-backend/probe.ts#L63) 按 cwd 过滤目录，缺少 cwd 的项会保留。预览使用 load 重放。 [通道](../packages/opencode/src/agent-backend/channel.ts#L353) 将远端 ID 持久化到本地，在本地消息为空时投影回放，避免重启重复导入。
- [ACP 客户端](../packages/opencode/src/agent-backend/acp-client.ts#L451) 要求原生 fork 和 load。[准备和激活](../packages/opencode/src/session/fork-remote.ts#L108) 拒绝空 ID、原 ID 和已占用 ID。实际通道严格重载失败时保留失败状态，不自动改用参考模式。
- [HTTP 测试](../packages/opencode/test/server/httpapi-session.test.ts#L294) 比对同一来源两种操作的快照摘要、截止点、父子引用，并向 ready 阶段注入故障验证回滚与重试。[ACP 测试](../packages/opencode/test/session/fork-acp.test.ts) 使用协议夹具，覆盖身份冲突、断连、恢复与重复投递风险。
- 本机构建的 sidecar 以临时数据库和本机模拟模型收发三组消息。原会话只包含原问题，Fork 和 Copy 各有原问题与自己的后续问题，重启后复读一致。此结果验证 OpenCode 原生会话，外部智能体仍需带登录态、已有完整轮次的测试会话复核。
