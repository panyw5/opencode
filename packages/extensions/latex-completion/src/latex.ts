// Ported from the TexFlow SiYuan plugin (MIT), vocabulary from panyw5/TexFlow.
// https://github.com/panyw5/TexFlow/blob/27a35a7db4672067781167f2ac039130f886be9c/src/renderer/data/latex-commands.ts

export type Command = { name: string; zh: string; en: string; template: string; example: string }

const WORD = /[a-zA-Z]/
const PAIRS = new Map<string, string>([
  ["{", "}"],
  ["[", "]"],
  ["(", ")"],
])
// «...» 标记空的参数停靠点，标记内的示例值只用于候选说明。
const twoRows = "  {«a»}\\\\\n  {«b»}"
const COMMAND_ALIASES = new Map<string, string>([
  ["quadd", "qquad"],
  ["widetilte", "widetilde"],
])
const DELIMITERS: string[][] = [
  ["(", "(", ")", "圆括号", "parentheses"],
  ["[", "[", "]", "方括号", "square brackets"],
  ["{", "\\{", "\\}", "花括号", "braces"],
  ["\\langle", "\\langle", "\\rangle", "尖括号", "angle brackets"],
  ["\\lvert", "\\lvert", "\\rvert", "单竖线", "vertical bars"],
  ["\\lVert", "\\lVert", "\\rVert", "双竖线", "double vertical bars"],
  ["\\lfloor", "\\lfloor", "\\rfloor", "下取整括号", "floor brackets"],
  ["\\lceil", "\\lceil", "\\rceil", "上取整括号", "ceiling brackets"],
]
const DELIMITER_INPUT = /^(left|big|Big|bigg|Bigg)([([{]|\\[a-zA-Z]*)$/
const ROWS: string[][] = [
  ["frac", "分式", "Fraction", "frac{«»}{«»}", "\\frac{1}{2}"],
  ["dfrac", "显示样式分式", "Display-style fraction", "dfrac{«»}{«»}", "\\dfrac{1}{2}"],
  ["tfrac", "文本样式分式", "Text-style fraction", "tfrac{«»}{«»}", "\\tfrac{1}{2}"],
  ["sqrt", "平方根", "Square root", "sqrt{«»}", "\\sqrt{x}"],
  ["sum", "求和", "Summation", "sum_{«i=1»}^{«n»} «x_i»"],
  ["int", "定积分", "Definite integral", "int_{«0»}^{«1»} «f(x)»\\,d«x»"],
  ["prod", "连乘", "Product", "prod_{«i=1»}^{«n»} «a_i»"],
  ["lim", "极限", "Limit", "lim_{«x \\to 0»}"],
  ["sup", "上确界", "Supremum", "sup_{«x \\in S»}"],
  ["inf", "下确界", "Infimum", "inf_{«x \\in S»}"],
  ["max", "最大值", "Maximum", "max_{«x \\in S»}"],
  ["min", "最小值", "Minimum", "min_{«x \\in S»}"],
  ["det", "行列式", "Determinant", "det(«A»)"],
  ["dim", "维数", "Dimension", "dim(«V»)"],
  ["sin", "正弦", "Sine", "sin(«x»)"],
  ["cos", "余弦", "Cosine", "cos(«x»)"],
  ["tan", "正切", "Tangent", "tan(«x»)"],
  ["log", "对数", "Logarithm", "log(«x»)"],
  ["ln", "自然对数", "Natural logarithm", "ln(«x»)"],
  ["exp", "指数函数", "Exponential", "exp(«x»)"],
  ["partial", "偏导数 ∂", "Partial derivative ∂", "partial «f»"],
  ["nabla", "向量微分算子 ∇", "Nabla ∇", "nabla «f»"],
  ["begin", "环境起始", "Start an environment", "begin{«»}"],
  ["end", "环境结束", "End an environment", "end{«»}"],
  ...[
    ["equation", "单条公式", "Equation", "  {«E = mc^2»}"],
    ["align", "多行等式对齐", "Aligned equations"],
    ["aligned", "可嵌入的对齐公式", "Embedded alignment"],
    ["matrix", "无括号矩阵", "Matrix"],
    ["pmatrix", "圆括号矩阵", "Parenthesized matrix"],
    ["bmatrix", "方括号矩阵", "Square-bracketed matrix"],
    ["vmatrix", "单竖线矩阵", "Single-bar matrix"],
    ["Vmatrix", "双竖线矩阵", "Double-bar matrix"],
    ["cases", "分段函数", "Piecewise function"],
  ].map(([env, zh, en, body = twoRows]) => [`begin{${env}}`, zh, en, `begin{${env}}\n${body}\n\\end{${env}}`]),
  ...[
    ["text", "公式中的文字", "Text in math mode", "text"],
    ["textbf", "粗体文字", "Bold text", "text"],
    ["textit", "斜体文字", "Italic text", "text"],
    ["mathbb", "黑板粗体", "Blackboard bold", "R"],
    ["mathbf", "数学粗体", "Bold math", "x"],
    ["mathscr", "手写体", "Script", "L"],
    ["mathcal", "花体", "Calligraphic", "A"],
    ["mathrm", "罗马正体", "Upright Roman", "d"],
    ["mathit", "数学斜体", "Math italic", "x"],
    ["mathfrak", "哥特体", "Fraktur", "g"],
    ["mathsf", "无衬线体", "Sans serif", "X"],
    ["mathtt", "等宽体", "Typewriter", "X"],
    ["operatorname", "自定义运算符名称", "Named operator", "rank"],
    ["overline", "上横线", "Overline", "AB"],
    ["underline", "下横线", "Underline", "x"],
    ["vec", "向量箭头", "Vector arrow", "v"],
    ["hat", "帽形重音", "Hat accent", "x"],
    ["bar", "短横线", "Bar accent", "x"],
    ["boxed", "方框", "Box", "x"],
  ].map(([name, zh, en, arg]) => [name, zh, en, `${name}{«${arg}»}`]),
  ...[
    ["widehat", "宽帽号", "Wide hat"],
    ["widetilde", "宽波浪号", "Wide tilde"],
    ["widecheck", "宽倒帽号", "Wide check"],
    ["tilde", "波浪号", "Tilde"],
    ["check", "倒帽号", "Check accent"],
    ["breve", "短音符", "Breve"],
    ["acute", "锐音符", "Acute accent"],
    ["grave", "重音符", "Grave accent"],
    ["dot", "上单点", "Dot above"],
    ["ddot", "上双点", "Two dots above"],
    ["dddot", "上三点", "Three dots above"],
    ["ddddot", "上四点", "Four dots above"],
    ["mathring", "上圆圈", "Ring above"],
    ["overbrace", "上花括号", "Overbrace"],
    ["underbrace", "下花括号", "Underbrace"],
    ["overgroup", "上弧线", "Overgroup"],
    ["undergroup", "下弧线", "Undergroup"],
    ["overrightarrow", "上方右箭头", "Right arrow above"],
    ["overleftarrow", "上方左箭头", "Left arrow above"],
    ["overleftrightarrow", "上方双向箭头", "Double-ended arrow above"],
    ["underrightarrow", "下方右箭头", "Right arrow below"],
    ["underleftarrow", "下方左箭头", "Left arrow below"],
    ["underleftrightarrow", "下方双向箭头", "Double-ended arrow below"],
    ["overleftharpoon", "上方左半箭头", "Left harpoon above"],
    ["overrightharpoon", "上方右半箭头", "Right harpoon above"],
    ["overlinesegment", "上方线段", "Line segment above"],
    ["underlinesegment", "下方线段", "Line segment below"],
    ["cancel", "斜线消去", "Cancel"],
    ["bcancel", "反斜线消去", "Backslash cancellation"],
    ["xcancel", "交叉线消去", "Cross out"],
  ].map(([name, zh, en]) => [name, zh, en, `${name}{«»}`]),
  ["overset", "上方标注", "Annotation above", "overset{«»}{«»}"],
  ["underset", "下方标注", "Annotation below", "underset{«»}{«»}"],
  ["stackrel", "关系符上方标注", "Annotation above relation", "stackrel{«»}{«»}"],
  ...["left", "big", "Big", "bigg", "Bigg"].flatMap((size) =>
    DELIMITERS.map(([key, open, close, zh, en]) => [
      size + key,
      size === "left" ? `自动伸缩${zh}` : `成对${zh}`,
      `${size === "left" ? "Scalable" : "Sized"} ${en}`,
      `${size}${open}${WORD.test(open.at(-1) ?? "") ? " " : ""}«»\\${size === "left" ? "right" : size}${close}`,
    ]),
  ),
  ["right", "自动伸缩右定界符", "Scalable right delimiter", "right)"],
  ["quad", "间距（1 em）", "Space (1 em)"],
  ["qquad", "间距（2 em）", "Space (2 em)"],
  ["coloneqq", "定义为 ≔", "Defined as ≔"],
  ["eqqcolon", "反向定义 ≕", "Reverse definition ≕"],
  ["simeq", "近似等于 ≃", "Asymptotically equal ≃"],
  ["cong", "全等 ≅", "Congruent ≅"],
  ["propto", "成比例 ∝", "Proportional to ∝"],
  ["ll", "远小于 ≪", "Much less than ≪"],
  ["gg", "远大于 ≫", "Much greater than ≫"],
  ["land", "逻辑与 ∧", "Logical and ∧"],
  ["lor", "逻辑或 ∨", "Logical or ∨"],
  ["neg", "逻辑非 ¬", "Logical not ¬"],
  ["nexists", "不存在 ∄", "Does not exist ∄"],
  ["vdash", "可推出 ⊢", "Provable ⊢"],
  ["models", "语义蕴涵 ⊨", "Entails ⊨"],
  ["supset", "真超集 ⊃", "Proper superset ⊃"],
  ["supseteq", "超集或相等 ⊇", "Superset or equal ⊇"],
  ...[
    ["langle", "左尖括号 ⟨", "Left angle bracket ⟨"],
    ["rangle", "右尖括号 ⟩", "Right angle bracket ⟩"],
    ["lbrace", "左花括号 {", "Left brace {"],
    ["rbrace", "右花括号 }", "Right brace }"],
    ["lfloor", "左下取整括号 ⌊", "Left floor bracket ⌊"],
    ["rfloor", "右下取整括号 ⌋", "Right floor bracket ⌋"],
    ["lceil", "左上取整括号 ⌈", "Left ceiling bracket ⌈"],
    ["rceil", "右上取整括号 ⌉", "Right ceiling bracket ⌉"],
    ["lvert", "左单竖线", "Left vertical bar"],
    ["rvert", "右单竖线", "Right vertical bar"],
    ["Vert", "双竖线", "Double vertical bar"],
    ["lVert", "左双竖线", "Left double vertical bar"],
    ["rVert", "右双竖线", "Right double vertical bar"],
  ],
  ...Object.entries({
    cdot: "·",
    times: "×",
    div: "÷",
    pm: "±",
    mp: "∓",
    cup: "∪",
    cap: "∩",
    infty: "∞",
    emptyset: "∅",
    in: "∈",
    notin: "∉",
    subset: "⊂",
    subseteq: "⊆",
    equiv: "≡",
    approx: "≈",
    sim: "∼",
    neq: "≠",
    leq: "≤",
    geq: "≥",
    to: "→",
    rightarrow: "→",
    leftarrow: "←",
    leftrightarrow: "↔",
    Rightarrow: "⇒",
    Leftrightarrow: "⇔",
    mapsto: "↦",
    gets: "←",
    iff: "⟺",
    implies: "⟹",
    forall: "∀",
    exists: "∃",
    ldots: "…",
    cdots: "⋯",
    dots: "…",
    vert: "|",
    mid: "∣",
    iint: "∬",
    oint: "∮",
  }).map(([name, symbol]) => [name, `数学符号 ${symbol}`, `Math symbol ${symbol}`]),
  ...Object.entries({
    alpha: "α",
    beta: "β",
    gamma: "γ",
    delta: "δ",
    epsilon: "ϵ",
    varepsilon: "ε",
    zeta: "ζ",
    eta: "η",
    theta: "θ",
    vartheta: "ϑ",
    iota: "ι",
    kappa: "κ",
    lambda: "λ",
    mu: "μ",
    nu: "ν",
    xi: "ξ",
    pi: "π",
    rho: "ρ",
    sigma: "σ",
    tau: "τ",
    phi: "ϕ",
    varphi: "φ",
    chi: "χ",
    psi: "ψ",
    omega: "ω",
    Gamma: "Γ",
    Delta: "Δ",
    Theta: "Θ",
    Lambda: "Λ",
    Xi: "Ξ",
    Pi: "Π",
    Sigma: "Σ",
    Phi: "Φ",
    Psi: "Ψ",
    Omega: "Ω",
  }).map(([name, symbol]) => [name, `希腊字母 ${symbol}`, `Greek letter ${symbol}`]),
]

export const COMMANDS: Command[] = ROWS.map(([name, zh, en, template = name, example]) => ({
  name,
  zh,
  en,
  template: "\\" + template,
  example: example || "\\" + template.replace(/[«»]/g, ""),
}))

export function escapedAt(text: string, at: number) {
  let previous = at
  while (previous > 0 && text[previous - 1] === "\\") previous--
  return (at - previous) % 2 === 1
}

export function inComment(text: string, at: number) {
  for (let i = text.lastIndexOf("\n", at - 1) + 1; i < at; i++) {
    if (text[i] === "%" && !escapedAt(text, i)) return true
  }
  return false
}

function completionRank(name: string, query: string) {
  if (name === query) return query === "begin" ? 2 : 0
  if (name.startsWith(query)) return 1
  const environment = /^begin\{([a-zA-Z]+)\}$/.exec(name)
  if (environment && query.startsWith("begin{")) query = query.slice(6)
  if (!/^[a-zA-Z]{2,}$/.test(query) || (!environment && !/^[a-zA-Z]+$/.test(name))) return Infinity
  const command = (environment?.[1] ?? name).toLowerCase()
  const needle = query.toLowerCase()
  if (environment && command.startsWith(needle)) return 2
  if (command.includes(needle)) return 3
  if (needle.length < 3) return Infinity
  let next = 0
  for (const letter of command) {
    if (letter === needle[next] && ++next === needle.length) return 4
  }
  return Infinity
}

export type Completion = { start: number; end: number; matches: Command[] }

export type CompletionEdit = {
  start: number
  end: number
  text: string
  caret: number
  selectionEnd: number
  stops: Array<{ start: number; end: number }>
  exit: number
}

export function completionAt(text: string, start: number, end: number, inline = false): Completion | null {
  if (start !== end || inComment(text, start)) return null
  const match = /\\(begin\{[a-zA-Z]*|(?:left|big|Big|bigg|Bigg)(?:[([{]|\\[a-zA-Z]*)|[a-zA-Z]*)$/.exec(
    text.slice(0, start),
  )
  if (!match || match.index + match[0].length !== start || escapedAt(text, match.index)) return null
  const prefix = COMMAND_ALIASES.get(match[1]) ?? match[1]
  let stop = end
  const environment = prefix.startsWith("begin{")
  if (!DELIMITER_INPUT.test(prefix) || /\\[a-zA-Z]*$/.test(prefix)) {
    while (stop < text.length && WORD.test(text[stop])) stop++
  }
  if (environment && text[stop] === "}") stop++
  const limit = prefix.startsWith("beg") ? 12 : 8
  const matches = COMMANDS.filter(({ name }) => !(inline && (name === "begin{align}" || name === "begin{equation}")))
    .map((command) => ({ command, rank: completionRank(command.name, prefix) }))
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(({ command }) => command)
  return matches.length ? { start: match.index, end: stop, matches } : null
}

export function completionEdit(
  text: string,
  completion: { start: number; end: number },
  command: Command,
): CompletionEdit | null {
  let { template } = command
  let end = completion.end
  const suffix = text.slice(end)
  const environment = /^begin\{([a-zA-Z]+)\}$/.exec(command.name)
  const delimiter = DELIMITER_INPUT.exec(command.name)
  if (environment) {
    const existing = /^\{([a-zA-Z]*)\}/.exec(suffix)
    if (existing) end += existing[0].length
    const previous = existing?.[1] || /^\\begin\{([a-zA-Z]+)\}$/.exec(text.slice(completion.start, end))?.[1]
    // 已有环境时维持 begin/end 一致，也不重复插入环境内容。
    if (previous && text.slice(end).includes(`\\end{${previous}}`)) return null
  } else if (/^[{[(^_]/.test(suffix) && /^[a-zA-Z]+$/.test(command.name)) {
    template = "\\" + command.name
  } else if (delimiter) {
    const typed = DELIMITER_INPUT.exec(text.slice(completion.start + 1, end))
    const [key, , close] = DELIMITERS.find(([key]) => key === delimiter[2])!
    const closing = `\\${delimiter[1] === "left" ? "right" : delimiter[1]}${close}`
    if (suffix.trimStart().startsWith(closing)) return null
    if (typed && PAIRS.has(typed[2]) && suffix.startsWith(PAIRS.get(typed[2])!)) end++
    else if (!typed && PAIRS.has(key) && suffix.startsWith(key + PAIRS.get(key))) end += 2
    else if (/^[{[(]/.test(suffix) || (!typed && suffix.startsWith("\\"))) return null
  }
  const stops: Array<{ start: number; end: number }> = []
  let inserted = ""
  let offset = 0
  for (const match of template.matchAll(/«([^»]*)»/g)) {
    inserted += template.slice(offset, match.index)
    const start = completion.start + inserted.length
    stops.push({ start, end: start })
    offset = match.index + match[0].length
  }
  inserted += template.slice(offset)
  const exit = completion.start + inserted.length
  return {
    start: completion.start,
    end,
    text: inserted,
    caret: stops[0]?.start ?? exit,
    selectionEnd: stops[0]?.end ?? exit,
    stops,
    exit,
  }
}
