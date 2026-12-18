import type { Platform } from "./platform"
import type { ImageAttachmentPart, Prompt } from "./prompt"

type StoredImage = Omit<ImageAttachmentPart, "dataUrl"> & { draftImage: string }
type Draft = { prompt: Prompt }

export function draftImageCodec(images: NonNullable<Platform["draftImages"]>, scope: string) {
  // A new prompt array is created on every input. Keep only the current images.
  const saved = new Map<string, { url: string; hash: string }>()

  return {
    async encode(state: Draft) {
      const active = new Set<string>()
      const parts = state.prompt.map(async (part) => {
        if (part.type !== "image") return part
        const { dataUrl, ...rest } = part
        active.add(part.id)
        const cached = saved.get(part.id)
        const hash = cached?.url === dataUrl ? cached.hash : await images.save(scope, dataUrl)
        saved.set(part.id, { url: dataUrl, hash })
        return { ...rest, draftImage: hash }
      })
      for (const id of saved.keys()) if (!active.has(id)) saved.delete(id)
      return { ...state, prompt: await Promise.all(parts) }
    },
    async decode<T extends Draft>(state: T): Promise<T> {
      const prompt = await Promise.all(
        state.prompt.map(async (part: Prompt[number] | StoredImage) => {
          // Older desktop versions embedded the data URL directly.
          if (part.type !== "image" || !("draftImage" in part)) return part
          const { draftImage, ...rest } = part
          try {
            const dataUrl = `data:${part.mime};base64,${await images.read(scope, draftImage)}`
            saved.set(part.id, { url: dataUrl, hash: draftImage })
            return { ...rest, dataUrl }
          } catch (error) {
            console.warn(`[prompt-draft] missing image id=${part.id} error=${error}`)
          }
        }),
      )
      console.debug(`[prompt-draft] restored images=${saved.size}`)
      return { ...state, prompt: prompt.filter((part) => part !== undefined) }
    },
  }
}
