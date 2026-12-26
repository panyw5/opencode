# 新会话首条消息流程重构设计

状态：草案，待评审
范围：前端 `packages/app`，后端 `packages/opencode`
适用：外部智能体（ACP）会话和原生 OpenCode 会话的首条消息

## 1. 背景

### 1.1 现在的问题

在 dev 应用里给 Kiro 新建会话并发送首条消息，逐帧记录（CDP 每帧采样，时间从按下回车算起）得到：

| 时间 | 界面 | 原因 |
| --- | --- | --- |
| +11ms | 草稿页隐藏，显示"正在准备会话…" | 等 markdown 预热，然后写入临时会话记录 |
| +94ms | 时间线空白一帧；输入框显示 **Build / openai GPT-6.3 Astra**；标签页标题是本地截取的文本 | 临时会话记录没有 `channel`，会话页把它当成原生会话 |
| +94ms | 这时才发出 `POST /session` | 创建请求排在临时记录和跳转之后 |
| +113ms | 乐观消息出现，带**分叉按钮**和"发送中"，元信息里模型写成 `default` | 缺少 `channel` 时 `supportsNativeHistoryFork` 返回 true；前端没有真实模型名 |
| +148ms | 分叉按钮消失；标题变成 `New session - <时间戳>`；输入框显示"**模型**"占位 | 服务端记录覆盖临时记录；草稿路由和会话路由是两条路由，切换时整个会话页被重新挂载，模型选择器重新请求 `/session/:id/channel` |
| +190ms | "发送中"**消失** | 后端在启动 Kiro 之前发布 busy，但 `execution` 里没有 `activeUserMessageID` |
| +1821ms | Kiro 进程就绪 | 冷启动 |
| +2088ms | 后端写入用户消息；"发送中"**重新出现**；模型变成 `claude-opus-5.5` | 用户消息只在启动完成后才写入 |

另外两点：
- 每次加载选项都会同时发出两个 `GET /session/:id/channel`：一个来自 `ChannelModelSelect`，一个来自 `prompt-input.tsx` 里加载智能体斜杠命令的逻辑。
- 回复结束时输入框会闪现一次"模型"占位，原因待查。

### 1.2 根本原因

1. **前端编造了一条会话记录**写进同步存储。同步存储本应只镜像服务端数据，这条记录又写得不完整（没有 `channel`、没有真实标题），于是依赖会话信息的界面先按错误数据渲染一次，服务端数据到达后再改一次。
2. **草稿路由 `/session/new/:draftID` 和会话路由 `/session/:id` 是两条独立路由。** Solid Router 0.15.4 只在 `route.key` 相同时复用组件（`dist/routers/components.jsx`），所以从草稿切到会话时 `SessionRoute` 整体重新挂载，工具栏的状态全部丢失。
3. **后端的顺序是"先启动智能体，再写入用户消息"**，导致 busy 状态在启动期间指不到任何消息。

## 2. 目标与原则

### 2.1 目标

1. 首条消息只渲染一次：从出现到收到回复，消息气泡不重新挂载，markdown 和公式不跳动。
2. 不写临时会话记录。前端只先写一样东西：**乐观用户消息**。
3. 不显示假数据：不显示假的智能体或模型；发送前用的是什么工具栏，发送后还是它。
4. 后端建好会话后，前端把已有的界面**绑定**到真实会话，之后完全按真实会话运行。
5. 等待期间给出实时、局部的阶段提示，例如"正在创建会话 → 正在发送 → 正在启动 Kiro"。提示只改一小段文字，不引起大面积重排或闪烁。

### 2.2 原则

- **服务端是唯一的真实来源。** 会话信息、标题、channel、状态只来自服务端。
- **乐观消息是唯一允许前端先写的数据**，沿用现有的 `optimistic.add` 和 `optimistic-confirmed` 机制。
- **一个渲染器，一个生命周期。** 时间线、输入框、工具栏在草稿到会话的切换中保持同一个组件实例。
- **提示是局部的。** 阶段变化只改用户消息下方的一行状态文字，行高不变。

## 3. 新流程

### 3.1 阶段

| 阶段 | 显示文字（草案） | 谁决定 | 开始 | 结束 |
| --- | --- | --- | --- | --- |
| `creating-worktree` | 正在创建工作树 | 前端 | 选择了"新建工作树"并回车 | `worktree.create` 返回 |
| `creating` | 正在创建会话 | 前端 | 回车（或工作树就绪） | `POST /session` 返回 |
| `sending` | 正在发送 | 前端 | 会话已绑定 | 服务端确认用户消息，或推送带 `activeUserMessageID` 的 busy |
| `starting` | 正在启动 Kiro | 后端 | busy 状态带 `phase: "starting"` | 智能体进程就绪 |
| `waiting` | 等待回复 | 后端 | busy，但还没有助手内容 | 收到第一段助手内容 |
| 之后 | 现有的思考和流式显示 | 后端 | | |

原生会话没有 `starting` 阶段。智能体进程已在运行时（非首轮，或进程还没被回收），也没有 `starting`。阶段只会前进，不会后退。

### 3.2 时序

```
回车
 ├─ 前端：生成 sessionID、messageID（与现在相同，Identifier.descending / ascending）
 ├─ 前端：并行开始 ① markdown 预热  ② POST /session（带 id 和 channel）
 ├─ ① 完成：在草稿页的时间线里插入乐观消息，状态"正在创建会话"
 │         （输入框保留已发送的文字并禁用，直到消息出现）
 ├─ ② 返回：sync.session.created(服务端记录)
 │         绑定：标签页从草稿升级为会话，路由 replace 到 /session/:id（同一组件实例）
 │         状态变为"正在发送"，发出 prompt_async
 ├─ 后端：写入用户消息 → busy{activeUserMessageID, phase:"starting"}
 │         → 状态"正在启动 Kiro"
 ├─ 后端：Kiro 就绪 → busy{activeUserMessageID}，发送 prompt → 状态"等待回复"
 └─ 后端：第一段助手内容 → 现有渲染
```

① 和 ② 哪个先完成都可以：
- ② 先完成：等 ① 完成后再插入乐观消息，并直接显示"正在发送"。
- ① 先完成：先显示"正在创建会话"，等 ② 完成再绑定。

预热最多等 600ms（`prewarmMarkdown` 现有上限），不会阻塞创建请求。

### 3.3 预期帧（验收标准）

在第 8 节的逐帧记录里，Kiro 首条消息应当满足：
1. 输入框工具栏在任何一帧都**不出现**原生的智能体或模型（Build、openai/…），也**不出现**"模型"占位。
2. 分叉按钮（消息上的和左侧导航栏里的）在任何一帧都不出现。
3. 状态文字按 `creating → sending → starting → waiting` 的顺序单调前进，中间不消失。
4. 消息出现后，任何一帧里时间线的用户消息都没有消失。
5. 标签页标题不出现 `New session - <时间戳>`。
6. 用户消息的气泡从出现到回复开始只挂载一次（DOM 节点不变）。

## 4. 前端设计

### 4.1 合并草稿路由和会话路由

`packages/app/src/app.tsx`：

```tsx
<Route path={["/session/new/:draftID", "/session/:id"]} component={SessionRoute} />
```

Solid Router 的 `createRoutes` 用 `routeDef` 本身作为 `key`（`dist/routing.js` 第 210 行），同一个 `<Route>` 的多个 path 共享 key，所以草稿切到会话时 `SessionRoute` 不会重新挂载。`/session/a` 切到 `/session/b` 现在本来就复用实例，会话页已经支持参数在原地变化。

需要排查的地方：会话页里所有在挂载时**只读一次** `params.id` 或 `params.draftID` 的逻辑（`onMount`、没有依赖追踪的初始化）。这些逻辑在路由合并后不会重新执行，要改成响应参数变化。`SessionRoute` 的 `allowed()` 已经同时处理两种参数，不需要改。

### 4.2 提交流程（`components/prompt-input/submit.ts`）

**删除**：
- `deferredRun` 里写入临时会话的 `sync.session.created(...)`
- 首条消息在会话创建之前设置的乐观 busy（`globalSync.session.status.set(... busy)` 和 `setSessionStatusPending`）。绑定之后由 `sendFollowupDraft` 的现有逻辑负责
- 服务端不认前端 ID 时丢弃临时记录的补偿分支。改为第 4.10 节的简化处理

**新的顺序**：
1. 校验、生成 `sessionID` 和 `messageID`、构建 `buildRequestParts`。这一步和现在相同。
2. `pendingSessionSubmissions.begin({ phase: "creating", sessionID, ... })`。
3. 并行执行：
   - `warm = prewarmMarkdown(...)`，完成后 `sync.session.optimistic.add(...)` 把乐观消息写入 `sessionID` 下。
   - `created = createSession({ id: sessionID, channel, cwd })`。工作树分支先把阶段设为 `creating-worktree`。
4. `created` 返回后执行 `bind(created)`，见第 4.3 节。
5. 等 `warm` 完成（保证消息已经插入），再调用 `sendFollowupDraft({ prepared, optimisticBusy })`。这和现在的调用相同，只是不再需要 `seeded` 等分支。
6. `prompt_async` 返回 204 后 `pendingSessionSubmissions.finish(key)`。之后阶段由服务端状态决定。

`local.session.promote(...)` 和 `handoffCreatedSession(...)` 在绑定时调用，和现在相同。

### 4.3 待提交条目（`components/prompt-input/pending-session.ts`）

```ts
type Phase = "creating-worktree" | "creating" | "sending" | "failed"
type PendingSessionSubmission = {
  key: string            // server + directory + draftID
  directory: string
  draftID: string
  sessionID: string      // 回车时就生成，之后不变
  sessionDirectory: string
  message: UserMessage   // 乐观消息
  parts: Part[]
  creation: SessionCreationInput
  phase: Phase
  created: boolean       // 服务端已返回会话记录
  error?: string
  retry(): void
  edit(): void
}
```

- `sessionID` 从回车时起就确定，绑定前后不变。
- `provisional()` 改名为 `creating(server, directory, sessionID)`：只要 `created === false` 就返回 true。`sync.tsx`、`global-sync.tsx` 和标签栏用它**跳过**对这个 ID 的服务端请求（session 信息、消息分页、概览），避免还没创建时请求得到 404 而清掉乐观消息。现在这些调用点已经存在，只是判断条件改名。
- 绑定时设 `created = true`、`phase = "sending"`；`prompt_async` 返回后 `finish`。

### 4.4 草稿阶段挂载时间线

时间线由布局层的 keep-alive 宿主渲染（`pages/session/timeline/keepalive.tsx`，挂在 `pages/layout.tsx`），按 `${params.dir}/${sessionID}` 区分槽位，本身不随路由销毁。现在只有 `params.id` 存在时才给它目标（`pages/session.tsx` 的 `timelineTarget`）。

修改：
- `timelineTarget`：`params.id` 存在时用它；在草稿路由上，如果当前草稿有待提交条目，就用条目的 `sessionID`。两种情况的槽位 key 都是 `${params.dir}/${sessionID}`，所以绑定后 key 不变，时间线不会重建。
- `messagesReady`：草稿路由上有待提交条目时，以 `sync.data.message[sessionID] !== undefined` 作为就绪条件（`optimistic.add` 会写入这个数组）。
- 时间线内部所有 `sync.session.get(id)` 的读取都要能处理**会话信息暂时为空**的情况。需要逐一排查 `MessageTimeline`、`SessionUserMessageRail` 和 `actions` 计算里对 `info()` 的依赖。会话信息为空时，`actions` 不提供分叉和撤销。
- **欢迎区域（"今天想做点什么？"）的隐藏时机**：等时间线槽位报告第一次布局完成（keep-alive 已有 laid-out 标记）后再隐藏，而不是一有待提交条目就隐藏。这能消除那一帧空白。

### 4.5 Markdown 预热

保留 `prewarmMarkdown`（`highlight: "defer"`，`timeoutMs: 600`）和"虚拟列表在第一次测量完成前保持隐藏"的现有逻辑，这两者保证首帧就是最终排版、公式不跳动。唯一的变化是**和 `POST /session` 并行执行**，不再串行。

### 4.6 状态文字

**唯一位置**：用户消息元信息行里现在显示"发送中"的 `user-message-sending` 槽位（`packages/ui/src/components/message-part.tsx`）。`Message` 组件的 `sending?: boolean` 改为 `status?: string`（已经翻译好的文字），没有值时不显示。

**计算**（`pages/session/timeline/rows.ts`）：
1. 这条消息属于一个待提交条目、并且条目阶段是 `creating-worktree`、`creating` 或 `sending`：显示对应文字。
2. 否则按服务端状态：`busy`、是活跃轮次、`phase === "starting"` 时显示"正在启动 {智能体名}"。
3. `busy`、是活跃轮次、还没有助手内容时显示"等待回复"（取代现在的"发送中"）。
4. 其他情况不显示。

时间线里另一处显示"发送中"的思考行（`TimelineThinkingRow` 的 `phase: "sending"`）只在消息元信息不显示状态时使用，避免同时出现两处提示。

i18n 新增 `prompt.session.status.creatingWorktree`、`creating`、`sending`、`starting`、`waiting`，中文和英文各一份。删除 `prompt.session.preparing`。

### 4.7 工具栏延续

- 路由合并后，`ChannelControls` 外面那层 `<Show when={currentChannel()} keyed>` 的值从草稿的 `"kiro"` 变成会话的 `"kiro"`，值没变，所以组件不会重建。
- `ChannelModelSelect` 在 `sessionID` 从空变为有值时：**保留**草稿阶段已加载的选项和选中值；在后台请求 `/session/:id/channel` 并核对，返回前不显示占位。现在的 `load()` 遇到 `state.loaded` 会直接返回，需要单独加一个"绑定后刷新"的分支。
- 会话的 `/session/:id/channel` 请求用一个共享的进行中缓存（按会话 ID），`ChannelModelSelect` 和 `prompt-input.tsx` 的斜杠命令加载共用同一个请求。
- 绑定时，会话页的 `currentChannel` 来自服务端记录的 `info().channel`。因为绑定发生在服务端记录写入之后，不会出现"没有 channel"的那一帧。
- 回复结束时工具栏闪现"模型"占位的原因，在实现阶段用日志定位（"工具栏重新挂载"的日志带上原因）。

### 4.8 标签页标题

服务端默认标题是 `New session - <时间戳>`。智能体的标题要等启动完成后才可能到达（Kiro 约 1.8s），OpenCode 的接管还要再等 5 秒，所以默认标题会显示一段时间。

方案：**只改显示**。标签页和会话列表在标题是默认值时，显示首条用户消息的可见文本（截断）。数据库里的标题保持默认值，第 5.4 节的标题规则不受影响。原生会话同样适用。

### 4.9 依赖 channel 的能力

分叉按钮、撤销、`EmptyForkNotice`、输入框的斜杠命令来源，都只在会话信息存在时计算。草稿阶段会话信息为空，这些能力一律不提供。绑定后按服务端记录计算。

### 4.10 失败与重试

| 情况 | 处理 |
| --- | --- |
| 创建会话失败（含工作树失败） | 留在草稿页，乐观消息下的状态文字显示错误，旁边有"重试"和"编辑"。重试沿用同一个 `sessionID`，服务端按 ID 幂等创建（现有能力）。编辑会移除乐观消息，把内容恢复到输入框 |
| 已绑定，`prompt_async` 失败 | 沿用现有的会话内失败处理（`restoreInput`） |
| 智能体启动失败 | 后端现有的 `recordStartFailure` 会写入一条带错误的回复。这时用户消息已经先写入了（第 5.1 节），只需要把错误回复挂在它下面 |
| 服务端不认前端的会话 ID（旧服务端） | 绑定到服务端返回的 ID：把乐观消息移到新 ID 下，跳转到新 ID。这时时间线会重建一次，只在旧服务端上发生 |
| 用户在创建期间切到别的标签页 | 待提交条目继续执行；绑定时只升级标签页，不跳转（沿用 `ownsDraft()` 的判断） |

`PendingSessionBanner` 不再需要，删除。

### 4.11 删除或简化的代码

- `submit.ts`：临时会话记录、`deferredRun` 两段式流程、`seeded` 和 `navigatedEarly` 分支、首条消息的乐观 busy
- `sync.tsx` 的 `discardProvisional`，以及 `discard` 中只为临时记录服务的部分
- `components/session/pending-session-view.tsx`
- `pages/session.tsx` 里 `optimisticSessionEntry` 等只为临时记录服务的判断

## 5. 后端设计

### 5.1 先写入用户消息，再启动智能体

`packages/opencode/src/agent-backend/channel.ts` 的 `prompt()`：在 `history.withLock` 内、`"Channel input was already admitted"` 检查之后：

1. 写入用户消息和它的 parts（把 `turnBody` 里现有的写入逻辑提取成 `persistUser(session, input)`）。
2. `status.set(busy, { activeUserMessageID: userID, queuedUserMessageIDs: [] })`；如果这个会话还没有可用的智能体进程，带上 `phase: "starting"`。
3. 执行 `ensure()` 启动智能体。
4. 启动完成：`status.set(busy, { activeUserMessageID })`，不带 `phase`。
5. `turnBody` 不再写入用户消息，只接收已写入的 `userID`。

其他要同步改的地方：
- `recordStartFailure`：用户消息已经写入，transcript projector 不能再写一次初始用户消息。
- 幂等：重复提交仍由现有的"消息已存在"检查拦截。
- CLI 通道（`channel.kind === "cli"`）的启动也有等待（`reserve`、`Flock`），同样改为先写入用户消息。

### 5.2 状态增加启动阶段

`packages/opencode/src/session/status.ts` 的 busy 分支增加：

```ts
phase: Schema.optional(Schema.Literals(["starting"]))
```

只有在智能体进程启动期间才带这个字段。前端的 `sessionActivity` 不受影响（它只看 `execution`）。

### 5.3 SDK

改动 schema 后，需要重新生成 `packages/sdk/js` 的类型（`bun run --cwd packages/sdk/js build`），前端的 `SessionStatus` 类型才会包含 `phase`。

### 5.4 标题规则（已实现）

标题规则已经实现（`agent-backend/acp-title.ts`），本次不改：首轮给智能体 5 秒发送生成的标题，回显只作临时标题，超时由 OpenCode 接管，接管后不再被覆盖。第 5.1 节把用户消息提前写入后，5 秒等待仍然从回合开始时算起（智能体就绪之后）。

## 6. 对原生会话的影响

原生会话走同一条前端流程，区别只有阶段：`creating → sending → waiting`，没有 `starting`。

- 首条消息仍然只渲染一次，预热保留，公式不跳动。
- 本机 `POST /session` 实测 31ms，"正在创建会话"几乎看不到；连远程服务端时会显示真实的等待时间。
- 原来提交时立即进入会话页，现在先在草稿页显示乐观消息，创建完成后再绑定。路由合并后，这次切换不会重新挂载组件。
- "新建工作树"选项原来单独显示提示条，现在并入 `creating-worktree` 阶段。

## 7. 风险与待验证

| 风险 | 验证方法 |
| --- | --- |
| 合并路由后，会话页里只在挂载时读取参数的逻辑不再执行 | 排查 `pages/session.tsx` 及其子组件里的 `onMount` 和非响应式读取；跑现有的草稿和会话切换测试 |
| 时间线在会话信息为空时有地方报错或读到 undefined | 草稿阶段挂载时间线的单元测试和逐帧记录 |
| 草稿阶段对未创建的会话 ID 发出服务端请求，导致乐观消息被清掉 | `creating()` 守卫，以及记录草稿阶段的网络请求 |
| 并行预热和创建引起时序问题（例如创建失败时消息还没插入） | `pending-session` 状态机的单元测试，覆盖两种完成顺序 |
| 后端改动写入顺序后，启动失败时出现重复的用户消息 | `test/session/channel.test.ts` 增加启动失败用例 |

## 8. 测试与验收

### 8.1 自动化测试

- 前端
  - `pending-session` 状态机：两种完成顺序、失败重试、编辑、切走标签页
  - `rows.ts` 状态文字计算：每个阶段以及阶段只前进不后退
  - 重写 `components/prompt-input/submit.test.ts` 中首条消息的用例
- 后端（`test/session/channel.test.ts`）
  - 首个 busy 事件就带 `activeUserMessageID`
  - 用户消息在智能体启动前写入：fixture 增加启动延迟环境变量，在延迟期间读取消息
  - 启动期间 busy 带 `phase: "starting"`，就绪后不带
  - 启动失败时只有一条用户消息，并带错误回复
- 桌面端：更新 `packages/desktop/scripts/test-new-session-submit.ts`

### 8.2 逐帧验收

把本次排查用的逐帧记录脚本整理到 `packages/desktop/scripts/first-message-frames.ts`：通过 CDP 每帧采样输入框工具栏文字、分叉按钮数量、状态文字、用户消息数量、标签页标题，同时记录网络请求。

用它跑三种情况，逐条对照第 3.3 节：
1. Kiro 首条消息（冷启动）
2. 原生会话首条消息，内容带 LaTeX 公式（额外检查消息气泡高度在各帧之间不变）
3. 选择"新建工作树"的首条消息

按 `AGENTS.md` 的要求，前端改动都要用 CDP 在 dev 应用里验证。

## 9. 实施顺序

1. **后端顺序和启动阶段**（第 5.1–5.3 节）。可以独立合入，合入后"发送中消失又出现"的问题就没有了。
2. **路由合并**（第 4.1 节），并排查参数读取。可以独立合入，合入后工具栏不再重建。
3. **提交流程和待提交条目**（第 4.2–4.5 节、第 4.10 节）。
4. **状态文字**（第 4.6 节）。
5. **工具栏延续和请求去重**（第 4.7 节），**标签页标题显示**（第 4.8 节）。
6. 删除旧代码（第 4.11 节），跑完第 8 节的全部验收。

## 10. 不在本次范围内

- 复用草稿页探测时启动的智能体进程，避免发送时再冷启动一次（实测冷启动约 1.8s）。
- 额度查询请求（`/agent-backend/quota`，实测 4.4s）的优化。

## 11. 待决定

1. 第 3.1 节的阶段文字是否满意，尤其是"等待回复"取代原来的"发送中"。
2. 第 4.8 节的标题显示规则是否同时用于原生会话。
3. CLI 通道（第 5.1 节最后一条）是否一起改。

## 附：已有的相关修复

- `packages/opencode/AGENTS.md` 的 "dev:desktop backend caveat" 已经过时：dev 应用的后端实际运行的是 `bun script/build-node.ts` 生成的 `packages/opencode/dist/node`，由 electron-vite 打包进主进程产物，不是预编译的二进制。后端改动需要重新执行 `bun run dev:desktop`。
