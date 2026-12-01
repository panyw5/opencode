# Design: `composer-attachments` — one module for every composer chip

Status: design (step 1 of design → implement → review)
Branch: `dev` in `/Users/lelouch/apps/opencode`, HEAD `41830be048`, starting from the uncommitted fix in `packages/app/src/components/prompt-input/submit.ts` and `submit.test.ts`.

## 1. Overview

The prompt composer has five chip kinds: plain file chips, selection chips, comment chips, session-reference chips and images. They are stored in two places. File, selection, comment and session chips live in `prompt.context.items` (`context/prompt.tsx`). Images are `ImageAttachmentPart` entries in the prompt array. Today, every caller decides by itself how to add, remove, consume, restore and convert them. The file-chip bug came from that: `submit.ts` repeated a type filter in three places and the copies drifted apart.

This design adds one module, `packages/app/src/components/prompt-input/composer-attachments.ts`, plus a thin Solid hook, `use-composer-attachments.ts`. The module defines the `Attachment` concept. It owns these rules:

- which chips a given send consumes (one function, `carriedAttachments`)
- how a failed send restores them (`restore`)
- how queued drafts store and reload them (`carriedAttachments` + `replace`)
- how chips become request parts, including the rule that an inline `@file` wins over a file chip for the same file (`attachmentRequestParts`)

Every add, remove and update entry point calls the module. After the migration, `prompt.context.*` is called only inside the module, through a store port.

Storage does not change. `context.items` keeps its persisted shape and keys, and images stay in the prompt array. Inline `@file`, `@agent` and inline session capsules stay prompt parts outside the model. The module only reads them for deduplication and for merging session references.

### Technology stack (locked)

- TypeScript, SolidJS (`solid-js` `batch`, existing `createStore`-based prompt store). No new dependencies.
- Tests: `bun:test`, run with `cd packages/app && bun test src/components/prompt-input`.
- Typecheck: `cd packages/app && bun run typecheck` (`tsgo --noEmit`; test files are included in the program).
- Frontend-only change. `packages/opencode` (backend/sidecar) is not touched, so no sidecar rebuild is needed for CDP verification.

## 2. The `Attachment` concept

An attachment is a chip the user attached to the next message, outside the prompt text. Its kind is derived from data that is already stored. No new field is persisted.

| Kind        | Storage                         | Derivation rule (`attachmentKind`)                         | Created by |
|-------------|---------------------------------|-------------------------------------------------------------|------------|
| `file`      | `context.items`, `type: "file"` | `type === "file"`, no trimmed `comment`, no `selection`     | file tab menu, context event without range |
| `selection` | `context.items`, `type: "file"` | `type === "file"`, no trimmed `comment`, has `selection`    | "add selection" command, context event with range |
| `comment`   | `context.items`, `type: "file"` | `type === "file"`, `comment?.trim()` is non-empty           | line comments (review / file viewer), history navigation |
| `session`   | `context.items`, `type: "session"` | `type === "session"`                                     | session picker, session handoff |
| `image`     | prompt array, `type: "image"`   | `ImageAttachmentPart`                                       | paste, drop, file input (`attachments.ts`) |

Inline `@file`, `@agent`, `@skill`, `@im` and inline session capsules (`SessionPart`) are not attachments. The composer UI shows an inline session capsule as a session card through `sessionReferenceContext`. That card is a projection of the prompt text, not a stored attachment.

## 3. Module layout and API

### 3.1 Files

| File | Kind | Content |
|------|------|---------|
| `packages/app/src/components/prompt-input/composer-attachments.ts` | new | Types, pure functions, `createComposerAttachments(store)`. **Imports from `@/context/prompt` are type-only**, so unit tests do not load the Solid router or providers, and the `mock.module("@/context/prompt")` in `submit.test.ts` cannot break it. |
| `packages/app/src/components/prompt-input/use-composer-attachments.ts` | new | `export const useComposerAttachments = () => createComposerAttachments(usePrompt())`. This is the only runtime link to `@/context/prompt`. |
| `packages/app/src/components/prompt-input/composer-attachments.test.ts` | new | Unit tests against an in-memory fake store. |

The module lives in `components/prompt-input/` because it is a composer module, and that directory is the one the required test command runs. `context/prompt.tsx` does not import the module. This avoids a runtime import cycle and keeps the persistence layer independent of the composer.

### 3.2 Types

```ts
import { batch } from "solid-js"
import type { FileSelection } from "@/context/file"
import type {
  ContextItem, FileContextItem, ImageAttachmentPart, Prompt, SessionContextItem,
} from "@/context/prompt"
import { createEmptyPrompt } from "@/context/prompt-default"
// plus: getFilename, pathIdentityKey (@opencode-ai/core/util/path), encodeFilePath (@/context/file/path),
// Identifier (@/utils/id), createCommentMetadata/formatCommentNote (@/utils/comment-note),
// sessionReferenceText/sessionReferenceContext (./session-reference),
// TextPartInput/FilePartInput/AgentPartInput (type-only, @opencode-ai/sdk/v2/client)

export type AttachmentScope = { dir: string; id?: string }   // structurally equal to prompt.tsx's Scope
export type ContextEntry = ContextItem & { key: string }      // persisted element of context.items
export type AttachmentKind = "file" | "selection" | "comment" | "session" | "image"

export type Attachment =
  | { kind: "file" | "selection" | "comment"; key: string; entry: FileContextItem & { key: string } }
  | { kind: "session"; key: string; entry: SessionContextItem & { key: string } }
  | { kind: "image"; key: string; image: ImageAttachmentPart }   // key = `image:${image.id}`

/** Typed input for every add entry point. */
export type AttachmentInput =
  | { kind: "file"; path: string }
  | { kind: "selection"; path: string; selection: FileSelection; preview?: string }
  | {
      kind: "comment"
      path: string
      selection: FileSelection
      comment: string
      commentID: string
      commentOrigin?: "review" | "file"
      preview?: string
    }
  | { kind: "session"; reference: SessionContextItem }

/** What the request of one submit carries. */
export type SendRoute = "prompt" | "command" | "shell"

/** Composer state captured at submit time. Used for consume, restore and queued drafts. */
export type AttachmentSnapshot = {
  prompt: Prompt                // composer prompt as typed (untransformed text, inline parts, images)
  context: ContextEntry[]       // every context chip in the submitted scope
  images: ImageAttachmentPart[] // image parts of `prompt`
}

export type ConsumePhase = "early" | "sync" | "deferred" | "queue"

/** Port onto the prompt store; `usePrompt()` satisfies it structurally. */
export interface AttachmentStore {
  current(): Prompt
  set(prompt: Prompt, cursor?: number, scope?: AttachmentScope): void
  reset(scope?: AttachmentScope): void
  context: {
    items(scope?: AttachmentScope): ContextEntry[]
    add(item: ContextItem, scope?: AttachmentScope): void
    remove(key: string, scope?: AttachmentScope): void
    removeComment(path: string, commentID: string, scope?: AttachmentScope): void
    updateComment(
      path: string, commentID: string,
      next: Partial<FileContextItem> & { comment?: string }, scope?: AttachmentScope,
    ): void
    replaceComments(items: FileContextItem[], scope?: AttachmentScope): void
  }
}

/** Request part type, moved here from build-request-parts.ts. */
export type PromptRequestPart = (TextPartInput | FilePartInput | AgentPartInput) & { id: string }
```

### 3.3 Pure functions (exported)

| Function | Contract |
|----------|----------|
| `attachmentKind(item: ContextItem): Exclude<AttachmentKind, "image">` | Applies the table in §2. |
| `listAttachments(input: { context: ContextEntry[]; images: ImageAttachmentPart[] }): Attachment[]` | Context entries in stored order, then images. Used for logs and tests. |
| `countAttachments(list: Attachment[]): Record<AttachmentKind, number>` | Per-kind counts for logs. |
| `toContextItem(input: AttachmentInput): ContextItem` | Produces the same object shapes that callers build today: `file` → `{ type: "file", path }`; `selection` → `{ type: "file", path, selection, preview }`; `comment` → `{ type: "file", path, selection, comment, commentID, commentOrigin, preview }`; `session` → `{ ...reference }`. Same shapes mean `contextItemKey` produces the same keys as today. |
| `validateAttachmentInput(input): string \| undefined` | Returns a reason string on failure, `undefined` when valid (rules in §9). |
| `imagesOf(prompt: Prompt): ImageAttachmentPart[]` | `prompt.filter(part.type === "image")`. Replaces `imageAttachments` memo body, `draftImages` and the quick-assistant-independent filter in `attachments.ts`. |
| `appendImage(prompt: Prompt, image: ImageAttachmentPart): Prompt` | `[...prompt, image]`, logs `image-add`. |
| `removeImage(prompt: Prompt, id: string): Prompt` | Removes the image with `id`, logs `image-remove`. |
| `captureAttachments(input: { prompt: Prompt; context: ContextEntry[]; images: ImageAttachmentPart[] }): AttachmentSnapshot` | Copies the arrays with `.slice()`. |
| `carriedAttachments(snapshot, route): { context: ContextEntry[]; images: ImageAttachmentPart[] }` | **The only place that decides what a send consumes.** `prompt` → all context and all images; `command` → `context: []`, all images; `shell` → both empty. |
| `visibleContextEntries(prompt: Prompt, context: ContextEntry[], mode: "normal" \| "shell"): ContextEntry[]` | Moves the body of the `contextItems` memo: normal → `sessionReferenceContext(prompt, context)`; shell → `context.filter(type === "file" && !comment?.trim())`. |
| `commentCount(context: ContextEntry[], mode): number` | Moves the body of the `commentCount` memo (0 in shell). |
| `absolutePath(directory, path)`, `fileQuery(selection)`, `fileIdentityKey(path, selection)` | Moved verbatim from `build-request-parts.ts` (`absolute` is renamed `absolutePath`). |
| `imageRequestParts(images: ImageAttachmentPart[]): PromptRequestPart[]` | `{ id: Identifier.ascending("part"), type: "file", mime, url: dataUrl, filename }` per image. Replaces the three copies (two command branches and `buildRequestParts`). |
| `attachmentRequestParts(input: { prompt; context; images; sessionDirectory; sessionID }): { context: PromptRequestPart[]; images: PromptRequestPart[]; sessions: PromptRequestPart[] }` | Moves the chip-related half of `buildRequestParts` verbatim (§6). |

### 3.4 Bound API: `createComposerAttachments(store: AttachmentStore)`

| Method | Behavior |
|--------|----------|
| `context(scope?)` | `store.context.items(scope)`. All reads of chips go through this. |
| `add(input, { source, scope? }): boolean` | Validates the input. On failure it logs `console.warn` and returns `false`. Otherwise it calls `store.context.add(toContextItem(input), scope)`, logs `add` and returns `true`. `true` means the input was valid. It does not mean a chip was inserted, because the store silently ignores duplicate keys. `source` is a required label for logs. |
| `remove(entry: ContextEntry, { source, scope? })` | Session entry: removes every entry in the scope with the same `(directory, sessionID)`. Today `prompt-input.tsx` does this inline. File entry: `store.context.remove(entry.key, scope)`. |
| `updateComment(path, commentID, next, scope?)`, `removeComment(path, commentID, scope?)`, `replaceComments(items, scope?)` | Pass through to the store, with a `debug` log. |
| `consume(snapshot, route, scope, phase)` | In one `batch`: (1) remove `carriedAttachments(snapshot, route).context` by key from `scope`; (2) if `route === "shell"` and `snapshot.images.length > 0`, `store.set([...createEmptyPrompt(), ...snapshot.images], 0, scope)`, otherwise `store.reset(scope)`. Logs `consume` with phase, route, scope and per-kind consumed and kept counts. The module resets the prompt itself because text and images share one array. One call clears exactly what the send carried, so callers never pair a reset with a separate chip removal. |
| `restore(snapshot, { scope, cursor, reason })` | In one `batch`: `store.context.add(entry, scope)` for **every** `snapshot.context` entry, then `store.set(snapshot.prompt, cursor, scope)`. Images come back with the prompt. Re-adding entries that were never consumed is a no-op in the same scope, because keys deduplicate. When the target scope differs (early-path session scope, or the fresh draft opened by `edit()`), this rebuilds the full composer. Logs `restore`. |
| `replace(draft: { prompt: Prompt; context: ContextEntry[] }, { cursor, scope? })` | In one `batch`: remove every entry of `store.context.items(scope).slice()`, add each `draft.context` entry, `store.set(draft.prompt, cursor, scope)`. Used to load a queued follow-up for editing. Logs `replace`. |

The returned object has no Solid reactivity of its own. `context()` reads the store memo, so callers inside `createMemo` stay reactive.

`useComposerAttachments()` must be called synchronously during component or hook setup, in the same places where `usePrompt()` is called today, because it needs `PromptProvider`.

## 4. Consume-on-send (resolves open point 2)

**Resolution.** Slash custom commands and shell submits go through the same `consume()` call as normal prompts. Each send consumes exactly what its request carries, and `carriedAttachments(snapshot, route)` makes that decision:

| Route | Request | Consumed | Kept in composer |
|-------|---------|----------|------------------|
| `prompt` | `session.promptAsync` with chip parts, session references and images | all context chips, all images | nothing |
| `command` (slash custom command) | `session.command` with `parts: imageRequestParts(images)` | images | file, selection and comment chips (session chips cannot reach this route, see below) |
| `shell` | `session.shell` with `command: text` only | nothing | all context chips and all images |

Rationale: `session.command` and `session.shell` carry no context-chip parts, and `session.shell` carries no images. If the composer consumed those chips, it would drop context the user attached without ever sending it. That is the reverse of the reported bug: chips would disappear without being delivered. Consuming everything on every route would also be simpler, but it trades one data-loss bug for another, so it is rejected. Leaving command and shell outside the module would bring back per-path decisions, which is the root cause, so that is rejected too.

Session references with a slash command are still rejected before any consume, with the existing toast `prompt.session.commandUnsupported`.

Behavior changes compared with the current working tree. Each one is deliberate:

1. Early new-session slash command: `resetEarly` currently removes all context chips even though `session.command` does not send them. They now stay in the submitted scope. See edge case E7 for what happens to that draft scope.
2. Shell submit currently drops images through `prompt.reset`. They now stay in the composer.
3. Queued slash command: currently `clearContext` removes all chips, and they are silently ignored later by `sendFollowupDraft`'s command branch. They now stay in the composer, and the draft's `context` is `[]`.

### 4.1 Route decision in `submit.ts`

`handleSubmit` computes the route once, right after `activeChannel` is resolved:

```ts
const commandName = text.split(" ")[0].slice(1)
const customCommand =
  mode === "normal" && !activeChannel && text.startsWith("/")
    ? sync.data.command.find((item) => item.name === commandName)
    : undefined
const route: SendRoute = mode === "shell" ? "shell" : customCommand ? "command" : "prompt"
```

Every later branch uses `route` instead of re-detecting the command, so the branch that sends and the consume rule always agree:

- The session-reference rejection condition `(hookControlCommand || (!activeChannel && text.startsWith("/") && sync.data.command.some(...)))` becomes `(hookControlCommand || route === "command")`. The surrounding `mode === "normal"` check stays.
- The early-path `prepared` guard `early && mode === "normal" && !prepared && (activeChannel || !sync.data.command.some(...))` becomes `early && !prepared && route === "prompt"`.
- `if (mode === "shell")` in `send()` becomes `if (route === "shell")`.
- `if (text.startsWith("/") && !activeChannel) { const customCommand = ...; if (customCommand) {...} }` becomes `if (route === "command" && customCommand) {...}`. The body uses the captured `customCommand.source` and `commandName`, and keeps `args` from `text.split(" ")`.

`sendFollowupDraft` (used later for queued drafts) keeps its own send-time command detection. It does not consume anything. It only builds the request.

## 5. `submit.ts` changes (exact)

Starting point: the uncommitted working tree. Keep its behavior for the `prompt` route.

1. Add `const attachments = useComposerAttachments()` next to `const prompt = usePrompt()`. Delete `removeContextItems` and `clearContext`.
2. Capture: `const currentContext = attachments.context().slice()` and, after `images`, `const captured = captureAttachments({ prompt: currentPrompt, context: currentContext, images })`. `PromptSubmitInput.imageAttachments` and `commentCount` stay unchanged, because tests pass them as object literals.
3. Route: §4.1.
4. `resetEarly` → `attachments.consume(captured, route, submittedScope, "early")`, then the existing `resetInputUndo`, `setMode("normal")` and `setPopover(null)`. Delete the `diagnose("context-consumed", ...)` line and replace it with `diagnose("attachments-consumed", { phase: "early", route })`. Do the same at every consume site, so the module log can be matched to the submit `attempt` id.
5. Pending-submission `edit()`: both `for (const item of currentContext) prompt.context.add(item, scope); prompt.set(currentPrompt, len, scope)` blocks become `attachments.restore(captured, { scope, cursor: input.promptLength(currentPrompt), reason: "pending-edit" })`. Keep the order of the surrounding calls.
6. In `send()`:
   - `const carried = carriedAttachments(captured, route)`, and the draft uses `context: carried.context`. Delete `const context = currentContext` and `consumedContext` with its comment.
   - `scopeResetAction = () => attachments.consume(captured, route, submittedScope, "deferred")`.
   - `clearInput(phase: ConsumePhase = "sync")`: `if (early) return`; `if (deferScopeReset) pendingScopeReset = scopeResetAction; else attachments.consume(captured, route, submittedScope, phase)`; then the existing undo, mode and popover resets.
   - Queue branch: `input.onQueue?.(draft); clearInput("queue")`. Delete `clearContext(submittedScope)`.
   - Normal-prompt branch: delete the `if (!deferScopeReset && !early) { ...removeContextItems... }` block, because `clearInput()` now consumes.
   - `restoreInput` → `attachments.restore(captured, { scope, cursor: input.promptLength(currentPrompt), reason: "send-failed" })`, followed by the existing undo, mode, popover and focus code.
   - Both command branches (`send()` and `sendFollowupDraft`): `parts: imageRequestParts(images)`.
7. `sendFollowupDraft`: `draftImages` → `imagesOf`. Delete `draftImages`.
8. The hook-control path (`/hooks`-style `sessionHookControlCommand`) is not an attachment send. It stays unchanged (see Out of scope).

Timing does not change. Early: consume runs before navigation. Deferred draft promotion: consume runs on route commit. Sync: consume runs inside `clearInput`. Queue: consume runs right after `onQueue`.

## 6. Request-part conversion and inline-`@` dedup

`build-request-parts.ts` keeps `buildRequestParts(input)` with the same signature and the same output. It keeps the text part, the inline `@file` parts, the agent parts and `toOptimisticPart`. It delegates chips to `attachmentRequestParts`:

```ts
const text = { id: Identifier.ascending("part"), type: "text", ... }   // 1st id
const files = ...inline @file parts...                                  // 2nd ids (uses absolutePath/fileQuery)
const agents = ...                                                      // 3rd ids
const chips = attachmentRequestParts({ prompt, context, images, sessionDirectory, sessionID })
requestParts.push(...files, ...chips.context, ...chips.sessions, ...agents, ...chips.images)
```

Inside `attachmentRequestParts`, part IDs are generated in this order: context parts first, then images, then sessions. That matches today's sequence (text, files, agents, context, images, sessions), so `Identifier.ascending` ordering and the existing `build-request-parts.test.ts` expectations do not change.

Rules, moved verbatim:

- `used` = `fileIdentityKey(absolutePath(dir, part.path), part.selection)` for every inline `FileAttachmentPart`.
- File, selection and comment chip: compute `key = fileIdentityKey(absolutePath(dir, item.path), item.selection)`. A chip **without** a trimmed comment is skipped when `used.has(key)`: the inline `@` copy wins, and an earlier chip with the same identity also wins. Otherwise the key is added to `used` and a `text/plain` file part is emitted. A comment chip is never skipped. It emits a synthetic comment-note text part (`formatCommentNote` / `createCommentMetadata`) followed by the file part.
- Identity includes the line range. A selection chip `a.ts:1-3` and an inline `@a.ts` (no range) are different and both are sent.
- Session references: context session entries are seeded into a map keyed by `[directory, sessionID]`. Each inline `SessionPart` overrides `item` with its own reference and appends a source `{ value, start, end }`. One synthetic `sessionReferenceText` part is emitted per key. The existing `[session-reference] request built` log stays.
- Images: `imageRequestParts(images)`.
- New guard: a `type: "file"` entry with an empty `path` (corrupt persisted data) is skipped with `console.warn("[composer-attachments]", { stage: "request-parts-skip", key })`.
- New log: `console.debug("[composer-attachments]", { stage: "request-parts", context: n, deduped: n, comments: n, sessions: n, images: n })`.

A deduplicated chip still counts as carried and is consumed on send, because its file was delivered through the inline part.

## 7. Queued drafts

`FollowupDraft` keeps its shape: `prompt` (`submittedPrompt`, which includes images) and `context`. Queued drafts live only in memory, in the `followup` store in `pages/session.tsx`, which is a plain `createStore`, so there is no persisted format to migrate.

- Serialize at queue time: `draft.context = carriedAttachments(captured, route).context`. That is all chips for `prompt` and `[]` for `command` (those chips stay in the composer). Images ride in `draft.prompt` as today.
- Send: `sendFollowupDraft` passes `draft.context` and `imagesOf(draft.prompt)` to `buildRequestParts` as today.
- Load for edit: the `props.edit` effect in `prompt-input.tsx` calls `attachments.replace({ prompt: edit.prompt, context: edit.context }, { cursor: promptLength(edit.prompt) })`. It runs **after** the existing `setStore("mode"|"popover"|"historyIndex"|"savedPrompt")` lines and before `resetInputUndo`. This replaces the current remove-all, add-all and `prompt.set` sequence.

## 8. Persistence (resolves open point 1)

**Resolution: the persisted `context.items` shape does not change, so no migration is needed.** Elements stay `ContextItem & { key: string }`, with keys from the unchanged `contextItemKey` in `context/prompt.tsx`. `Persist.scoped(dir, id, "prompt", [legacy], context)` and its legacy key list stay untouched. Images stay in `prompt`. The prompt history storage (`history-storage.ts`, prompt plus comments) also stays untouched.

Alternative considered: persist a `kind` field on each item. Rejected for three reasons. The kind can already be derived from `type`, `selection` and `comment`. A stored kind could diverge from the fields, for example after `updateComment` changes a comment. And it would need a migration over all existing scoped prompt stores for no behavioral gain.

Key compatibility is an invariant. `toContextItem` must produce field sets identical to today's call sites, so chips that are already persisted keep deduplicating against newly added ones. `composer-attachments.test.ts` asserts the exact objects.

## 9. Validation rules (inputs at trust boundaries)

| Input | Where validated | Rules | On failure |
|-------|-----------------|-------|------------|
| `AttachmentInput` (all kinds) | module `add` (`validateAttachmentInput`) | `file`, `selection`, `comment`: `path` is a non-empty string (required). `selection` and `comment`: `selection` is required (enforced by the type). `comment`: `comment.trim()` is non-empty and `commentID` is a non-empty string (both required). `session`: `reference.sessionID` and `reference.directory` are non-empty strings (required); `title` and `summary` may be empty strings. | `console.warn("[composer-attachments]", { stage: "add-rejected", source, kind, reason })`, return `false`, no state change. Recoverable. |
| `opencode:prompt-context-add` window event (`PromptContextRequest`) | `use-session-commands.tsx` (unchanged rules) | `detail` exists; `path` is a non-empty string; optional `directory` must equal `sdk.directory`, otherwise the event belongs to another session and is ignored; `file.normalize(path)` must succeed, otherwise `console.warn` `rejected path`; `selection` is used only when `startLine > 0 && endLine >= startLine`, otherwise the event adds a whole-file chip; `preview` is used only if it is a string, otherwise it is computed. | Silent ignore or warn, as today. |
| Persisted `context.items` (hydrated from disk) | `attachmentRequestParts` | A file entry with an empty `path` is skipped. | Warn, skip that entry, send the rest. |
| Image files (paste, drop, input) | `attachments.ts` (unchanged) | `attachmentMime` must return a MIME type; `dataUrl` must be non-empty; the editor and scope must not have changed while reading. | Toast `prompt.toast.pasteUnsupported` or silent discard with the existing `[prompt-isolation]` debug logs. |

## 10. Error handling

| Operation | Failure conditions | Recoverable? | Caller receives | Logging |
|-----------|--------------------|--------------|-----------------|---------|
| `add` | invalid input (§9) | yes | `false` | `warn` `add-rejected` |
| `add` | duplicate key | not an error | `true`, store no-op | `debug` `add` |
| `remove` / `updateComment` / `removeComment` / `replaceComments` | unknown key, path or comment | not an error | no-op | `debug` |
| `consume` / `restore` / `replace` | none: synchronous in-memory store writes. Persistence is written asynchronously by `persisted()`, which handles its own errors (unchanged). | n/a | `void` | `debug` |
| `restore` into a scope not yet loaded | `usePrompt().pick(scope)` creates and hydrates it (existing behavior) | n/a | `void` | `debug` |
| `attachmentRequestParts` / `imageRequestParts` | corrupt file entry | yes | the entry is omitted | `warn` `request-parts-skip` |
| Send (`promptAsync`, `command`, `shell`) | network or server error, not delivered | yes | `submit.ts` shows the existing toast and calls `restoreInput` → `attachments.restore(...)` | existing `[prompt-submit]` logs plus `debug` `restore` |
| Send rejected but message delivered (`delivered()` check) | n/a | treated as success | nothing is restored, chips stay consumed | existing |
| Early new-session failure | session create or worktree failure | yes | pending entry `failed`; the user's Edit runs `restore(..., reason: "pending-edit")` | existing plus `debug` `restore` |
| `loadSessionReference` (session picker) | session or messages unavailable | yes | rejected promise, no chip added (unchanged) | existing `warn` in `session-reference.ts` |

The module never throws.

## 11. Invariants and owners

| Invariant | Owner | Why that layer |
|-----------|-------|----------------|
| One chip per `contextItemKey`; key format is stable | `context/prompt.tsx` store (`add`, `updateComment`, `replaceComments`) | Persisted data and every writer share it. It is a persistence-level identity. |
| What a send consumes equals what its request carries | `carriedAttachments` in the module, used by `consume` and the queue draft | This is the single decision point. Its absence was the root cause of the bug. `submit.ts` must not filter context itself. |
| The route that is consumed is the route that is sent | `submit.ts` (`route` computed once, §4.1) | Only the submit pipeline knows the mode, the channel and the command list. |
| A failed send restores the full composer to the right scope | module `restore`; `submit.ts` chooses the scope | The scope depends on the submit lifecycle (early versus normal versus new draft). |
| Inline `@file` wins over a same-identity file chip; comment chips are always sent | `attachmentRequestParts` | Request building is the only place where both sources meet. |
| Images live only in the prompt array, after text parts | `prompt-input.tsx` `handleInput` and the module's image helpers | Decided by the user: no data move. |
| A comment chip and its comments-store entry stay in sync | callers that own comment UI: `pages/session.tsx`, `pages/session/file-tabs.tsx`, `prompt-input.tsx` (chip remove, history) | The comments store (`useComments`) is separate state with its own UI. The chip is only its projection in the composer. |
| `prompt.context.*` is called only by the module | code review plus the grep acceptance check (AC-9) | Keeps every chip mutation behind one API. |

## 12. Logging

Every log uses the prefix `"[composer-attachments]"` and an object payload.

- `debug`: `add { source, kind, path | sessionID, scope }`, `remove { source, kind, key, scope }`, `comment-update | comment-remove | comments-replace { path?, commentID?, count? }`, `consume { phase, route, scope, consumed: counts, kept: counts }`, `restore { reason, scope, context: n, images: n }`, `replace { scope, context: n, images: n }`, `image-add { id, mime }`, `image-remove { id }`, `request-parts { ... }`.
- `warn`: `add-rejected`, `request-parts-skip`.
- Existing entry-point logs (`[prompt-context] added ...`, `[session-reference] attached ...`, `[file-preview] tab mention-file ...`) stay.

## 13. Entry-point migration

| # | Location (today) | Today | After |
|---|------------------|-------|-------|
| 1 | `components/prompt-input.tsx` ~2084–2090 (`props.edit` effect) | remove all, add each, `prompt.set` | `attachments.replace(...)` (§7) |
| 2 | `components/prompt-input.tsx` ~2254 `insertSessionRef` | `prompt.context.add(reference, scope)` | `attachments.add({ kind: "session", reference }, { scope, source: "session-picker" })` (scope is still captured before the `await`) |
| 3 | `components/prompt-input.tsx` ~883 `applyHistoryComments` | `prompt.context.replaceComments` | `attachments.replaceComments` |
| 4 | `components/prompt-input.tsx` ~843 `historyComments`, ~713 `commentCount`, ~715 `contextItems` | read `prompt.context.items()` | `attachments.context()`, `commentCount(...)`, `visibleContextEntries(...)` |
| 5 | `components/prompt-input.tsx` ~2812–2833 chip `remove` | inline session loop plus `prompt.context.remove` | Keep the inline-capsule removal (`removeInlineSessionReference` plus undo sync, which edits prompt text) and `comments.remove(...)` for comment chips. Then call `attachments.remove(item, { source: "chip-close" })`. |
| 6 | `components/prompt-input.tsx` ~670 `imageAttachments` | inline filter | `createMemo(() => imagesOf(prompt.current()))` |
| 7 | `components/prompt-input/attachments.ts` `add` / `removeAttachment` | `[...prompt.current(), attachment]` / filter | `appendImage(prompt.current(), attachment)` / `removeImage(prompt.current(), id)`. The controller stays store-agnostic (quick-assistant uses it with its own store). |
| 8 | `components/session/session-sortable-tab.tsx:104` | `prompt.context.add({ type: "file", path })` | `attachments.add({ kind: "file", path: value }, { source: "file-tab-menu" })` |
| 9 | `pages/session.tsx:1609` / `:1628` / `:1636` | comment add / update / remove | `attachments.add({ kind: "comment", ... }, { source: "review-comment" })` / `attachments.updateComment` / `attachments.removeComment`. The `comments.*` calls stay. |
| 10 | `pages/session/file-tabs.tsx:485` / `:505` / `:513` | comment add / update / remove | same as #9 with `source: "file-comment"` |
| 11 | `pages/session/composer/session-composer-region.tsx:734` | handoff `prompt.context.add(item)` | `attachments.add({ kind: "session", reference: item }, { source: "session-handoff" })` |
| 12 | `pages/session/use-session-commands.tsx:121` | selection command | `attachments.add({ kind: "selection", path, selection, preview }, { source: "selection-command" })` |
| 13 | `pages/session/use-session-commands.tsx:139` / `:150` | `opencode:prompt-context-add` with range / without range | `kind: "selection"` / `kind: "file"`, `source: "context-event"`; event validation unchanged |
| 14 | `components/prompt-input/submit.ts` | consume, restore, draft | §5 |
| 15 | `components/prompt-input/build-request-parts.ts` | chip conversion | §6 |

Testability hooks in the UI. These are attributes only: no class or markup change, so the look stays the same.

- `components/prompt-input/context-items.tsx`: on each chip root (the session card `div` and the file chip `div` inside `Tooltip`), add `data-attachment-kind={attachmentKind(item)}` and `data-attachment-key={item.key}`.
- `components/prompt-input/image-attachments.tsx`: on the per-attachment root `div.relative.group`, add `data-attachment-kind="image"` and `data-attachment-key={`image:${attachment.id}`}`.

### 13.1 Work groups with disjoint files

G0 must land first, because it is the API every other group imports. G1–G4 then run in parallel. No file appears in two groups. If a group needs an API change, it must report back instead of editing G0 files.

| Group | Files (exclusive) | Depends on | Content |
|-------|-------------------|------------|---------|
| **G0 core** | `components/prompt-input/composer-attachments.ts` (new), `components/prompt-input/use-composer-attachments.ts` (new), `components/prompt-input/composer-attachments.test.ts` (new), `components/prompt-input/build-request-parts.ts` | – | §3, §6; `build-request-parts.test.ts` must pass unchanged |
| **G1 submit pipeline** | `components/prompt-input/submit.ts`, `components/prompt-input/submit.test.ts` | G0 | §4.1, §5, §7 (draft side); new submit tests (§14) |
| **G2 composer UI** | `components/prompt-input.tsx`, `components/prompt-input/attachments.ts`, `components/prompt-input/context-items.tsx`, `components/prompt-input/image-attachments.tsx` | G0 | rows 1–7 and the data attributes |
| **G3 comment entry points** | `pages/session.tsx`, `pages/session/file-tabs.tsx` | G0 | rows 9–10 |
| **G4 file, selection and session entry points** | `pages/session/use-session-commands.tsx`, `components/session/session-sortable-tab.tsx`, `pages/session/composer/session-composer-region.tsx` | G0 | rows 8, 11–13 |

Not touched by any group: `context/prompt.tsx`, `pages/session/handoff.ts`, `pages/session/prompt-context-request.ts`, `components/quick-assistant/*`, `packages/opencode/**`, and especially `packages/opencode/src/provider/models-snapshot.js`.

After all groups finish, the orchestrator runs §14 verification. It then commits on `dev` by staging only the files listed above (`git add <paths>`, never `git add -A` or `.`) and never pushes.

## 14. Testing

### 14.1 Unit tests: `composer-attachments.test.ts` (fake in-memory `AttachmentStore` with per-scope maps; key = a simple stand-in for `contextItemKey`)

- `attachmentKind` for file, selection, comment (including a whitespace-only comment, which classifies as file or selection) and session.
- `toContextItem` returns the exact legacy objects for each kind. `add` rejects each invalid case in §9 and returns `false` without touching the store.
- `carriedAttachments` for each of the three routes.
- `consume`: `prompt` route removes all chips and resets the prompt; `command` route keeps chips and resets the prompt (images consumed); `shell` route keeps chips, and the prompt becomes `[emptyText, ...images]` with cursor 0 (no images → `reset`). A chip added after the capture survives `consume`.
- `restore`: re-adds all entries and sets the prompt, including images, into (a) the same scope, without duplicates, and (b) a different scope.
- `replace`: clears the existing chips, loads the draft chips and the prompt.
- `remove`: a session entry removes every entry with the same identity; a file entry removes by key.
- `attachmentRequestParts`, one case per kind:
  - a file chip plus an inline `@file` for the same path → one file part
  - a selection chip plus an inline `@file` without a range → two parts
  - a selection chip plus an inline `@file` with the same range → one part
  - a comment chip on an inline-`@` file → note part plus file part
  - two identical file chips → one part
  - a session chip plus an inline capsule for the same session → one reference part with `sessionReferenceSources`
  - images → file parts with the data URL
  - an empty-path entry is skipped
- `imagesOf`, `appendImage`, `removeImage`, `visibleContextEntries` (normal versus shell), `commentCount`.

### 14.2 Existing tests that must stay green unchanged

`build-request-parts.test.ts` (regression net for §6 ID order and output), `session-reference.test.ts`, `attachments-controller.test.ts`, `attachments.test.ts`, and every current `submit.test.ts` case, including the two uncommitted consume and restore cases.

### 14.3 Submit integration tests (`submit.test.ts`, existing mock harness)

- `prompt` route, existing session: file, selection, comment and session chips are all consumed, and all are restored on failure into the submitted scope.
- Queued `prompt` draft with a file chip: `draft.context` is `[file]` and the composer chips are cleared.
- `command` route (`availableCommands.push({ name: "foo" })`, prompt `/foo x`): a file chip stays in `contextItems`, `promptResetScopes` records the reset, and the request goes to `session.command`.
- Queued `command` draft: `draft.context` is `[]` and the file chip stays.
- `shell` route (`mode: () => "shell"`): the file chip stays, and the composer is set to images-only when `imageAttachments` returns an image. Extend the mock `set` to record calls for this assertion.
- Early new-session `prompt` route: chips are consumed before session creation, and the pending-entry `edit()` restores them.

### 14.4 CDP verification against the running dev Electron app

These are rules from `AGENTS.md`:

- Use port 9222, renderer `http://localhost:5199`.
- Run `bun packages/desktop/scripts/cdp.ts targets` first.
- Never launch a second instance and never quit `/Applications/OpenCode.app`.
- Never call `window.api.browser.acquireDisplay/updateDisplay/releaseDisplay`.
- If you use keyboard shortcuts, first read the keybind overrides with `window.api.storeGet("default.dat", "settings.v3")`. Clicking the send button is preferred.

Steps:

1. Reload: `cdp.ts eval 'location.reload()'`. Open an existing session in a test project.
2. File chip: `eval 'window.dispatchEvent(new CustomEvent("opencode:prompt-context-add",{detail:{path:"README.md"}}))'`. Assert `document.querySelectorAll('[data-attachment-kind="file"]').length === 1` and take a screenshot. Type a short message, send it, and assert the count is 0. Take a screenshot.
3. Selection chip: the same event with `selection:{startLine:1,endLine:3}`, then the same selector with `"selection"`.
4. Session-reference chip: open the composer session picker, pick a session, and assert `[data-attachment-kind="session"]` before and after sending.
5. Pasted image: build a `DataTransfer` with a small PNG `File`, then dispatch `new ClipboardEvent("paste", { clipboardData: dt, bubbles: true })` on the editor `[contenteditable]` of the active composer. Assert `[data-attachment-kind="image"]` before and after sending.
6. Dedup: add a `README.md` file chip plus an inline `@README.md` pill (type `@READ` and pick the file from the popover). Send. Fetch the session messages from the renderer through the server HTTP API (`eval` + `fetch`). Assert that the new user message has exactly one `file` part whose URL ends with `/README.md`.
7. Save screenshots to `/tmp/composer-attachments-<kind>-{before,after}.png`.

## 15. Edge cases

- **E1** The same chip is added twice: the store deduplicates by key. `add` returns `true` and logs it.
- **E2** A chip is added while a deferred draft-promotion reset is pending: it survives, because `consume` removes only snapshot keys.
- **E3** A chip is removed before the deferred consume runs: the removal by key is a no-op.
- **E4** A send fails after the user typed something new: `restore` overwrites the prompt with the snapshot. This is unchanged behavior.
- **E5** Restore after the user re-added the same chip: no duplicate, because keys deduplicate.
- **E6** Shell mode hides comment and session chips (`visibleContextEntries`). They are not consumed by a shell send and reappear when the mode returns to normal after the send.
- **E7** A new-session `command` or `shell` submit: kept chips stay in the submitted draft scope. When the draft promotes into a session, that scope is no longer shown, so the chips are effectively orphaned, as they are today. Moving kept chips into the promoted session scope is backlogged (B1).
- **E8** The command list changes between submit start and send: `route` is fixed at submit start, so the consume rule and the send branch still agree.
- **E9** Session references with a slash command or hook-control command: rejected before any consume (existing toast).
- **E10** An inline-only session capsule shown as a card, then closed: the inline capsule is removed from the prompt (`prompt-input.tsx`), and `attachments.remove` finds no stored entry, which is a no-op.
- **E11** Non-image files that `attachmentMime` accepts (for example a PDF) are `ImageAttachmentPart` too, so they are kind `image`.

## 16. Out of scope and backlog

- Inline `@` mentions (`@file`, `@agent`, inline session capsules): they stay in the prompt text, as decided by the user.
- Moving images out of the prompt array, or changing history, undo or persistence for images: decided by the user.
- **B1** Carrying kept chips (`command` and `shell` routes) into the promoted session scope for new-session submits. Reason: it needs draft-to-session scope migration in `session-tabs`, which is a separate concern.
- **B2** The hook-control submit path calls `prompt.reset()` and drops images. It is not an attachment send, and changing it is unrelated.
- **B3** A shell submit with only images and empty text sends an empty shell command (existing empty-check). This is unrelated to chips.
- **B4** Sending context chips with slash custom commands (`session.command` `parts`). This would change the request contract with the server.
- The quick-assistant composer (`components/quick-assistant/*`) has its own store. It only benefits indirectly through `attachments.ts`.

## 17. Acceptance criteria

1. **AC-1** `cd packages/app && bun test src/components/prompt-input` passes: all existing cases, including both uncommitted `submit.test.ts` cases, plus the new tests in §14.1 and §14.3.
2. **AC-2** `cd packages/app && bun run typecheck` passes.
3. **AC-3** For the `prompt` route, every attachment kind (file, selection, comment, session, image) is gone from the composer after a successful send, and is back in the submitted scope after a failed send.
4. **AC-4** A slash custom command consumes images and keeps file, selection and comment chips. A shell submit keeps all chips and images.
5. **AC-5** A queued `prompt` draft carries all chips and clears them from the composer. A queued `command` draft carries `context: []` and leaves the chips in place. Editing a queued draft reloads its prompt and chips through `replace`.
6. **AC-6** A file chip plus an inline `@file` with the same path and range produces exactly one file request part. A comment chip on the same file still produces its note and file part.
7. **AC-7** The persisted `context.items` shape and the `contextItemKey` output are unchanged, and no migration code is added.
8. **AC-8** Each add, remove, consume, restore, replace and image add/remove step emits a `console.debug("[composer-attachments]", ...)` log. Rejected inputs emit `console.warn`.
9. **AC-9** `grep -rnE "prompt\.context\." packages/app/src --include='*.ts' --include='*.tsx'` matches nothing outside `context/prompt.tsx` and test files.
10. **AC-10** CDP verification (§14.4) shows each chip kind gone after sending, and the deduplicated file sent once. Screenshots are saved.
11. **AC-11** The chips look the same. Only `data-attachment-*` attributes are added.
