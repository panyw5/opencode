import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http"
import Http from "node:http"
import { HttpApiProxy } from "../../src/server/routes/instance/httpapi/middleware/proxy"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, FetchHttpClient.layer))

const echoServer = () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(NodeHttpServer.layer(Http.createServer, { host: "127.0.0.1", port: 0 }))
    const server = Context.get(context, HttpServer.HttpServer)
    yield* server.serve(
      HttpServerRequest.HttpServerRequest.use((request) =>
        Effect.gen(function* () {
          const bytes = new Uint8Array(yield* request.arrayBuffer)
          return HttpServerResponse.uint8Array(bytes, {
            headers: {
              "content-type": request.headers["content-type"] ?? "application/octet-stream",
              "x-proxy-method": request.method,
            },
          })
        }),
      ),
    )
    return HttpServer.formatAddress(server.address)
  })

it.live("workspace HTTP proxy preserves JSON and binary bodies from real Node listeners", () =>
  Effect.gen(function* () {
    const upstream = yield* echoServer()
    const client = yield* HttpClient.HttpClient
    const server = yield* HttpServer.HttpServer
    yield* server.serve(
      HttpServerRequest.HttpServerRequest.use((request) =>
        HttpApiProxy.http(client, `${upstream}/echo`, undefined, request),
      ),
    )
    const url = `${HttpServer.formatAddress(server.address)}/session/ses_fixture/fork-preview`
    const json = new TextEncoder().encode(
      JSON.stringify({
        requestID: "proxy-body-fixture",
        strategy: "context-seed",
        anchor: { kind: "end", basis: "local-snapshot" },
        title: "not dropped",
      }),
    )
    for (const method of ["POST", "PATCH", "PUT"] as const) {
      const response = yield* client.execute(
        HttpClientRequest.make(method)(url, { body: HttpBody.uint8Array(json, "application/json") }),
      )
      expect(response.status).toBe(200)
      expect(response.headers["x-proxy-method"]).toBe(method)
      expect(new Uint8Array(yield* response.arrayBuffer)).toEqual(json)
    }
    const binary = new Uint8Array([0, 1, 255, 13, 10, 128])
    const response = yield* client.execute(HttpClientRequest.post(url, { body: HttpBody.uint8Array(binary) }))
    expect(response.status).toBe(200)
    expect(new Uint8Array(yield* response.arrayBuffer)).toEqual(binary)
  }),
)

it.live("workspace HTTP proxy retains Web request support and accepts bodyless operation posts", () =>
  Effect.gen(function* () {
    const upstream = yield* echoServer()
    const client = yield* HttpClient.HttpClient
    for (const body of ["web-request-payload", undefined]) {
      const request = HttpServerRequest.fromWeb(
        new Request("http://controller/session/fork/fork_fixture/cancel", { method: "POST", body }),
      )
      const response = yield* HttpApiProxy.http(client, `${upstream}/echo`, undefined, request)
      expect(response.status).toBe(200)
      const text = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text())
      expect(text).toBe(body ?? "")
    }
  }),
)
