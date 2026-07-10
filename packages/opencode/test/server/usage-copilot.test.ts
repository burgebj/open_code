import { describe, expect, test } from "bun:test"
import { fetchCopilotUsage } from "../../src/usage/providers/github-copilot"

describe("copilot usage fallback", () => {
  test("keeps zero quota from token metadata", async () => {
    const originalFetch = globalThis.fetch

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://api.github.com/copilot_internal/user") {
        return Promise.resolve(new Response("", { status: 500 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      const result = await fetchCopilotUsage({
        access: "sku=copilot_for_individual;cq=0",
        refresh: "copilot-refresh",
        usage: "copilot-usage-token",
      })

      expect(result.snapshot?.credits?.balance).toBe("0")
      expect(result.snapshot?.credits?.hasCredits).toBe(false)
      expect(result.snapshot?.credits?.remaining).toBe(0)
      expect(result.snapshot?.credits?.used).toBeNull()
      expect(result.snapshot?.credits?.total).toBeNull()
      expect(result.error?.message).toContain("Copilot usage request failed")
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
