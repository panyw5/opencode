import { SessionID } from "@/session/schema"

type Rule = { method?: string; path: string; exact?: boolean; action: "local" | "forward" }

const RULES: Array<Rule> = [
  { path: "/experimental/workspace", action: "local" },
  { path: "/session/status", action: "forward" },
  { method: "GET", path: "/session", action: "local" },
]

export function isLocalWorkspaceRoute(method: string, path: string) {
  if (isSessionTransferRoute(method, path)) return true
  for (const rule of RULES) {
    if (rule.method && rule.method !== method) continue
    const match = rule.exact ? path === rule.path : path === rule.path || path.startsWith(rule.path + "/")
    if (match) return rule.action === "local"
  }
  return false
}

export function isSessionTransferRoute(method: string, path: string) {
  return method === "POST" && /^\/session\/[^/]+\/transfer\/?$/.test(path)
}

export function getWorkspaceRouteSessionID(url: URL) {
  if (
    ["/session/status", "/session/graph", "/session/quick-qa", "/session/complete"].includes(url.pathname) ||
    url.pathname.startsWith("/session/fork/") ||
    url.pathname.startsWith("/session/quick-qa/")
  )
    return null
  // These metadata/preview endpoints authorize against the caller's explicit
  // directory; resolving context from the requested source would widen scope.
  if (/^\/session\/[^/]+\/fork-(capabilities|preview)\/?$/.test(url.pathname)) return null

  const id = url.pathname.match(/^\/session\/([^/]+)(?:\/|$)/)?.[1]
  if (!id) return null

  return SessionID.make(id)
}

export function sessionRouteDirectory(requestDirectory: string, sessionDirectory?: string) {
  return sessionDirectory ?? requestDirectory
}

export function workspaceProxyURL(target: string | URL, requestURL: URL) {
  const proxyURL = new URL(target)
  proxyURL.pathname = `${proxyURL.pathname.replace(/\/$/, "")}${requestURL.pathname}`
  proxyURL.search = requestURL.search
  proxyURL.hash = requestURL.hash
  proxyURL.searchParams.delete("workspace")
  return proxyURL
}
