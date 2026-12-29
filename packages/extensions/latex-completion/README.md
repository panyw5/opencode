# TexFlow LaTeX 补全（`panyw5.latex-completion`）

在 OpenCode 的**会话输入框**和**提示词编辑器**中，为 Markdown 数学区内的 LaTeX 命令提供候选菜单。设计与词表移植自思源笔记插件 TexFlow（MIT），词表来源 [panyw5/TexFlow](https://github.com/panyw5/TexFlow)。

## 行为

- 只在数学区内触发：`$...$`、`$$...$$`、`\(...\)`、`\[...\]`；代码块、行内代码和 `\$` 不触发。
- 输入 `\fr`、`\begin{pm`、`\bigg` 等弹出候选；支持片段与子序列匹配（`\cal`、`\mcl` → `\mathcal`），精确与前缀匹配优先。
- 方向键选择，`Enter`/`Tab`/点击确认，`Esc` 关闭菜单。
- 模板参数留空：`Tab` 跳到下一个参数，`Shift+Tab` 返回，最后一个参数后再按 `Tab` 跳到模板末尾，`Esc` 退出参数导航。
- 行内数学（`$...$`、`\(...\)`）不提供 `equation`/`align` 环境。
- 说明文字随界面语言（中文界面显示中文）。

菜单 UI、键盘导航和参数跳转由宿主的 `contributes.completions` 贡献点实现（见 [extension-kit README](../../extension-kit/README.md) "输入补全"节），本扩展只实现匹配逻辑：

```
src/latex.ts     # TexFlow 词表、排序、completionAt / completionEdit（移植）
src/math.ts      # 数学区检测 mathRegionAt
src/provider.ts  # 把数学区内的匹配结果映射为宿主补全结果
src/web.ts       # context.completions.register
```

## 构建与调试

```bash
bun run --cwd packages/extensions/latex-completion build
bun run --cwd packages/opencode src/index.ts extension link "$PWD/packages/extensions/latex-completion"
```

## 测试

```bash
bun run --cwd packages/extensions/latex-completion typecheck
bun run --cwd packages/extensions/latex-completion test
```
