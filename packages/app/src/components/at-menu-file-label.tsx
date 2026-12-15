import { getDirectory, getFilename } from "@opencode-ai/core/util/path"
import { FileIcon } from "@opencode-ai/ui/file-icon"

export function AtMenuFileLabel(props: { path: string; display?: string }) {
  const displayPath = () => props.display || props.path

  return (
    <>
      <FileIcon
        node={{ path: props.path, type: displayPath().endsWith("/") ? "directory" : "file" }}
        class="shrink-0 size-4"
      />
      <div class="flex items-center gap-1.5 min-w-0">
        <span class="text-text-strong whitespace-nowrap">{getFilename(displayPath())}</span>
        <span class="text-12-regular text-text-weak whitespace-nowrap truncate min-w-0">
          {getDirectory(displayPath())}
        </span>
      </div>
    </>
  )
}
