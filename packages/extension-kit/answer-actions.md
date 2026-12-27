# Web 扩展接口提案：回答操作与会话面板

状态：待实现。目标为 Web API v1 的可选增量。当前可用接口以 [Web SDK](./src/web.ts) 为准。

用户在一次回答下点击「提取公式」，插件处理这轮回答的正文，宿主展开会话侧栏并显示公式面板。再次计算时更新已有面板，用户可以同时查看不同轮次的结果。

首版面向支持会话侧栏的桌面和 Web 布局，沿用可信 Web 扩展模型。宿主负责操作入口、执行状态、标签和焦点，插件负责业务计算与面板组件。调用范围校验用于防止误操作；同页面运行的插件仍属于可信代码。

## 1. 声明与注册

清单片段（省略已有的包信息和 Web 入口）：

```json
{
  "activation": [],
  "contributes": {
    "answerActions": [{ "id": "extract-formulas", "title": "提取公式" }],
    "panels": [{ "id": "formulas", "title": "公式摘录" }]
  }
}
```

- `answerActions` 可选。每项使用已有 `ContributionID` 规则、非空 `title` 和可选的宿主图标名 `icon`。同一扩展内操作 ID 唯一，重复声明由清单校验拒绝。未知图标回退为文字。
- 宿主在复制操作旁提供入口，空间不足时放入更多菜单。按扩展 ID、清单内顺序稳定排列，以标题提供可访问名称，同名时附加扩展名。
- 清单决定可见性。渲染和滚动只读取声明，禁止逐轮调用插件谓词。首次点击隐式按需激活，等待激活完成后重新查找处理函数；已激活则直接调用。并发点击共享激活过程。
- `register` 只能注册本扩展已声明的 ID，重复注册或未声明时同步抛错。释放注册时撤下该操作并取消对应调用。重新激活时按新一代注册表处理。

## 2. Web SDK 增量

以下类型描述拟加入 [Web SDK](./src/web.ts) 的成员；保留 `ExtensionContext.panels.register` 和现有 `PanelProps` 成员。

```ts
type AnswerAction = {
  id: string
  run(input: AnswerInvocation): void | Promise<void>
}

type AnswerInvocation = {
  readonly directory: string
  readonly sessionID: string
  readonly turnID: string
  readonly text: string
  readonly signal: AbortSignal
  readonly panels: {
    open(id: string, options: { key: string; state?: Record<string, string> }): Promise<void>
  }
}

type ExtensionContextAdditions = {
  readonly answerActions?: { register(action: AnswerAction): Disposable }
}

type PanelPropsAdditions = {
  readonly key?: Accessor<string | undefined>
}
```

示例：在 `activate(ctx)` 中注册。`FormulaPanel` 和 `extractFormulas` 由扩展实现，后者是扩展自己的 RPC 方法。示例沿用宿主管理的激活生命周期。

```ts
ctx.panels.register({ id: "formulas", component: FormulaPanel })
ctx.answerActions?.register({
  id: "extract-formulas",
  async run({ sessionID, turnID, text, directory, signal, panels }) {
    const result = await ctx.rpc.call<{ id: string }>(
      "extractFormulas",
      { sessionID, turnID, text },
      { directory, signal },
    )
    await panels.open("formulas", { key: turnID, state: { resultID: result.id } })
  },
})
```

### 回答与点击快照

`turnID` 是发起该轮的用户消息 ID。一次回答可以包含多条助手消息，因此首版只提供轮次标识。宿主仅对已成功结束且有可复制正文的轮次展示入口；流式输出、等待工具、中断、失败和空回答均排除。复制按钮可见仅是必要条件。

点击时、等待激活之前，按 [assistantCopySummary](../app/src/pages/session/timeline/model.ts) 获取正文快照：按顺序拼接非空助手文本片段，片段间两个换行，保留原文。工具结果、推理、用户输入和其他轮次不随调用传递。宿主日志只记录定位信息和错误类别，避开正文及面板数据。

### 执行与取消

1. 点击时捕获服务器、工作区、会话、轮次、扩展加载代次及操作 ID。以该组信息去重，先标记忙碌再激活。执行中同一入口禁用；结束后允许重试。不同轮次可以并发。
2. 宿主管理执行记录，滚出可视区或时间线组件重建时继续运行。切换服务器、工作区、会话，原回答被移除或重新生成，或扩展停用、重载时，立即撤销调用并中止 `signal`。切走再切回也不能恢复旧调用。
3. `panels.open` 只在本次 `run` 有效期内可用，插件应等待它完成。每次提交 UI 状态前宿主重新核对调用和扩展代次。即使 RPC 忽略取消并返回，也不能更新标签、状态或焦点。取消不保证后端已发生的副作用回滚。
4. `run` 返回或抛错后使调用句柄失效，按调用实例清理忙碌标记，防止旧请求清除新请求的状态。

## 3. 面板身份、状态与失败处理

| 内容 | 约定 |
| --- | --- |
| 实例身份 | 服务器、工作区、会话、扩展 ID、面板 ID、非空 `key` 的组合。前四项由宿主注入。插件只传本地面板 ID 和稳定的实例键。 |
| 标签地址 | 复用 [标签编码器](../app/src/extensions/panel-tab.ts)，新标签形如 `ext://example/formulas?key=turn1`。只编码身份，不把 `state` 写入地址。外层会话存储负责隔离同名标签。 |
| 创建与复用 | 首次打开先初始化状态再挂载；再次打开浅合并 `state`，同名字段覆盖，省略则保持。展开侧栏并选中目标标签。完成这些宿主操作后 Promise 兑现，无需等待插件加载业务数据。 |
| 状态作用域 | [面板状态表](../app/src/extensions/panel-registry.ts) 的读写、关闭和清理均按完整实例身份定位。面板 `setState` 与 `open` 更新同一份响应式状态。关闭释放该实例；停用清理该扩展所有实例。 |
| 恢复 | `props.key?.()` 返回实例键。状态仅存内存，刷新后若标签恢复，插件用工作区、会话与键重新查询结果；查不到时提示重新提取。键可能被持久化，只放非敏感标识。 |

`open` 先校验调用有效性，再检查归属、参数和布局。失败时保持原标签和焦点。以下为 Promise 拒绝值的 `Error.name`：

| 名称 | 触发条件 | 宿主表现 |
| --- | --- | --- |
| `AbortError` | 调用已取消、失效或来源已变化 | 静默丢弃 |
| `InvalidPanelError` | 面板未声明、未注册、属于其他扩展或参数非法 | 提示插件配置错误 |
| `PanelUnavailableError` | 调用期间布局变为无法展示侧栏 | 提示切换到支持侧栏的布局 |

首次进入不支持侧栏的布局时隐藏首版入口。激活失败、激活完成后缺少处理函数或 `run` 抛出未处理异常时，宿主结束忙碌状态并提示一次，保留重试能力。面板组件异常由面板级错误边界处理，用户仍可关闭标签。

## 4. 兼容与实现边界

- 保留 API 版本 1 和现有激活事件枚举。新宿主接受旧清单；旧 Web 宿主通过 `ctx.answerActions?.register` 跳过新增能力。旧后端可能过滤或拒绝未知清单字段，发布前须验证清单解析与传输；拒绝时提供去掉新增字段的兼容包。仅做前端特性检测无法解决清单解析失败。
- 旧标签继续按原地址解析初始状态，保留其原有身份；新 `open` 仅复用规范地址，避免合并多个历史标签。
- 同步更新 [后端清单结构](../opencode/src/extension/schema.ts)、[清单校验](../opencode/src/extension/manifest.ts)、[前端上下文](../app/src/extensions/context.ts) 与 SDK，并以契约测试检查传输和类型一致性。
- [应用时间线](../app/src/pages/session/timeline/message-timeline.tsx) 提供可选操作区域，透传给 [通用消息组件](../ui/src/components/message-part.tsx)。通用 UI 包保持独立，扩展注册、激活与导航由应用层处理。

## 5. 首版验收清单

- [ ] 多助手消息、多个工具的一轮只有一个操作入口，实际收到的文本与复制内容逐字相同。流式、中断、错误和空轮次无入口。
- [ ] 200 轮历史滚动不触发插件激活。首次连点只激活一次、执行一次；失败后可以重试。滚出视口再返回仍能看到执行状态。
- [ ] 折叠侧栏时打开面板可见。结果从 R1 更新到 R2 时同一标签保持挂载；不同轮次各自打开。刷新恢复键，缺失结果可重新提取。
- [ ] 两个会话使用相同键时状态隔离，关闭其中一个保留另一个。切走再切回、切换服务器、停用后重启插件，迟到的旧结果均无法抢焦点或覆盖新结果。
- [ ] 未声明注册、跨扩展打开、失效句柄和不支持的布局均按约定失败，原会话仍可操作。停用后入口及对应内存状态清除。
- [ ] 覆盖旧清单与新宿主、新清单与旧宿主、旧标签恢复三组兼容场景。使用开发版 Electron 的 CDP 验证交互，并用自动化测试覆盖解析、去重与取消。

## 6. 后续接口（本版仅记录约束）

**输入框操作与草稿插入**：由编辑器保存目标草稿、版本及选区。用户确认插入时校验版本，发生冲突则提示重新选择。保留附件，单次撤销和重做，避免自动发送和误触发补全；输入法组字、Shell 模式或编辑器不可用时拒绝写入。

**代码块预览**：只处理已完成片段中的闭合围栏，保留源码、复制和折叠。单独评审同语言多插件冲突、增量渲染、虚拟滚动、组件销毁和异常回退，再确定公开类型。
