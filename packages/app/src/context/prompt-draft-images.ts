import type { Platform } from "./platform"
import type { ImageAttachmentPart, Prompt } from "./prompt"

type StoredImage = Omit<ImageAttachmentPart, "dataUrl"> & { draftImage: string }
type Draft = { prompt: Prompt; recovery?: { parts: Prompt }[] }

export function draftImageCodec(images: NonNullable<Platform["draftImages"]>, scope: string) {
  // A new prompt array is created on every input. Keep only the current images.
  const saved = new Map<string, { url: string; hash: string }>()

  return {
    async encode(state: Draft) {
      const active = new Set<string>()
      const encode = (prompt: Prompt) => Promise.all(prompt.map(async (part) => {
        if (part.type !== "image") return part
        const { dataUrl, ...rest } = part
        active.add(part.id)
        const cached = saved.get(part.id)
        const hash = cached?.url === dataUrl ? cached.hash : await images.save(scope, dataUrl)
        saved.set(part.id, { url: dataUrl, hash })
        return { ...rest, draftImage: hash }
      }))
      const snapshot = { ...state }
      const prompt = encode(snapshot.prompt)
      const recovery = snapshot.recovery?.map(async (item) => ({ ...item, parts: await encode(item.parts) }))
      for (const id of saved.keys()) if (!active.has(id)) saved.delete(id)
      return { ...snapshot, prompt: await prompt, ...(recovery && { recovery: await Promise.all(recovery) }) }
    },
    async decode<T extends Draft>(state: T): Promise<T> {
      const decode = async (parts: Prompt) => (await Promise.all(
        parts.map(async (part: Prompt[number] | StoredImage) => {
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
      )).filter((part) => part !== undefined)
      const prompt = await decode(state.prompt)
      const recovery = state.recovery && await Promise.all(state.recovery.map(async (item) => ({
        ...item, parts: await decode(item.parts),
      })))
      console.debug(`[prompt-draft] restored images=${saved.size}`)
      return { ...state, prompt, ...(recovery && { recovery }) }
    },
  }
}
