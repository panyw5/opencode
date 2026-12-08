import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { CdpClient, listTargets } from "./cdp"

// Select the dev renderer explicitly, never an agent browser page sharing CDP.
const renderer = process.env.FORK_TEST_RENDERER ?? "http://localhost:5196/"
const directory = process.env.FORK_TEST_DIRECTORY ?? "/private/tmp/opencode-fork-validation/electron-project"
assert.ok(directory.startsWith("/private/tmp/"), "Use an isolated temporary project")
await mkdir(directory, { recursive: true })
const modelRef = process.env.FORK_TEST_CONFIG
  ? ((await Bun.file(process.env.FORK_TEST_CONFIG).json()).model as string)
  : "axonhub-nsfw/deepseek-v4.1-flash"
const [providerID, ...modelParts] = modelRef.split("/")
const modelID = modelParts.join("/")
const target = (await listTargets()).find((t) => t.type === "page" && t.url.startsWith(renderer))
assert.ok(target, `Start rebuilt development Electron at ${renderer} / CDP 9222 first`)
const client = await CdpClient.connect(target.webSocketDebuggerUrl)
try {
  const result = await client.evaluate<{ source: string; branch: string; answer: string; backend: string }>(`(async()=>{
    const s=await window.api.awaitInitialization(()=>{});
    const headers={Authorization:"Basic "+btoa(s.username+":"+s.password),"x-opencode-directory":${JSON.stringify(directory)},"Content-Type":"application/json"};
    const api=async(path,body)=>{const r=await fetch(s.url+path,{method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined});if(!r.ok)throw Error(r.status+" "+await r.text());return r.json()};
    const a=await api("/session",{title:"Electron rebuilt fork test",model:${JSON.stringify({ id: modelID, providerID })}});
    const p=async(id,text)=>api("/session/"+id+"/message",{model:${JSON.stringify({ providerID, modelID })},parts:[{type:"text",text}]});
    await p(a.id,"Do not use tools. Remember ELECTRON_TOKEN=silver-47. Reply ACK.");
    const b=await api("/session/"+a.id+"/fork",{requestID:"electron-"+a.id});
    const result=await p(b.id,"Do not use tools. What is ELECTRON_TOKEN from earlier? Reply only the value.");
    if(result.info?.error)throw Error(JSON.stringify(result.info.error));
    return {source:a.id,branch:b.id,answer:result.parts?.filter(p=>p.type==="text").map(p=>p.text).join(""),backend:s.url};
  })()`)
  assert.ok(result.answer.includes("silver-47"))
  console.log(JSON.stringify(result))
  const slug = Buffer.from(directory).toString("base64url")
  await client.evaluate(
    `localStorage.setItem("opencode.desktop.last-active-url",${JSON.stringify(`/${slug}/session/${result.branch}`)});location.href=${JSON.stringify(new URL("index.html", renderer).href)}`,
  )
  const deadline = Date.now() + 30_000
  while (!(await client.evaluate(`!!document.querySelector('[data-action="session-graph-family"]')`))) {
    assert.ok(Date.now() < deadline, "Graph entry must render")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await client.evaluate(`document.querySelector('[data-action="session-graph-family"]').click()`)
  while ((await client.evaluate<number>(`document.querySelectorAll('[data-graph-node]').length`)) < 2) {
    assert.ok(Date.now() < deadline, "Fork graph must render source and target")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  console.log(
    JSON.stringify(
      await client.evaluate(
        `({nodes:document.querySelectorAll('[data-graph-node]').length,edges:document.querySelectorAll('path[data-relation="fork"]').length,url:location.href})`,
      ),
    ),
  )
  const screenshot = await client.call<{ data: string }>("Page.captureScreenshot", { format: "png" })
  await Bun.write(
    process.env.FORK_TEST_SCREENSHOT ?? "/tmp/opencode-fork-validation-electron.png",
    Buffer.from(screenshot.data, "base64"),
  )
} finally {
  client.close()
}
