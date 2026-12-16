import type { Message } from "@opencode-ai/sdk/v2"
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useData } from "../context/data"
import { useI18n } from "../context/i18n"
import { AttachmentImagePreview, type PreviewImage } from "./attachment-image-preview"
import { sessionAttachmentImages } from "./message-file"

export function SessionAttachmentImagePreview(props: {
  sessionID?: string
  selected: PreviewImage
  extras?: readonly PreviewImage[]
}) {
  const data = useData()
  const i18n = useI18n()
  const [older, setOlder] = createSignal<{ info: Message; images: PreviewImage[] }[]>([])

  onMount(() => {
    const id = props.sessionID
    if (!id || !data.loadOlderImageMessages) return
    const abort = new AbortController()
    onCleanup(() => abort.abort())
    void data.loadOlderImageMessages(id, abort.signal, (items) => {
      const images = items.flatMap(({ info, parts }) => {
        if (info.role !== "user") return []
        const list = sessionAttachmentImages(parts, i18n.t("ui.message.attachment.alt"))
        return list.length ? [{ info, images: list }] : []
      })
      if (images.length) setOlder((previous) => [...previous, ...images])
      console.debug(`[image-preview] history page session=${id} messagesWithImages=${images.length}`)
    }).catch((error) => {
      if (!abort.signal.aborted) console.warn(`[image-preview] history failed session=${id}: ${String(error)}`)
    })
  })

  const images = createMemo(() => {
    const id = props.sessionID
    const messages = id ? (data.store.message[id] ?? []) : []
    const revert = data.store.session.find((session) => session.id === id)?.revert?.messageID
    const groups = new Map(older().map((group) => [group.info.id, group]))
    for (const info of messages) {
      if (info.role !== "user") continue
      const parts = data.store.part[info.id]
      if (!parts) continue
      groups.set(info.id, { info, images: sessionAttachmentImages(parts, i18n.t("ui.message.attachment.alt")) })
    }
    const list = [...groups.values()]
      .filter(({ info }) => !revert || info.id < revert)
      .sort((a, b) => a.info.time.created - b.info.time.created || a.info.id.localeCompare(b.info.id))
      .flatMap((group) => group.images)
    const ids = new Set(list.map((image) => image.id))
    for (const image of [...(props.extras ?? []), props.selected]) {
      if (ids.has(image.id)) continue
      ids.add(image.id)
      list.push(image)
    }
    return list
  })

  return (
    <AttachmentImagePreview
      src={props.selected.src}
      filename={props.selected.filename}
      gallery={{ selected: props.selected.id, images }}
    />
  )
}
