import { describe, expect, test } from "bun:test"
import { CopilotAuthPlugin } from "../../src/plugin/github-copilot/copilot"
import type { PluginInput } from "@opencode-ai/plugin"

const CLIENT_ID = "Ov23li8tweQw6odWQebz"
const USAGE_CLIENT_ID = "Iv1.b507a08c87ecfe98"
const USAGE_AUTH_KEY = "github-copilot-usage"

type AuthWrite = { path?: { id?: string }; body?: { access?: string } }

function usageWrites(writes: AuthWrite[]) {
  return writes.filter((write) => write.path?.id === USAGE_AUTH_KEY)
}

function createInput(onAuthSet?: (input: unknown) => void): PluginInput {
  return {
    client: {
      auth: {
        set: async (input: unknown) => {
          onAuthSet?.(input)
          return {}
        },
      },
      session: {
        get: async () => ({ data: { parentID: null } }),
      },
    } as unknown as PluginInput["client"],
    project: {} as PluginInput["project"],
    directory: "/",
    worktree: "/",
    experimental_workspace: {
      register: () => {},
    },
    serverUrl: new URL("http://localhost"),
    $: Bun.$,
  }
}

function mockCopilotDeviceFlow(options: {
  usageToken?: string | null
  usageDeviceUnavailable?: boolean
  usageNetworkError?: boolean
  usagePending?: boolean
  usageInterval?: number
  mainToken?: string | null
  serviceAccessToken?: string
  serviceRefreshToken?: string
  onUsagePoll?: () => void
}) {
  const originalFetch = globalThis.fetch

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString()
    const body = init?.body ? JSON.parse(init.body.toString()) : {}

    if (url.endsWith("/login/device/code")) {
      if (body.client_id === CLIENT_ID) {
        return new Response(
          JSON.stringify({
            verification_uri: "https://github.com/login/device",
            user_code: "MAIN-CODE",
            device_code: "main-device",
            interval: 1,
            expires_in: 600,
          }),
          { status: 200 },
        )
      }
      if (body.client_id === USAGE_CLIENT_ID) {
        if (options.usageDeviceUnavailable) {
          return new Response("", { status: 500 })
        }
        return new Response(
          JSON.stringify({
            verification_uri: "https://github.com/login/device",
            user_code: "USAGE-CODE",
            device_code: "usage-device",
            interval: options.usageInterval ?? 1,
            expires_in: 600,
          }),
          { status: 200 },
        )
      }
    }

    if (url.endsWith("/login/oauth/access_token")) {
      if (body.client_id === CLIENT_ID) {
        if (options.mainToken === null) {
          return new Response(JSON.stringify({ error: "expired_token" }), { status: 200 })
        }
        return new Response(JSON.stringify({ access_token: options.mainToken ?? "device-token" }), { status: 200 })
      }
      if (body.client_id === USAGE_CLIENT_ID) {
        options.onUsagePoll?.()
        if (options.usageNetworkError) {
          throw new Error("usage poll network failure")
        }
        if (options.usagePending) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 })
        }
        if (options.usageToken) {
          return new Response(JSON.stringify({ access_token: options.usageToken }), { status: 200 })
        }
        return new Response(JSON.stringify({ error: "expired_token" }), { status: 200 })
      }
    }

    if (url.endsWith("/copilot_internal/v2/token")) {
      if (options.serviceAccessToken || options.serviceRefreshToken) {
        return new Response(
          JSON.stringify({
            access_token: options.serviceAccessToken ?? "service-token",
            refresh_token: options.serviceRefreshToken,
            expires_at: Math.floor((Date.now() + 3_600_000) / 1000),
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ token: "service-token" }), { status: 200 })
    }

    return new Response("", { status: 404 })
  }) as typeof fetch

  return () => {
    globalThis.fetch = originalFetch
  }
}

describe("Copilot auth", () => {
  test("completes main login without usage token when usage tracking is not enabled", async () => {
    const restore = mockCopilotDeviceFlow({ usageToken: "usage-token" })
    const writes: AuthWrite[] = []
    try {
      const hooks = await CopilotAuthPlugin(createInput((write) => writes.push(write as AuthWrite)))
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({})
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")
      expect(authorizeResult.instructions).toBe("Enter code: MAIN-CODE")

      const result = await authorizeResult.callback()
      if (result.type !== "success") throw new Error("Expected success")
      if (!("access" in result)) throw new Error("Expected access token")

      expect(result.access).toBe("service-token")
      expect(usageWrites(writes)).toHaveLength(0)
    } finally {
      restore()
    }
  })

  test("stores usage token as its own auth record when usage tracking is enabled", async () => {
    const restore = mockCopilotDeviceFlow({ usageToken: "usage-token" })
    const writes: AuthWrite[] = []
    try {
      const hooks = await CopilotAuthPlugin(createInput((write) => writes.push(write as AuthWrite)))
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({ usageTracking: "yes" })
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")
      expect(authorizeResult.instructions).toBe("Enter code: MAIN-CODE\nThen enter usage tracking code: USAGE-CODE")

      const result = await authorizeResult.callback()
      if (result.type !== "success") throw new Error("Expected success")
      if (!("access" in result)) throw new Error("Expected access token")
      expect(usageWrites(writes)).toHaveLength(1)
      expect(usageWrites(writes)[0]).toMatchObject({
        path: { id: USAGE_AUTH_KEY },
        body: { type: "oauth", access: "usage-token" },
      })
    } finally {
      restore()
    }
  })

  test("login succeeds without usage record when usage device flow expires", async () => {
    const restore = mockCopilotDeviceFlow({ usageToken: null })
    const writes: AuthWrite[] = []
    try {
      const hooks = await CopilotAuthPlugin(createInput((write) => writes.push(write as AuthWrite)))
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({ usageTracking: "yes" })
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")

      const result = await authorizeResult.callback()
      expect(result.type).toBe("success")
      if (result.type !== "success" || !("access" in result)) throw new Error("Expected oauth success")
      expect(usageWrites(writes)).toHaveLength(0)
    } finally {
      restore()
    }
  })

  test("login proceeds when usage device authorization is unavailable", async () => {
    const restore = mockCopilotDeviceFlow({ usageDeviceUnavailable: true })
    const writes: AuthWrite[] = []
    try {
      const hooks = await CopilotAuthPlugin(createInput((write) => writes.push(write as AuthWrite)))
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({ usageTracking: "yes" })
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")
      expect(authorizeResult.instructions).toBe("Enter code: MAIN-CODE")

      const result = await authorizeResult.callback()
      expect(result.type).toBe("success")
      if (result.type !== "success" || !("access" in result)) throw new Error("Expected oauth success")
      expect(usageWrites(writes)).toHaveLength(0)
    } finally {
      restore()
    }
  })

  test("login succeeds without usage record when usage polling errors", async () => {
    const restore = mockCopilotDeviceFlow({ usageNetworkError: true })
    const writes: AuthWrite[] = []
    try {
      const hooks = await CopilotAuthPlugin(createInput((write) => writes.push(write as AuthWrite)))
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({ usageTracking: "yes" })
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")

      const result = await authorizeResult.callback()
      expect(result.type).toBe("success")
      if (result.type !== "success" || !("access" in result)) throw new Error("Expected oauth success")
      expect(usageWrites(writes)).toHaveLength(0)
    } finally {
      restore()
    }
  })

  test("main auth does not start usage polling before opt-in", async () => {
    let polls = 0
    const restore = mockCopilotDeviceFlow({
      usagePending: true,
      usageInterval: 0,
      onUsagePoll: () => {
        polls += 1
      },
    })
    try {
      const hooks = await CopilotAuthPlugin(createInput())
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({})
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")

      const result = await authorizeResult.callback()
      expect(result.type).toBe("success")

      expect(polls).toBe(0)
    } finally {
      restore()
    }
  })

  test("loader fetch uses access token when tokens diverge", async () => {
    const restore = mockCopilotDeviceFlow({
      serviceAccessToken: "service-access",
      serviceRefreshToken: "service-refresh",
    })
    try {
      const hooks = await CopilotAuthPlugin(createInput())
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({})
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")

      const result = await authorizeResult.callback()
      if (result.type !== "success") throw new Error("Expected success")
      if (!("access" in result)) throw new Error("Expected access token")

      expect(result.access).toBe("service-access")
      // The refresh slot always keeps the GitHub device token, even when the
      // service-token endpoint returns a refresh_token of its own.
      expect(result.refresh).toBe("device-token")
      expect(result.expires).toBeGreaterThan(Date.now())

      const loader = hooks.auth?.loader
      if (!loader) throw new Error("Missing auth loader")

      const loaded = await loader(
        async () => ({
          type: "oauth",
          access: result.access,
          refresh: result.refresh,
          expires: result.expires,
        }),
        { models: {} } as any,
      )
      if (!loaded.fetch) throw new Error("Missing loader fetch")

      const previousFetch = globalThis.fetch
      let authHeader = ""
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        authHeader = new Headers(init?.headers ?? {}).get("Authorization") ?? ""
        return new Response("{}", { status: 200 })
      }) as typeof fetch

      try {
        await loaded.fetch("https://api.githubcopilot.com/v1/completions", {
          body: JSON.stringify({
            messages: [
              {
                role: "user",
                content: "hello",
              },
            ],
          }),
        })
      } finally {
        globalThis.fetch = previousFetch
      }

      expect(authHeader).toBe("Bearer service-access")
    } finally {
      restore()
    }
  })

  test("loader refreshes an expired service token before fetching", async () => {
    const authWrites: unknown[] = []
    const hooks = await CopilotAuthPlugin(createInput((input) => authWrites.push(input)))
    const loader = hooks.auth?.loader
    if (!loader) throw new Error("Missing auth loader")

    const loaded = await loader(
      async () => ({
        type: "oauth",
        access: "expired-service",
        refresh: "device-token",
        expires: 1,
      }),
      { models: {} } as any,
    )
    if (!loaded.fetch) throw new Error("Missing loader fetch")

    const previousFetch = globalThis.fetch
    let serviceAuthHeader = ""
    let chatAuthHeader = ""
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      if (url.endsWith("/copilot_internal/v2/token")) {
        serviceAuthHeader = new Headers(init?.headers ?? {}).get("Authorization") ?? ""
        return new Response(
          JSON.stringify({
            access_token: "fresh-service",
            refresh_token: "fresh-device-token",
            expires_at: Math.floor((Date.now() + 3_600_000) / 1000),
          }),
          { status: 200 },
        )
      }

      chatAuthHeader = new Headers(init?.headers ?? {}).get("Authorization") ?? ""
      return new Response("{}", { status: 200 })
    }) as typeof fetch

    try {
      await loaded.fetch("https://api.githubcopilot.com/v1/completions", {
        body: JSON.stringify({
          messages: [
            {
              role: "user",
              content: "hello",
            },
          ],
        }),
      })
    } finally {
      globalThis.fetch = previousFetch
    }

    expect(serviceAuthHeader).toBe("token device-token")
    expect(chatAuthHeader).toBe("Bearer fresh-service")
    expect(authWrites).toHaveLength(1)
    expect(authWrites[0]).toMatchObject({
      path: { id: "github-copilot" },
      body: {
        type: "oauth",
        access: "fresh-service",
        refresh: "device-token",
      },
    })
  })

  test("models hook uses access token when tokens diverge", async () => {
    const restore = mockCopilotDeviceFlow({
      serviceAccessToken: "service-access",
      serviceRefreshToken: "service-refresh",
    })
    try {
      const hooks = await CopilotAuthPlugin(createInput())
      const provider = hooks.provider
      if (!provider?.models) throw new Error("Missing provider models hook")

      const previousFetch = globalThis.fetch
      let authHeader = ""
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        authHeader = new Headers(init?.headers ?? {}).get("Authorization") ?? ""
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }) as typeof fetch

      try {
        await provider.models(
          {
            models: {},
          } as any,
          {
            auth: {
              type: "oauth",
              access: "service-access",
              refresh: "service-refresh",
              expires: 0,
            },
          } as any,
        )
      } finally {
        globalThis.fetch = previousFetch
      }

      expect(authHeader).toBe("Bearer service-access")
    } finally {
      restore()
    }
  })

  test("enterprise login keeps github-copilot provider and stores enterprise url", async () => {
    const restore = mockCopilotDeviceFlow({ usageToken: "usage-token" })
    const writes: AuthWrite[] = []
    try {
      const hooks = await CopilotAuthPlugin(createInput((write) => writes.push(write as AuthWrite)))
      const method = hooks.auth?.methods[0]
      const authorize = method?.authorize
      if (!authorize) throw new Error("Missing authorize handler")

      const authorizeResult = await authorize({
        deploymentType: "enterprise",
        enterpriseUrl: "https://company.ghe.com",
        usageTracking: "yes",
      })
      if (!("callback" in authorizeResult)) throw new Error("Expected oauth authorize result")
      if (authorizeResult.method !== "auto") throw new Error("Expected auto OAuth flow")

      const result = await authorizeResult.callback()
      if (result.type !== "success") throw new Error("Expected success")
      if (!("access" in result)) throw new Error("Expected access token")

      expect(result.provider).toBeUndefined()
      expect(result.enterpriseUrl).toBe("company.ghe.com")
      expect(usageWrites(writes)).toHaveLength(1)
      expect(usageWrites(writes)[0].body?.access).toBe("usage-token")
    } finally {
      restore()
    }
  })
})
