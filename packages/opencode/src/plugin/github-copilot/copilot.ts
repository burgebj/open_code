import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import type { Model } from "@opencode-ai/sdk/v2"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { iife } from "@/util/iife"
import { CopilotModels } from "./models"
import { MessageV2 } from "@/session/message-v2"

const CLIENT_ID = "Ov23li8tweQw6odWQebz"
const API_VERSION = "2026-06-01"
const UTILITY_MODELS = ["gpt-5.4-nano", "gpt-4.1", "gpt-4o", "gpt-4o-mini"]
const COPILOT_USAGE_CLIENT_ID = "Iv1.b507a08c87ecfe98"
const COPILOT_USAGE_SCOPE = "read:user"
// The usage device token is stored as its own auth record so it never rides on
// the inference OAuth record (and the shared Auth.Oauth schema stays generic).
const COPILOT_USAGE_AUTH_KEY = "github-copilot-usage"

function warn(message: string, data?: Record<string, unknown>) {
  if (data) return console.warn(`[github-copilot] ${message}`, data)
  return console.warn(`[github-copilot] ${message}`)
}

// Add a small safety buffer when polling to avoid hitting the server
// slightly too early due to clock skew / timer drift.
const OAUTH_POLLING_SAFETY_MARGIN_MS = 3000 // 3 seconds

function normalizeDomain(url: string) {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "")
}

function apiBase(domain: string) {
  if (domain === "github.com") return "https://api.github.com"
  return `https://${domain}/api/v3`
}

function getUrls(domain: string) {
  const base = apiBase(domain)
  return {
    DEVICE_CODE_URL: `https://${domain}/login/device/code`,
    ACCESS_TOKEN_URL: `https://${domain}/login/oauth/access_token`,
    COPILOT_TOKEN_URL: `${base}/copilot_internal/v2/token`,
  }
}

type CopilotDeviceCode = {
  deviceCode: string
  userCode: string
  verificationUri: string
  interval: number
  expiresIn: number
}

async function requestCopilotDeviceCode(
  url: string,
  clientId: string,
  scope: string,
): Promise<CopilotDeviceCode | null> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": `opencode/${InstallationVersion}`,
    },
    body: JSON.stringify({
      client_id: clientId,
      scope,
    }),
  })

  if (!response.ok) return null

  const data = (await response.json()) as {
    verification_uri: string
    user_code: string
    device_code: string
    interval: number
    expires_in?: number
  }

  if (!data.device_code || !data.user_code || !data.verification_uri) return null

  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    interval: data.interval,
    expiresIn: data.expires_in ?? 0,
  }
}

async function pollCopilotDeviceToken(
  url: string,
  device: CopilotDeviceCode,
  clientId: string,
): Promise<string | null> {
  const deadline = device.expiresIn > 0 ? Date.now() + device.expiresIn * 1000 : null

  const poll = async (intervalMs: number): Promise<string | null> => {
    if (deadline && Date.now() >= deadline) return null

    const response = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": `opencode/${InstallationVersion}`,
      },
      body: JSON.stringify({
        client_id: clientId,
        device_code: device.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    })

    if (!response.ok) return null

    const data = (await response.json()) as {
      access_token?: string
      error?: string
      interval?: number
    }

    if (data.access_token) return data.access_token
    if (data.error === "authorization_pending") {
      await Bun.sleep(intervalMs + OAUTH_POLLING_SAFETY_MARGIN_MS)
      return poll(intervalMs)
    }

    if (data.error === "slow_down") {
      const next = iife(() => {
        const server = data.interval
        if (server && typeof server === "number" && server > 0) {
          return server * 1000
        }
        return (device.interval + 5) * 1000
      })
      await Bun.sleep(next + OAUTH_POLLING_SAFETY_MARGIN_MS)
      return poll(next)
    }

    if (data.error === "expired_token") return null
    if (data.error) return null

    await Bun.sleep(intervalMs + OAUTH_POLLING_SAFETY_MARGIN_MS)
    return poll(intervalMs)
  }

  return poll(device.interval * 1000)
}

type CopilotServiceTokenResponse = {
  token?: string
  access_token?: string
  expires_at?: number | string
}

type CopilotServiceToken = {
  access: string
  refresh: string
  expires: number
}

type CopilotAuth = {
  type: "oauth"
  refresh: string
  access: string
  expires: number
  accountId?: string
  enterpriseUrl?: string
}

async function fetchCopilotServiceToken(url: string, accessToken: string): Promise<CopilotServiceToken | null> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `token ${accessToken}`,
      Accept: "application/vnd.github+json",
      "Editor-Version": "vscode/1.96.2",
      "Editor-Plugin-Version": "copilot-chat/0.26.7",
      "User-Agent": `opencode/${InstallationVersion}`,
      "X-Github-Api-Version": "2025-04-01",
    },
    signal: AbortSignal.timeout(10_000),
  }).catch((error) => {
    warn("copilot service token request failed", {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  })

  if (!response) return null
  if (!response.ok) {
    const detail = await response.json().catch(() => null)
    warn("copilot service token request rejected", {
      status: response.status,
      detail,
    })
    return null
  }

  const body = (await response.json().catch(() => null)) as CopilotServiceTokenResponse | null
  if (!body) {
    warn("copilot service token response empty")
    return null
  }

  const token = iife(() => {
    if (typeof body.token === "string") return body.token
    if (typeof body.access_token === "string") return body.access_token
    return null
  })
  if (!token) {
    warn("copilot service token missing")
    return null
  }

  // The refresh slot always keeps the GitHub device token that minted this
  // service token; it is the durable credential the next exchange needs.
  const refresh = accessToken
  const expires = iife(() => {
    const value = body.expires_at
    if (typeof value === "number") return epoch(value)
    if (typeof value === "string") {
      const parsed = Number.parseInt(value, 10)
      if (!Number.isNaN(parsed)) return epoch(parsed)
      const ms = new Date(value).getTime()
      if (!Number.isNaN(ms)) return ms
    }
    return 0
  })

  return {
    access: token,
    refresh,
    expires,
  }
}

function epoch(value: number) {
  if (value < 1_000_000_000_000) return value * 1000
  return value
}

function base(enterpriseUrl?: string) {
  return enterpriseUrl ? `https://copilot-api.${normalizeDomain(enterpriseUrl)}` : "https://api.githubcopilot.com"
}

// Check if a message is a synthetic user msg used to attach an image from a tool call
function imgMsg(msg: any): boolean {
  if (msg?.role !== "user") return false

  // Handle the 3 api formats

  const content = msg.content
  if (typeof content === "string") return content === MessageV2.SYNTHETIC_ATTACHMENT_PROMPT
  if (!Array.isArray(content)) return false
  return content.some(
    (part: any) =>
      (part?.type === "text" || part?.type === "input_text") && part.text === MessageV2.SYNTHETIC_ATTACHMENT_PROMPT,
  )
}

function fix(model: Model, url: string): Model {
  return {
    ...model,
    api: {
      ...model.api,
      url,
      npm: "@ai-sdk/github-copilot",
    },
  }
}

export async function CopilotAuthPlugin(input: PluginInput): Promise<Hooks> {
  const sdk = input.client
  let models: Record<string, Model> = {}

  async function refreshServiceAuth(info: CopilotAuth) {
    if (info.expires <= 0 || info.expires > Date.now() + 60_000) return info

    const serviceToken = await fetchCopilotServiceToken(
      getUrls(info.enterpriseUrl ?? "github.com").COPILOT_TOKEN_URL,
      info.refresh,
    )
    if (!serviceToken) return info

    const next = {
      type: "oauth" as const,
      access: serviceToken.access,
      refresh: serviceToken.refresh,
      expires: serviceToken.expires,
      ...(info.accountId ? { accountId: info.accountId } : {}),
      ...(info.enterpriseUrl ? { enterpriseUrl: info.enterpriseUrl } : {}),
    }
    await input.client.auth.set({ path: { id: "github-copilot" }, body: next }).catch((error) => {
      warn("failed to persist refreshed copilot service token", {
        error: error instanceof Error ? error.message : String(error),
      })
    })
    return next
  }

  return {
    provider: {
      id: "github-copilot",
      async models(provider, ctx) {
        if (ctx.auth?.type !== "oauth") {
          models = {}
          return Object.fromEntries(Object.entries(provider.models).map(([id, model]) => [id, fix(model, base())]))
        }

        const auth = await refreshServiceAuth(ctx.auth)

        return CopilotModels.get(
          base(auth.enterpriseUrl),
          {
            ...(provider.options?.headers as Record<string, string> | undefined),
            Authorization: `Bearer ${auth.access}`,
            "User-Agent": `opencode/${InstallationVersion}`,
            "X-GitHub-Api-Version": API_VERSION,
          },
          provider.models,
        )
          .then((result) => {
            models = result.models
            return Object.fromEntries(
              Object.entries(result.models).filter(([, model]) => result.pickerEnabled.has(model.api.id)),
            )
          })
          .catch((error) => {
            models = {}
            return Object.fromEntries(
              Object.entries(provider.models).map(([id, model]) => [id, fix(model, base(auth.enterpriseUrl))]),
            )
          })
      },
    },
    auth: {
      provider: "github-copilot",
      async loader(getAuth) {
        const info = await getAuth()
        if (!info || info.type !== "oauth") return {}

        return {
          apiKey: "",
          async fetch(request: RequestInfo | URL, init?: RequestInit) {
            const info = await getAuth()
            if (info.type !== "oauth") return fetch(request, init)
            const auth = await refreshServiceAuth(info)

            const url = request instanceof URL ? request.href : typeof request === "string" ? request : request.url
            const { isVision, isAgent } = iife(() => {
              try {
                const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body

                // Completions API
                if (body?.messages && url.includes("completions")) {
                  const last = body.messages[body.messages.length - 1]
                  return {
                    isVision: body.messages.some(
                      (msg: any) =>
                        Array.isArray(msg.content) && msg.content.some((part: any) => part.type === "image_url"),
                    ),
                    isAgent: last?.role !== "user" || imgMsg(last),
                  }
                }

                // Responses API
                if (body?.input) {
                  const last = body.input[body.input.length - 1]
                  return {
                    isVision: body.input.some(
                      (item: any) =>
                        Array.isArray(item?.content) && item.content.some((part: any) => part.type === "input_image"),
                    ),
                    isAgent: last?.role !== "user" || imgMsg(last),
                  }
                }

                // Messages API
                if (body?.messages) {
                  const last = body.messages[body.messages.length - 1]
                  const hasNonToolCalls =
                    Array.isArray(last?.content) && last.content.some((part: any) => part?.type !== "tool_result")
                  return {
                    isVision: body.messages.some(
                      (item: any) =>
                        Array.isArray(item?.content) &&
                        item.content.some(
                          (part: any) =>
                            part?.type === "image" ||
                            // images can be nested inside tool_result content
                            (part?.type === "tool_result" &&
                              Array.isArray(part?.content) &&
                              part.content.some((nested: any) => nested?.type === "image")),
                        ),
                    ),
                    isAgent: !(last?.role === "user" && hasNonToolCalls) || imgMsg(last),
                  }
                }
              } catch {}
              return { isVision: false, isAgent: false }
            })

            const headers: Record<string, string> = {
              "x-initiator": isAgent ? "agent" : "user",
              ...(init?.headers as Record<string, string>),
              "User-Agent": `opencode/${InstallationVersion}`,
              Authorization: `Bearer ${auth.access}`,
              "Openai-Intent": "conversation-edits",
            }

            if (isVision) {
              headers["Copilot-Vision-Request"] = "true"
            }

            delete headers["x-api-key"]
            delete headers["authorization"]

            return fetch(request, {
              ...init,
              headers,
            })
          },
        }
      },
      methods: [
        {
          type: "oauth",
          label: "Login with GitHub Copilot",
          prompts: [
            {
              type: "select",
              key: "deploymentType",
              message: "Select GitHub deployment type",
              options: [
                {
                  label: "GitHub.com",
                  value: "github.com",
                  hint: "Public",
                },
                {
                  label: "GitHub Enterprise",
                  value: "enterprise",
                  hint: "Data residency or self-hosted",
                },
              ],
            },
            {
              type: "text",
              key: "enterpriseUrl",
              message: "Enter your GitHub Enterprise URL or domain",
              placeholder: "company.ghe.com or https://company.ghe.com",
              when: { key: "deploymentType", op: "eq", value: "enterprise" },
              validate: (value) => {
                if (!value) return "URL or domain is required"
                try {
                  const url = value.includes("://") ? new URL(value) : new URL(`https://${value}`)
                  if (!url.hostname) return "Please enter a valid URL or domain"
                  return undefined
                } catch {
                  return "Please enter a valid URL (e.g., company.ghe.com or https://company.ghe.com)"
                }
              },
            },
            {
              type: "select",
              key: "usageTracking",
              message: "Enable Copilot usage tracking?",
              options: [
                {
                  label: "No",
                  value: "no",
                  hint: "Inference only",
                },
                {
                  label: "Yes",
                  value: "yes",
                  hint: "Requires one extra GitHub device login",
                },
              ],
            },
          ],
          async authorize(inputs = {}) {
            const deploymentType = inputs.deploymentType || "github.com"
            const usageTracking = inputs.usageTracking === "yes"

            let domain = "github.com"

            if (deploymentType === "enterprise") {
              const enterpriseUrl = inputs.enterpriseUrl
              domain = normalizeDomain(enterpriseUrl!)
            }

            const urls = getUrls(domain)

            const deviceData = await requestCopilotDeviceCode(urls.DEVICE_CODE_URL, CLIENT_ID, "read:user")
            if (!deviceData) throw new Error("Failed to initiate device authorization")
            const usageDeviceData = usageTracking
              ? await requestCopilotDeviceCode(
                  urls.DEVICE_CODE_URL,
                  COPILOT_USAGE_CLIENT_ID,
                  COPILOT_USAGE_SCOPE,
                ).catch(() => null)
              : null
            if (usageTracking && !usageDeviceData) warn("copilot usage device authorization unavailable")

            return {
              url: deviceData.verificationUri,
              instructions: [
                `Enter code: ${deviceData.userCode}`,
                usageDeviceData ? `Then enter usage tracking code: ${usageDeviceData.userCode}` : undefined,
              ]
                .filter(Boolean)
                .join("\n"),
              method: "auto" as const,
              async callback() {
                const deviceToken = await pollCopilotDeviceToken(urls.ACCESS_TOKEN_URL, deviceData, CLIENT_ID)
                if (!deviceToken) return { type: "failed" as const }

                const serviceToken = await fetchCopilotServiceToken(urls.COPILOT_TOKEN_URL, deviceToken)
                const accessToken = serviceToken?.access ?? deviceToken
                const refreshToken = serviceToken?.refresh ?? deviceToken
                const expires = serviceToken?.expires ?? 0
                const result: {
                  type: "success"
                  refresh: string
                  access: string
                  expires: number
                  provider?: string
                  enterpriseUrl?: string
                } = {
                  type: "success",
                  refresh: refreshToken,
                  access: accessToken,
                  expires,
                }

                if (deploymentType === "enterprise") {
                  result.enterpriseUrl = domain
                }
                if (usageDeviceData) {
                  const usageToken = await pollCopilotDeviceToken(
                    urls.ACCESS_TOKEN_URL,
                    usageDeviceData,
                    COPILOT_USAGE_CLIENT_ID,
                  ).catch((error) => {
                    warn("copilot usage token polling failed", {
                      error: error instanceof Error ? error.message : String(error),
                    })
                    return null
                  })
                  if (usageToken) {
                    await input.client.auth
                      .set({
                        path: { id: COPILOT_USAGE_AUTH_KEY },
                        body: { type: "oauth", access: usageToken, refresh: usageToken, expires: 0 },
                      })
                      .catch((error) => {
                        warn("failed to persist copilot usage token", {
                          error: error instanceof Error ? error.message : String(error),
                        })
                      })
                  }
                }
                return result
              },
            }
          },
        },
      ],
    },
    "chat.params": async (incoming, output) => {
      if (!incoming.model.providerID.includes("github-copilot")) return

      // Match github copilot cli, omit maxOutputTokens for gpt models
      if (incoming.model.api.id.includes("gpt")) {
        output.maxOutputTokens = undefined
      }

      // GitHub Copilot's /v1/messages shim rejects the GA `eager_input_streaming`
      // field on tool definitions ("Extra inputs are not permitted"). Opt out of
      // the @ai-sdk/anthropic default so it stops injecting the field.
      if (incoming.model.api.npm === "@ai-sdk/anthropic") {
        output.options.toolStreaming = false
      }
    },
    "experimental.provider.small_model": async (incoming, output) => {
      if (incoming.provider.id !== "github-copilot") return
      // GitHub exposes utility models for title generation without including them in the picker.
      output.model = UTILITY_MODELS.map((id) => models[id]).find((model) => model !== undefined)
    },
    "chat.headers": async (incoming, output) => {
      if (!incoming.model.providerID.includes("github-copilot")) return

      output.headers["X-GitHub-Api-Version"] = API_VERSION
      if (incoming.agent === "title") {
        output.headers["X-Interaction-Type"] = "agent-session-name-generation"
      }

      if (incoming.model.api.npm === "@ai-sdk/anthropic") {
        output.headers["anthropic-beta"] = "interleaved-thinking-2025-05-14"
      }

      const parts = await sdk.session
        .message({
          path: {
            id: incoming.message.sessionID,
            messageID: incoming.message.id,
          },
          query: {
            directory: input.directory,
          },
          throwOnError: true,
        })
        .catch(() => undefined)

      if (
        parts?.data.parts?.some(
          (part) =>
            part.type === "compaction" ||
            // Auto-compaction resumes via a synthetic user text part. Treat only
            // that marked followup as agent-initiated so manual prompts stay user-initiated.
            (part.type === "text" && part.synthetic && part.metadata?.compaction_continue === true),
        )
      ) {
        output.headers["x-initiator"] = "agent"
        return
      }

      const session = await sdk.session
        .get({
          path: {
            id: incoming.sessionID,
          },
          query: {
            directory: input.directory,
          },
          throwOnError: true,
        })
        .catch(() => undefined)
      if (!session || !session.data.parentID) return
      // mark subagent sessions as agent initiated matching standard that other copilot tools have
      output.headers["x-initiator"] = "agent"
    },
  }
}
