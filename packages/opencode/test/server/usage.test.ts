import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import type { Snapshot } from "../../src/usage/types"
import { fetchChatgptUsage } from "../../src/usage/providers/openai"
import { fetchClaudeUsage } from "../../src/usage/providers/anthropic"
import type { Auth } from "../../src/auth"
import { Global } from "@opencode-ai/core/global"
import { Server } from "../../src/server/server"
import { iife } from "../../src/util/iife"
import { provideTestInstance } from "../fixture/fixture"

const app = Server.Default().app
const clearUsage = (provider: string) =>
  fs.rm(path.join(Global.Path.data, "storage", "usage", provider), {
    force: true,
    recursive: true,
  })

function windowByLabel(snapshot: Snapshot, label: string) {
  return snapshot.windows.find((window) => window.label === label)
}

type UsageApiResult = {
  provider: string
  displayName: string
  status: "ok" | "stale" | "unavailable" | "unauthenticated" | "unsupported"
  snapshot: Snapshot | null
  error?: {
    code: string
    message: string
    retryable: boolean
  }
}

type UsageApiBody = {
  results: UsageApiResult[]
}

async function usageBody(response: Response): Promise<UsageApiBody> {
  return (await response.json()) as UsageApiBody
}

function firstResult(body: UsageApiBody): UsageApiResult {
  const result = body.results[0]
  if (!result) throw new Error("Expected usage result")
  return result
}

function requireSnapshot(result: UsageApiResult): Snapshot {
  if (!result.snapshot) throw new Error("Expected usage snapshot")
  return result.snapshot
}

function authFile() {
  return path.join(Global.Path.data, "auth.json")
}

function antigravityAccountsFile() {
  return path.join(Global.Path.config, "antigravity-accounts.json")
}

function assertTestDataPath() {
  if (Global.Path.data.includes("opencode-test-data-")) return
  throw new Error(`Refusing to mutate non-test auth path: ${Global.Path.data}`)
}

async function writeAuthJson(entries: Record<string, Auth.Info>): Promise<void> {
  assertTestDataPath()
  await fs.mkdir(Global.Path.data, { recursive: true })
  await fs.writeFile(authFile(), JSON.stringify(entries), { mode: 0o600 })
}

async function writeAntigravityAccountsJson(content: unknown): Promise<void> {
  assertTestDataPath()
  await fs.mkdir(Global.Path.config, { recursive: true })
  await fs.writeFile(antigravityAccountsFile(), JSON.stringify(content), { mode: 0o600 })
}

async function clearAuthJson(): Promise<void> {
  assertTestDataPath()
  await fs.rm(authFile(), { force: true })
  await fs.rm(antigravityAccountsFile(), { force: true })
}

afterEach(async () => {
  await clearAuthJson()
})
const authHeader = iife(() => {
  const password = process.env.OPENCODE_SERVER_PASSWORD
  if (!password) return null
  const username = process.env.OPENCODE_SERVER_USERNAME ?? "opencode"
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
})

function request(path: string, init?: RequestInit) {
  return requestApp(app, path, init)
}

type RequestApp = {
  request: (path: string, init?: RequestInit) => Response | Promise<Response>
}

function requestApp(app: RequestApp, path: string, init?: RequestInit) {
  if (!authHeader) return app.request(path, init)
  const headers = new Headers(init?.headers ?? {})
  headers.set("Authorization", authHeader)
  return app.request(path, {
    ...init,
    headers,
  })
}

const openaiUsageResponse = {
  plan_type: "plus",
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 10,
      limit_window_seconds: 5 * 60 * 60,
      reset_after_seconds: 60,
      reset_at: 1_700_000_000,
    },
    secondary_window: {
      used_percent: 25,
      limit_window_seconds: 7 * 24 * 60 * 60,
      reset_after_seconds: 120,
      reset_at: 1_700_604_800,
    },
  },
  credits: {
    has_credits: true,
    unlimited: false,
    balance: "12.34",
  },
}

async function withInstance(run: () => Promise<void>) {
  await provideTestInstance({ directory: process.cwd(), fn: run })
}

describe("/usage", () => {
  test("returns openai usage with org header", async () => {
    const originalFetch = globalThis.fetch
    const accountId = "acct_123"
    const seen = { accountId: "" }

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        const headers = new Headers(init?.headers ?? {})
        seen.accountId = headers.get("ChatGPT-Account-Id") ?? ""
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      const result = await fetchChatgptUsage("codex-token", accountId)
      const snapshot = result.snapshot
      expect(snapshot ? windowByLabel(snapshot, "5h")?.usedPercent : undefined).toBe(10)
      expect(snapshot ? windowByLabel(snapshot, "Weekly")?.usedPercent : undefined).toBe(25)
      expect(seen.accountId).toBe(accountId)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("openai usage network errors do not write to console", async () => {
    const originalFetch = globalThis.fetch
    const warn = spyOn(console, "warn").mockImplementation(() => {})

    globalThis.fetch = (() => Promise.reject(new Error("The operation timed out."))) as unknown as typeof fetch

    try {
      const result = await fetchChatgptUsage("codex-token")
      expect(result.snapshot).toBeNull()
      expect(result.error?.message).toBe("OpenAI ChatGPT usage request failed (network)")
      expect(result.error?.kind).toBe("transient")
      expect(warn).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
      warn.mockRestore()
    }
  })

  test("refresh=false uses cache without calling fetch", async () => {
    const originalFetch = globalThis.fetch
    const calls = { count: 0 }

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "codex-refresh",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        calls.count += 1
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        const primed = await request("/usage?provider=openai&refresh=true")
        expect(primed.status).toBe(200)
        expect(calls.count).toBe(1)

        const response = await request("/usage?provider=openai&refresh=false")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        expect(body.results.length).toBe(1)
        expect(firstResult(body).status).toBe("ok")
        expect(requireSnapshot(firstResult(body)).planType).toBe("plus")
        expect(calls.count).toBe(1)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("cached usage is scoped to the authenticated token", async () => {
    const originalFetch = globalThis.fetch
    const calls = { count: 0 }

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        calls.count += 1
        const headers = new Headers(init?.headers ?? {})
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ...openaiUsageResponse,
              plan_type: headers.get("Authorization") === "Bearer token-b" ? "pro" : "plus",
            }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        await writeAuthJson({
          openai: {
            type: "oauth",
            access: "token-a",
            refresh: "refresh-a",
            expires: 0,
          },
        })

        const first = await request("/usage?provider=openai&refresh=false")
        expect(first.status).toBe(200)
        const firstBody = await usageBody(first)
        expect(requireSnapshot(firstResult(firstBody)).planType).toBe("plus")

        await writeAuthJson({
          openai: {
            type: "oauth",
            access: "token-b",
            refresh: "refresh-b",
            expires: 0,
          },
        })

        const second = await request("/usage?provider=openai&refresh=false")
        expect(second.status).toBe(200)
        const secondBody = await usageBody(second)
        expect(requireSnapshot(firstResult(secondBody)).planType).toBe("pro")
        expect(calls.count).toBe(2)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  // Usage must never refresh inference credentials: a concurrent refresh from
  // the inference plugin against a rotating refresh token can revoke the grant.
  test("expired openai oauth is reported without refreshing credentials", async () => {
    const originalFetch = globalThis.fetch
    const calls = {
      token: 0,
      usage: 0,
    }

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "expired-token",
        refresh: "openai-refresh",
        expires: 1,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://auth.openai.com/oauth/token") {
        calls.token += 1
        return Promise.resolve(new Response("", { status: 500 }))
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        calls.usage += 1
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        const response = await request("/usage?provider=openai&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        expect(result.provider).toBe("openai")
        expect(result.status).toBe("unauthenticated")
        expect(result.snapshot).toBeNull()
        expect(result.error?.code).toBe("reauth_required")
        expect(result.error?.retryable).toBe(false)
        expect(calls).toEqual({ token: 0, usage: 0 })

        const auth = JSON.parse(await fs.readFile(authFile(), "utf8")) as Record<string, Auth.Info>
        expect(auth.openai).toMatchObject({
          type: "oauth",
          access: "expired-token",
          refresh: "openai-refresh",
        })
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("usage route returns cached response shape", async () => {
    const originalFetch = globalThis.fetch
    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "codex-refresh",
        expires: 0,
      },
    })
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (input.toString() === "https://chatgpt.com/backend-api/wham/usage") {
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        const primed = await request("/usage?provider=openai&refresh=true")
        const primedBody = await primed.json()

        const response = await request("/usage?provider=openai&refresh=%20FALSE%20")
        const text = await response.text()
        if (response.status !== 200) throw new Error(text)
        expect(response.status).toBe(200)
        expect(JSON.parse(text)).toEqual(primedBody)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("expired anthropic oauth is reported without refreshing credentials", async () => {
    const originalFetch = globalThis.fetch
    const calls = {
      token: 0,
      usage: 0,
    }
    await writeAuthJson({
      anthropic: {
        type: "oauth",
        access: "expired-claude-token",
        refresh: "claude-refresh",
        expires: 1,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://platform.claude.com/v1/oauth/token") {
        calls.token += 1
        return Promise.resolve(new Response("", { status: 500 }))
      }
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        calls.usage += 1
        return Promise.resolve(new Response("", { status: 500 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("anthropic")
        const response = await request("/usage?provider=anthropic&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        expect(result.provider).toBe("anthropic")
        expect(result.status).toBe("unauthenticated")
        expect(result.snapshot).toBeNull()
        expect(result.error?.code).toBe("reauth_required")
        expect(result.error?.message).toContain("opencode auth login")
        expect(calls).toEqual({ token: 0, usage: 0 })

        const auth = JSON.parse(await fs.readFile(authFile(), "utf8")) as Record<string, Auth.Info>
        expect(auth.anthropic).toMatchObject({
          type: "oauth",
          access: "expired-claude-token",
          refresh: "claude-refresh",
        })
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("missing auth suggests login command", async () => {
    await writeAuthJson({})

    await withInstance(async () => {
      const response = await request("/usage?provider=openai")
      expect(response.status).toBe(200)
      const body = await usageBody(response)
      const result = firstResult(body)
      expect(result.status).toBe("unauthenticated")
      expect(result.error?.code).toBe("missing_auth")
      expect(result.error?.message).toContain("opencode auth login")
      expect(result.error?.message).not.toContain("opencode auth add")
    })
  })

  test("anthropic API key auth reports OAuth usage requirement", async () => {
    await writeAuthJson({
      anthropic: {
        type: "api",
        key: "anthropic-api-key",
      },
    })

    await withInstance(async () => {
      const response = await request("/usage?provider=anthropic")
      expect(response.status).toBe(200)
      const body = await usageBody(response)
      const result = firstResult(body)
      expect(result.status).toBe("unauthenticated")
      expect(result.error?.code).toBe("missing_oauth")
      expect(result.error?.message).toContain("Claude usage requires Anthropic OAuth credentials")
      expect(result.error?.message).toContain("API key auth cannot access Claude usage")
      expect(result.error?.message).toContain("OAuth-capable Claude plugin")
    })
  })

  test("google API key auth reports Antigravity OAuth usage requirement", async () => {
    await writeAuthJson({
      google: {
        type: "api",
        key: "google-api-key",
      },
    })

    await withInstance(async () => {
      const response = await request("/usage?provider=google")
      expect(response.status).toBe(200)
      const body = await usageBody(response)
      const result = firstResult(body)
      expect(result.status).toBe("unauthenticated")
      expect(result.error?.code).toBe("missing_oauth")
      expect(result.error?.message).toContain("Google Antigravity usage requires OAuth credentials")
      expect(result.error?.message).toContain("API key auth cannot access Antigravity usage")
      expect(result.error?.message).toContain("OAuth-capable Antigravity auth plugin")
    })
  })

  test("Google Antigravity 401 during fetch reports reauth_required", async () => {
    const originalFetch = globalThis.fetch

    await writeAuthJson({
      google: {
        type: "oauth",
        access: "revoked-antigravity-token",
        refresh: "antigravity-refresh|project-123",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (input.toString() === "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels") {
        return Promise.resolve(new Response("", { status: 401 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("google")
        const response = await request("/usage?provider=google&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        expect(result.status).toBe("unauthenticated")
        expect(result.snapshot).toBeNull()
        expect(result.error?.code).toBe("reauth_required")
        expect(result.error?.retryable).toBe(false)
        expect(result.error?.message).toContain("Google Antigravity credentials expired")
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("usage route reads Google Antigravity OAuth from auth json", async () => {
    const originalFetch = globalThis.fetch
    const calls = { quota: 0 }
    const reset = "2026-05-22T00:00:00.000Z"

    await writeAuthJson({
      google: {
        type: "oauth",
        access: "antigravity-token",
        refresh: "antigravity-refresh|project-123",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      if (url === "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels") {
        calls.quota += 1
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer antigravity-token")
        expect(init?.body).toBe(JSON.stringify({ project: "project-123" }))
        return Promise.resolve(
          new Response(
            JSON.stringify({
              models: {
                "claude-sonnet-4-6": {
                  quotaInfo: { remainingFraction: 0.25, resetTime: reset },
                },
                "gemini-3.1-pro-high": {
                  quotaInfo: { remainingFraction: 0.5, resetTime: reset },
                },
                "gemini-3.5-flash": {
                  quotaInfo: { remainingFraction: 0.8, resetTime: reset },
                },
              },
            }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("google")
        const response = await request("/usage?provider=google&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        const snapshot = requireSnapshot(result)
        expect(result.provider).toBe("google")
        expect(result.status).toBe("ok")
        expect(windowByLabel(snapshot, "Claude Opus")?.usedPercent).toBe(75)
        expect(windowByLabel(snapshot, "Gemini Pro")?.usedPercent).toBe(50)
        expect(windowByLabel(snapshot, "Gemini Flash")?.usedPercent).toBe(20)
        expect(windowByLabel(snapshot, "Claude Opus")?.resetsAt).toBe(Math.floor(Date.parse(reset) / 1000))
        expect(calls.quota).toBe(1)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("usage route reads Google Antigravity cached quota from account storage", async () => {
    const originalFetch = globalThis.fetch
    const resetMs = Date.now() + 6 * 24 * 60 * 60 * 1000
    const reset = new Date(resetMs).toISOString()
    const updatedAt = 1_763_600_000_000
    let quotaCalls = 0

    await writeAuthJson({
      google: {
        type: "oauth",
        access: "",
        refresh: "antigravity-refresh|project-123|managed-456",
        expires: 0,
      },
    })
    await writeAntigravityAccountsJson({
      version: 4,
      activeIndex: 0,
      activeIndexByFamily: { claude: 0, gemini: 0 },
      accounts: [
        {
          email: "test@example.com",
          refreshToken: "antigravity-refresh",
          projectId: "project-123",
          managedProjectId: "managed-456",
          addedAt: 1,
          lastUsed: 1,
          cachedQuotaUpdatedAt: updatedAt,
          cachedQuota: {
            claude: { remainingFraction: 0.25, resetTime: reset, modelCount: 1 },
            "gemini-pro": { remainingFraction: 0.5, resetTime: reset, modelCount: 1 },
            "gemini-flash": { remainingFraction: 0.8, resetTime: reset, modelCount: 1 },
          },
        },
      ],
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (input.toString() === "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels") {
        quotaCalls += 1
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("google")
        const response = await request("/usage?provider=google&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        const snapshot = requireSnapshot(result)
        expect(result.provider).toBe("google")
        expect(result.status).toBe("ok")
        expect(windowByLabel(snapshot, "Claude Opus")?.usedPercent).toBe(75)
        expect(windowByLabel(snapshot, "Gemini Pro")?.usedPercent).toBe(50)
        expect(windowByLabel(snapshot, "Gemini Flash")?.usedPercent).toBe(20)
        expect(windowByLabel(snapshot, "Claude Opus")?.resetsAt).toBe(Math.floor(resetMs / 1000))
        expect(snapshot.updatedAt).toBe(updatedAt)
        expect(quotaCalls).toBe(0)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("usage route treats Google Antigravity rate-limit reset as exhausted quota", async () => {
    const originalFetch = globalThis.fetch
    const staleReset = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    const resetMs = Date.now() + 6 * 24 * 60 * 60 * 1000
    let quotaCalls = 0

    await writeAuthJson({
      google: {
        type: "oauth",
        access: "",
        refresh: "antigravity-refresh|project-123|managed-456",
        expires: 0,
      },
    })
    await writeAntigravityAccountsJson({
      version: 4,
      activeIndex: 0,
      activeIndexByFamily: { claude: 0, gemini: 0 },
      accounts: [
        {
          email: "test@example.com",
          refreshToken: "antigravity-refresh",
          projectId: "project-123",
          managedProjectId: "managed-456",
          addedAt: 1,
          lastUsed: 1,
          cachedQuotaUpdatedAt: 1,
          rateLimitResetTimes: { claude: resetMs },
          cachedQuota: {
            claude: { remainingFraction: 1, resetTime: staleReset, modelCount: 1 },
            "gemini-pro": { remainingFraction: 0.5, resetTime: staleReset, modelCount: 1 },
            "gemini-flash": { remainingFraction: 0.8, resetTime: staleReset, modelCount: 1 },
          },
        },
      ],
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (input.toString() === "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels") {
        quotaCalls += 1
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("google")
        const response = await request("/usage?provider=google&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        const snapshot = requireSnapshot(result)
        expect(result.provider).toBe("google")
        expect(result.status).toBe("ok")
        expect(windowByLabel(snapshot, "Claude Opus")?.usedPercent).toBe(100)
        expect(windowByLabel(snapshot, "Claude Opus")?.resetsAt).toBe(Math.floor(resetMs / 1000))
        expect(windowByLabel(snapshot, "Gemini Pro")?.usedPercent).toBe(50)
        expect(windowByLabel(snapshot, "Gemini Pro")?.resetsAt).toBe(null)
        expect(windowByLabel(snapshot, "Gemini Flash")?.usedPercent).toBe(20)
        expect(windowByLabel(snapshot, "Gemini Flash")?.resetsAt).toBe(null)
        expect(quotaCalls).toBe(0)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("expired Google Antigravity auth asks the plugin to refresh credentials", async () => {
    const originalFetch = globalThis.fetch
    let calls = 0

    await writeAuthJson({
      google: {
        type: "oauth",
        access: "expired-antigravity-token",
        refresh: "antigravity-refresh|project-123|managed-456",
        expires: 1,
      },
    })

    globalThis.fetch = ((_input: RequestInfo | URL) => {
      calls += 1
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("google")
        const response = await request("/usage?provider=google&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        expect(result.status).toBe("unauthenticated")
        expect(result.error?.code).toBe("reauth_required")
        expect(result.error?.retryable).toBe(false)
        expect(result.error?.message).toContain("Google Antigravity credentials expired")
        expect(calls).toBe(0)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("rejects inherited provider names", async () => {
    await withInstance(async () => {
      const response = await request("/usage?provider=toString")
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        results: [
          {
            provider: "tostring",
            status: "unsupported",
            snapshot: null,
            error: { code: "unsupported_provider" },
          },
        ],
      })
    })
  })

  test("server refreshes all authenticated providers", async () => {
    const originalFetch = globalThis.fetch

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "codex-refresh",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        const response = await request("/usage?refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        expect(body.results.length).toBe(1)
        expect(firstResult(body).provider).toBe("openai")
        expect(firstResult(body).status).toBe("ok")
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("explicit refresh refreshes all authenticated providers", async () => {
    const originalFetch = globalThis.fetch
    const calls = {
      openai: 0,
      anthropic: 0,
    }

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "codex-refresh",
        expires: 0,
      },
      anthropic: {
        type: "oauth",
        access: "claude-token",
        refresh: "claude-refresh",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        calls.openai += 1
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        calls.anthropic += 1
        return Promise.resolve(
          new Response(
            JSON.stringify({
              five_hour: { utilization: 10, resets_at: null },
              seven_day: { utilization: 20, resets_at: null },
              extra_usage: { is_enabled: false },
            }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        await clearUsage("anthropic")

        const response = await request("/usage?refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        expect(body.results.map((result) => result.provider)).toEqual(["anthropic", "openai"])
        expect(body.results.map((result) => result.status)).toEqual(["ok", "ok"])
        expect(calls).toEqual({ openai: 1, anthropic: 1 })
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("concurrent refresh requests share one provider fetch", async () => {
    const originalFetch = globalThis.fetch
    const calls = { count: 0 }

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "codex-refresh",
        expires: 0,
      },
    })

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        calls.count += 1
        await Bun.sleep(25)
        return new Response(JSON.stringify(openaiUsageResponse), { status: 200 })
      }
      return new Response("", { status: 404 })
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")

        const [first, second] = await Promise.all([
          request("/usage?provider=openai&refresh=true"),
          request("/usage?provider=openai&refresh=true"),
        ])

        expect(first.status).toBe(200)
        expect(second.status).toBe(200)
        expect(calls.count).toBe(1)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("concurrent refresh requests with rotated auth do not dedupe", async () => {
    const originalFetch = globalThis.fetch
    const calls = { count: 0 }
    const firstFetchStarted = Promise.withResolvers<void>()

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        calls.count += 1
        if (calls.count === 1) firstFetchStarted.resolve()
        await Bun.sleep(25)
        return new Response(JSON.stringify(openaiUsageResponse), { status: 200 })
      }
      return new Response("", { status: 404 })
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")

        await writeAuthJson({
          openai: {
            type: "oauth",
            access: "codex-token",
            refresh: "refresh-a",
            expires: 0,
          },
        })
        const firstPromise = request("/usage?provider=openai&refresh=true")

        await firstFetchStarted.promise
        await writeAuthJson({
          openai: {
            type: "oauth",
            access: "codex-token",
            refresh: "refresh-b",
            expires: 0,
          },
        })
        const secondPromise = request("/usage?provider=openai&refresh=true")

        const [first, second] = await Promise.all([firstPromise, secondPromise])
        expect(first.status).toBe(200)
        expect(second.status).toBe(200)
        expect(calls.count).toBe(2)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("copilot uses token-based copilot_internal usage with reset date", async () => {
    const originalFetch = globalThis.fetch
    const resetDate = "2026-02-01T00:00:00Z"
    const resetAt = Math.floor(new Date(resetDate).getTime() / 1000)
    const seen = { auth: "", version: "" }

    await writeAuthJson({
      "github-copilot": {
        type: "oauth",
        access: "copilot-token",
        refresh: "copilot-token",
        expires: 0,
      },
      "github-copilot-usage": {
        type: "oauth",
        access: "copilot-usage-token",
        refresh: "copilot-usage-token",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      if (url === "https://api.github.com/copilot_internal/user") {
        const headers = new Headers(init?.headers ?? {})
        seen.auth = headers.get("Authorization") ?? ""
        seen.version = headers.get("X-GitHub-Api-Version") ?? ""
        return Promise.resolve(
          new Response(
            JSON.stringify({
              token_based_billing: true,
              quota_snapshots: {
                premium_interactions: {
                  entitlement: 100,
                  remaining: 41,
                  quota_remaining: 40,
                  percent_remaining: 40,
                  quota_id: "premium",
                  overage_permitted: true,
                  token_based_billing: true,
                },
                chat: {
                  entitlement: 200,
                  remaining: 50,
                  percent_remaining: 25,
                  quota_id: "chat",
                },
              },
              copilot_plan: "copilot_for_individual",
              quota_reset_date: resetDate,
            }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("github-copilot")
        const response = await request("/usage?provider=github-copilot")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        expect(body.results.length).toBe(1)
        const result = firstResult(body)
        expect(result.status).toBe("ok")
        const snapshot = requireSnapshot(result)
        expect(windowByLabel(snapshot, "Monthly")?.usedPercent).toBe(60)
        expect(windowByLabel(snapshot, "Monthly")?.resetsAt).toBe(resetAt)
        expect(snapshot.credits?.balance).toBe("40")
        expect(snapshot.credits?.label).toBe("GitHub AI Credits")
        expect(snapshot.credits?.overagePermitted).toBe(true)
        expect(snapshot.credits?.total).toBe(100)
        expect(snapshot.credits?.used).toBe(60)
        expect(snapshot.credits?.remaining).toBe(40)
        expect(seen.auth).toBe("token copilot-usage-token")
        expect(seen.version).toBe("2026-06-01")
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("copilot fallback snapshot is served with its error and never cached", async () => {
    const originalFetch = globalThis.fetch
    let upstreamCalls = 0

    await writeAuthJson({
      "github-copilot": {
        type: "oauth",
        access: "sku=copilot_for_individual;cq=80",
        refresh: "copilot-token",
        expires: 0,
      },
      "github-copilot-usage": {
        type: "oauth",
        access: "copilot-usage-token",
        refresh: "copilot-usage-token",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (input.toString() === "https://api.github.com/copilot_internal/user") {
        upstreamCalls += 1
        return Promise.resolve(new Response("", { status: 500 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("github-copilot")
        const first = await request("/usage?provider=github-copilot")
        expect(first.status).toBe(200)
        const firstResult1 = firstResult(await usageBody(first))
        expect(firstResult1.status).toBe("ok")
        expect(firstResult1.error?.message).toContain("Copilot usage request failed")
        expect(requireSnapshot(firstResult1).credits?.balance).toBe("80")

        // The degraded token-metadata fallback must not be cached: the next
        // request retries upstream instead of serving it as fresh.
        const second = await request("/usage?provider=github-copilot")
        expect(second.status).toBe(200)
        const secondResult = firstResult(await usageBody(second))
        expect(secondResult.error?.message).toContain("Copilot usage request failed")
        expect(upstreamCalls).toBe(2)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("copilot requires usage token", async () => {
    await writeAuthJson({
      "github-copilot": {
        type: "oauth",
        access: "copilot-token",
        refresh: "copilot-token",
        expires: 0,
      },
    })

    await withInstance(async () => {
      await clearUsage("github-copilot")
      const response = await request("/usage?provider=github-copilot")
      expect(response.status).toBe(200)
      const body = await usageBody(response)
      const result = firstResult(body)
      expect(result.status).toBe("unauthenticated")
      expect(result.snapshot).toBeNull()
      expect(result.error?.code).toBe("missing_usage_token")
      expect(result.error?.message).toContain("Copilot usage requires a GitHub OAuth device token")
    })
  })

  test("fetch failure returns cached snapshot with error line", async () => {
    const originalFetch = globalThis.fetch
    let failUsage = false

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "codex-refresh",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        if (!failUsage) return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
        return Promise.resolve(new Response("", { status: 500 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        const primed = await request("/usage?provider=openai&refresh=true")
        expect(primed.status).toBe(200)
        failUsage = true

        const response = await request("/usage?provider=openai&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        expect(result.status).toBe("stale")
        expect(result.snapshot).not.toBeNull()
        expect(result.error?.code).toBe("fetch_failed")
        expect(result.error?.message).toContain("Showing cached results")
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("expired oauth with cached snapshot returns stale reauth result", async () => {
    const originalFetch = globalThis.fetch
    const calls = {
      token: 0,
      usage: 0,
    }

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "openai-refresh",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://auth.openai.com/oauth/token") {
        calls.token += 1
        return Promise.resolve(new Response("", { status: 500 }))
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        calls.usage += 1
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        const primed = await request("/usage?provider=openai&refresh=true")
        expect(primed.status).toBe(200)

        // Same identity (access/refresh unchanged), now expired: usage must not
        // refresh, and the cached snapshot is served as stale with a reauth hint.
        await writeAuthJson({
          openai: {
            type: "oauth",
            access: "codex-token",
            refresh: "openai-refresh",
            expires: 1,
          },
        })

        const refreshed = await request("/usage?provider=openai&refresh=true")
        expect(refreshed.status).toBe(200)
        const refreshedBody = await usageBody(refreshed)
        const refreshedResult = firstResult(refreshedBody)
        expect(refreshedResult.status).toBe("stale")
        expect(windowByLabel(requireSnapshot(refreshedResult), "5h")?.usedPercent).toBe(10)
        expect(refreshedResult.error?.code).toBe("reauth_required")
        expect(refreshedResult.error?.retryable).toBe(false)
        expect(refreshedResult.error?.message).toContain("Showing cached results")
        expect(calls).toEqual({ token: 0, usage: 1 })
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("token rotation sweeps orphaned usage cache records", async () => {
    const originalFetch = globalThis.fetch

    await writeAuthJson({
      openai: {
        type: "oauth",
        access: "codex-token",
        refresh: "openai-refresh",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (input.toString() === "https://chatgpt.com/backend-api/wham/usage") {
        return Promise.resolve(new Response(JSON.stringify(openaiUsageResponse), { status: 200 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("openai")
        const first = await request("/usage?provider=openai&refresh=true")
        expect(first.status).toBe(200)

        // Rotate the token: the cache identity changes and the previous record
        // must be swept instead of orphaned forever.
        await writeAuthJson({
          openai: {
            type: "oauth",
            access: "rotated-token",
            refresh: "openai-refresh",
            expires: 0,
          },
        })

        const second = await request("/usage?provider=openai&refresh=true")
        expect(second.status).toBe(200)

        const records = await fs.readdir(path.join(Global.Path.data, "storage", "usage", "openai"))
        expect(records.length).toBe(1)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("copilot fallback does not overwrite cache", async () => {
    const originalFetch = globalThis.fetch
    let failUsage = false

    await writeAuthJson({
      "github-copilot": {
        type: "oauth",
        access: "sku=copilot_for_individual;cq=80",
        refresh: "copilot-token",
        expires: 0,
      },
      "github-copilot-usage": {
        type: "oauth",
        access: "copilot-usage-token",
        refresh: "copilot-usage-token",
        expires: 0,
      },
    })

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://api.github.com/copilot_internal/user") {
        if (!failUsage) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                quota_snapshots: {
                  premium_interactions: {
                    entitlement: 100,
                    quota_remaining: 90,
                    percent_remaining: 90,
                    quota_id: "premium",
                  },
                },
              }),
              { status: 200 },
            ),
          )
        }
        return Promise.resolve(new Response("", { status: 500 }))
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      await withInstance(async () => {
        await clearUsage("github-copilot")
        const primed = await request("/usage?provider=github-copilot&refresh=true")
        expect(primed.status).toBe(200)
        failUsage = true

        const response = await request("/usage?provider=github-copilot&refresh=true")
        expect(response.status).toBe(200)
        const body = await usageBody(response)
        const result = firstResult(body)
        expect(result.status).toBe("stale")
        expect(windowByLabel(requireSnapshot(result), "Monthly")?.usedPercent).toBe(10)
        expect(result.error?.message).toContain("Copilot usage request failed")

        const cached = await request("/usage?provider=github-copilot&refresh=false")
        const cachedBody = await usageBody(cached)
        expect(windowByLabel(requireSnapshot(firstResult(cachedBody)), "Monthly")?.usedPercent).toBe(10)
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("claude usage credits map to credits", async () => {
    const originalFetch = globalThis.fetch
    const auth = {
      type: "oauth" as const,
      access: "claude-token",
      refresh: "claude-refresh",
      expires: 0,
    }

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              five_hour: { utilization: 0, resets_at: null },
              seven_day: { utilization: 50, resets_at: null },
              extra_usage: {
                is_enabled: true,
                monthly_limit: 2000,
                used_credits: 1900,
                utilization: 95,
              },
            }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      const result = await fetchClaudeUsage(auth)
      const snapshot = result.snapshot
      expect(snapshot ? windowByLabel(snapshot, "5h")?.usedPercent : undefined).toBe(0)
      expect(snapshot ? windowByLabel(snapshot, "Weekly")?.usedPercent : undefined).toBe(50)
      expect(snapshot?.credits?.balance).toBe("100")
      expect(snapshot?.credits?.hasCredits).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("claude unrecoverable auth failure suggests re-login", async () => {
    const originalFetch = globalThis.fetch
    const auth = {
      type: "oauth" as const,
      access: "claude-token",
      refresh: "claude-refresh",
      expires: 0,
    }

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = input.toString()
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "expired", details: { error_code: "token_expired" } } }), {
            status: 401,
          }),
        )
      }
      return Promise.resolve(new Response("", { status: 404 }))
    }) as typeof fetch

    try {
      const result = await fetchClaudeUsage(auth)
      expect(result.snapshot).toBeNull()
      expect(result.error?.kind).toBe("auth")
      expect(result.error?.message).toContain("opencode auth login")
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
