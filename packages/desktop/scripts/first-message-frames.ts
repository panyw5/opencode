import { strict as assert } from "node:assert"
import { withCdp } from "./cdp"
// Per-frame acceptance recorder for a new session's first message
// (docs/acp-first-message-flow.md §3.3 / §8.2). Opens a new draft, optionally
// picks an external agent, submits, and samples every animation frame:
// composer toolbar text, fork buttons, the status line under the user
// message, user-message count and DOM identity, the active tab title, and
// the network requests the renderer issued.
//
// Usage: bun packages/desktop/scripts/first-message-frames.ts [--channel kiro] [--math] [--keep] [--tail ms]
//   --channel <id>  external agent channel to select on the draft (default: native OpenCode)
//   --math          send a LaTeX prompt and check the bubble height stays constant
//   --keep          keep the created session (default: abort and archive it)
const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const option = (name: string) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const channel = option("--channel")
const math = flag("--math")
const keep = flag("--keep")
// How long to keep sampling after the reply starts (covers the end of the turn).
const tail = Number(option("--tail") ?? 1500)
const log = (text: string) => console.log(`[first-message-frames] ${text}`)
const text = math
  ? ["$$\\begin{equation}", "\\prod_{a = 1}^{r + 1} (x_{s_a} + r + 1 - a) = 0", "\\end{equation}$$", "这个方程的解是什么？只回答一句话"].join("\n")
  : `只回复“好”一个字 ${Date.now()}`

type Frame = {
  t: number
  route: string | null
  toolbar: string
  forkMsg: number
  forkIcons: number
  status: string[]
  thinking: string[]
  users: number
  bubble: number | null
  bubbleH: number | null
  assistant: boolean
  tab: string | null
  banner: string | null
}

await withCdp(async (cdp, target) => {
  assert.match(target.url, /localhost:5199|oc:\/\//)
  await cdp.call("Runtime.enable")
  const wait = async (label: string, expression: string, timeout = 30_000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (await cdp.evaluate<boolean>(expression)) return
      await Bun.sleep(50)
    }
    throw new Error(`Timed out: ${label}`)
  }
  const connection = await cdp.evaluate<{ url: string; username: string; password: string }>(
    "window.api.awaitInitialization(() => {}).then(s=>({url:s.url,username:s.username,password:s.password}))",
  )
  const request = async (path: string, directory: string, method = "GET", body?: unknown): Promise<any> => {
    const response = await fetch(connection.url + path, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${connection.username}:${connection.password}`).toString("base64")}`,
        "Content-Type": "application/json",
        "x-opencode-directory": encodeURIComponent(directory),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return response.status === 204 ? undefined : response.json().catch(() => undefined)
  }
  let created: { id: string; directory: string } | undefined
  try {
    await cdp.evaluate(`(() => {
      const state = window.__fmf = { originalFetch: window.fetch, originalDebug: console.debug, logs: [], requests: [], frames: [], active: false };
      console.debug = (...a) => { const line = a.map(String).join(' '); if (state.active) state.logs.push(Math.round(performance.now() - (state.started ?? 0)) + 'ms ' + line); state.originalDebug(...a) };
      window.fetch = async (...a) => {
        const input = a[0];
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const method = (a[1]?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const t = Math.round(performance.now() - (state.started ?? 0));
        const response = await state.originalFetch.apply(window, a);
        if (state.active && url.pathname !== '/global/event' && !url.pathname.endsWith('/event'))
          state.requests.push({ t, end: Math.round(performance.now() - state.started), method, path: url.pathname, status: response.status });
        if (state.active && method === 'POST' && url.pathname === '/session' && response.ok)
          state.created = await response.clone().json().then(s => ({ id: s.id, directory: s.directory })).catch(() => undefined);
        return response;
      };
      return true;
    })()`)
    await cdp.evaluate(`document.querySelector('[data-action="session-new-button"]').click()`)
    await wait(
      "new draft composer",
      `!!document.querySelector('[data-prompt-kind="main"]') && !document.querySelector('[data-component="session-page"]')?.getAttribute('data-session-id')`,
    )
    if (channel) {
      await cdp.evaluate(
        `document.querySelector('[data-prompt-kind="main"] [data-slot="prompt-channel-item"][data-channel-id="${channel}"]').click()`,
      )
      await wait(
        `channel ${channel} selected`,
        `document.querySelector('[data-prompt-kind="main"] [data-slot="prompt-channel-item"][data-channel-id="${channel}"]')?.getAttribute('aria-pressed') === 'true'`,
      )
      // Let the draft's channel probe fill the model selector, as a user would see it.
      await Bun.sleep(2500)
    }
    await cdp.evaluate(`(() => {
      const editor = document.querySelector('[data-prompt-kind="main"] [contenteditable="true"]');
      if (!editor) throw Error('editable composer missing'); editor.focus(); return true;
    })()`)
    await cdp.call("Input.insertText", { text })
    await wait("prompt ready", `!document.querySelector('[data-action="prompt-submit"]').disabled`)
    const toolbarBefore = await cdp.evaluate<string>(`(() => {
      const root = document.querySelector('[data-prompt-kind="main"]');
      return [...root.querySelectorAll('[data-component="button"], [data-component="select"] button')].map(e => e.textContent.trim()).filter(Boolean).join(' | ');
    })()`)
    log(`toolbar before submit: ${toolbarBefore}`)
    await cdp.evaluate(`(() => {
      const state = window.__fmf;
      let nextID = 1;
      state.started = performance.now(); state.active = true; state.sampling = true;
      const sample = () => {
        if (!state.sampling) return;
        const page = document.querySelector('[data-component="session-page"]');
        const root = document.querySelector('[data-prompt-kind="main"]');
        const toolbar = root ? [...root.querySelectorAll('[data-component="button"], [data-component="select"] button')].map(e => e.textContent.trim()).filter(Boolean).join(' | ') : '';
        // Keep-alive hosts other sessions' timelines (hidden); sample only the active slot.
        const slot = document.querySelector('[data-slot="timeline-keepalive-slot"][data-slot-active="true"]');
        const visible = (el) => !el.closest('[data-slot="timeline-keepalive-slot"]') || el.closest('[data-slot="timeline-keepalive-slot"]') === slot;
        const users = [...(slot?.querySelectorAll('[data-component="user-message"]') ?? [])];
        const first = users[0];
        if (first && !first.__fmfID) first.__fmfID = nextID++;
        const tab = document.querySelector('[data-component="session-tab"][data-active="true"]');
        const banner = document.querySelector('[data-component="pending-session"]');
        state.frames.push({
          t: Math.round(performance.now() - state.started),
          route: page?.dataset.sessionId ?? null,
          toolbar,
          forkMsg: [...(page?.querySelectorAll('[aria-label="分叉到新会话"]') ?? [])].filter(visible).length,
          forkIcons: [...(page?.querySelectorAll('[data-component="icon"][data-icon-name="fork"]') ?? [])].filter(visible).length,
          status: [...(slot?.querySelectorAll('[data-slot="user-message-sending"]') ?? [])].map(e => e.textContent.trim()),
          thinking: [...(slot?.querySelectorAll('[data-slot="session-turn-thinking"]') ?? [])].map(e => e.textContent.trim().slice(0, 30)),
          users: users.length,
          bubble: first?.__fmfID ?? null,
          bubbleH: first ? Math.round(first.querySelector('[data-slot="user-message-text"]')?.getBoundingClientRect().height ?? -1) : null,
          assistant: !!slot?.querySelector('[data-component="text-part"], [data-component="reasoning-part"]'),
          tab: tab?.textContent.trim().slice(0, 60) ?? null,
          banner: banner ? banner.textContent.trim().slice(0, 40) : null,
        });
        requestAnimationFrame(sample);
      };
      document.querySelector('[data-action="prompt-submit"]').click();
      requestAnimationFrame(sample);
      return true;
    })()`)
    await wait("session created", `!!window.__fmf.created`, 30_000)
    created = await cdp.evaluate<{ id: string; directory: string }>(`window.__fmf.created`)
    log(`created session=${created.id} directory=${created.directory}`)
    await wait("assistant content", `window.__fmf.frames.some(f => f.assistant)`, 90_000)
    await Bun.sleep(tail)
    const result = await cdp.evaluate<{ frames: Frame[]; requests: any[]; logs: string[] }>(`(() => {
      const state = window.__fmf; state.sampling = false;
      return { frames: state.frames, requests: state.requests, logs: state.logs };
    })()`)
    await Bun.write("/tmp/first-message-frames.json", JSON.stringify(result, null, 2))
    const frames = result.frames
    log(`recorded ${frames.length} frames → /tmp/first-message-frames.json`)

    // Compact timeline: one line per visible change.
    let last = ""
    for (const frame of frames) {
      const key = JSON.stringify([
        frame.route ? "session" : "draft",
        frame.toolbar,
        frame.forkMsg,
        frame.forkIcons,
        frame.status,
        frame.thinking,
        frame.users,
        frame.bubble,
        frame.assistant,
        frame.tab,
        frame.banner,
      ])
      if (key === last) continue
      last = key
      log(
        `+${frame.t}ms route=${frame.route ? "session" : "draft"} users=${frame.users} bubble=${frame.bubble} status=${JSON.stringify(frame.status)} thinking=${JSON.stringify(frame.thinking)} fork=${frame.forkMsg}/${frame.forkIcons} assistant=${frame.assistant} tab=${JSON.stringify(frame.tab)} banner=${JSON.stringify(frame.banner)} toolbar=${JSON.stringify(frame.toolbar)}`,
      )
    }
    for (const item of result.requests) log(`net +${item.t}..${item.end}ms ${item.method} ${item.path} ${item.status}`)

    // §3.3 acceptance checks.
    const failures: string[] = []
    const check = (ok: boolean, label: string) => {
      log(`${ok ? "PASS" : "FAIL"} ${label}`)
      if (!ok) failures.push(label)
    }
    if (channel) {
      check(
        frames.every((frame) => !/\bbuild\b|openai\s*\//i.test(frame.toolbar)),
        "toolbar never shows the native agent or model",
      )
      check(
        frames.every((frame) => !frame.toolbar.split(" | ").includes("模型")),
        'toolbar never shows the "模型" placeholder',
      )
    }
    check(
      frames.every((frame) => frame.forkMsg === 0 && frame.forkIcons === 0) || !channel,
      "no fork button in any frame (external agent)",
    )
    const order = ["正在创建工作树", "正在创建会话", "正在发送", "正在启动", "等待回复"]
    const rank = (status: string) => order.findIndex((label) => status.startsWith(label))
    const seen = frames.filter((frame) => frame.users > 0 && !frame.assistant).map((frame) => frame.status[0])
    check(
      seen.every((status, index) => index === 0 || rank(status ?? "") >= rank(seen[index - 1] ?? "")),
      `status advances monotonically (${[...new Set(seen)].join(" → ")})`,
    )
    check(seen.every((status) => !!status), "status never disappears before the reply")
    const firstUser = frames.findIndex((frame) => frame.users > 0)
    check(firstUser >= 0 && frames.slice(firstUser).every((frame) => frame.users > 0), "user message never disappears")
    check(frames.every((frame) => !/New session - \d{4}/.test(frame.tab ?? "")), 'tab never shows "New session - <time>"')
    const bubbles = new Set(frames.flatMap((frame) => (frame.bubble === null ? [] : [frame.bubble])))
    check(bubbles.size === 1, `user bubble mounted once (ids=${[...bubbles].join(",")})`)
    if (math) {
      const heights = new Set(frames.flatMap((frame) => (frame.bubbleH && frame.bubbleH > 0 ? [frame.bubbleH] : [])))
      check(heights.size === 1, `bubble height constant (${[...heights].join(",")})`)
    }
    const channelRequests = result.requests.filter((item) => /\/session\/[^/]+\/channel$/.test(item.path))
    log(`channel requests=${channelRequests.length}`)
    const early = result.requests.filter(
      (item) => created && item.path.includes(created.id) && item.status === 404,
    )
    check(early.length === 0, "no 404 request for the session while it was being created")
    for (const line of result.logs.filter((line) =>
      /\[new-session-submit\]|\[timeline-status\]|\[channel\]|\[submit\]/.test(line),
    ))
      log(`log ${line}`)
    log(failures.length ? `FAILED ${failures.length}: ${failures.join("; ")}` : "ALL PASSED")
  } finally {
    await cdp
      .evaluate(`(() => {
        const state = window.__fmf; if (!state) return;
        state.sampling = false; window.fetch = state.originalFetch; console.debug = state.originalDebug; delete window.__fmf;
      })()`)
      .catch(() => undefined)
    if (created && !keep) {
      await request(`/session/${created.id}/abort`, created.directory, "POST").catch(() => undefined)
      await request(`/session/${created.id}`, created.directory, "PATCH", { time: { archived: Date.now() } }).catch(
        () => undefined,
      )
      log(`archived session=${created.id}`)
    }
  }
})
