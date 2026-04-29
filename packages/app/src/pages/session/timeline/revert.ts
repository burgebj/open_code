import type { Message, Part } from "@opencode-ai/sdk/v2"
import { messageBefore } from "@/context/revert-page"

export type RevertBoundary = {
  messageID: string
  partID?: string
}

export function selectVisibleMessages(messages: Message[], revert?: RevertBoundary) {
  if (!revert) return messages
  const boundary = messages.find((message) => message.id === revert.messageID)
  // Degraded mode: when the boundary is not loaded (e.g. its fetch failed), approximate
  // visibility by ID order instead of blanking the timeline until repair succeeds.
  if (!boundary) return messages.filter((message) => message.id < revert.messageID)
  return messages.filter(
    (message) => messageBefore(message, boundary) || (message.id === boundary.id && !!revert.partID),
  )
}

export function visiblePartsForMessage(messageID: string, parts: Part[], revert?: RevertBoundary) {
  if (!revert?.partID || messageID !== revert.messageID) return parts
  const index = parts.findIndex((part) => part.id === revert.partID)
  if (index === -1) return []
  return parts.slice(0, index)
}
