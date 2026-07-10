import z from "zod"
import { Option, Schema } from "effect"
import { Auth } from "../../auth"
import { iife } from "../../util/iife"
import { planTypeSchema } from "../types"
import type { CreditsSnapshot, PlanType, RateLimitWindow, UsageFetchResult } from "../types"

const endpoint = "https://chatgpt.com/backend-api/wham/usage"

type ChatgptUsageResponseWindow = {
  used_percent: number
  limit_window_seconds: number
  reset_after_seconds: number
  reset_at: number
}

type ChatgptUsageResponse = {
  plan_type: string | null
  rate_limit: {
    allowed: boolean
    limit_reached: boolean
    primary_window: ChatgptUsageResponseWindow | null
    secondary_window: ChatgptUsageResponseWindow | null
  }
  credits: {
    has_credits: boolean
    unlimited: boolean
    balance: string | null
  } | null
}

type OpenAIAuth = Extract<Auth.Info, { type: "oauth" }>

const windowSchema = z.object({
  used_percent: z.number(),
  limit_window_seconds: z.number(),
  reset_after_seconds: z.number(),
  reset_at: z.number(),
})

const responseSchema = z.object({
  plan_type: z.string().nullable(),
  rate_limit: z.object({
    allowed: z.boolean(),
    limit_reached: z.boolean(),
    primary_window: windowSchema.nullable(),
    secondary_window: windowSchema.nullable(),
  }),
  credits: z
    .object({
      has_credits: z.boolean(),
      unlimited: z.boolean(),
      balance: z.string().nullable(),
    })
    .nullable(),
}) satisfies z.ZodType<ChatgptUsageResponse>

const decodePlanType = Schema.decodeUnknownOption(planTypeSchema)

export async function fetchChatgptUsage(accessToken: string, accountId?: string): Promise<UsageFetchResult> {
  const headers = iife(() => {
    const base = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    }
    if (!accountId) return base
    return { ...base, "ChatGPT-Account-Id": accountId }
  })

  const response = await fetch(endpoint, {
    headers,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    return null
  })

  if (!response) {
    return {
      snapshot: null,
      error: fetchError("OpenAI ChatGPT", "network"),
    }
  }

  if (response.status === 401) {
    return {
      snapshot: null,
      error: {
        kind: "auth",
        message: "OpenAI ChatGPT credentials expired. Send a prompt to refresh them or run: opencode auth login",
      },
    }
  }

  if (!response.ok) {
    return {
      snapshot: null,
      error: fetchError("OpenAI ChatGPT", String(response.status)),
    }
  }

  const body = await response.json().catch(() => null)
  if (!body) {
    return {
      snapshot: null,
      error: fetchError("OpenAI ChatGPT", "empty response"),
    }
  }

  const parsed = responseSchema.safeParse(body)
  if (!parsed.success) {
    return {
      snapshot: null,
      error: fetchError("OpenAI ChatGPT", "parse failed"),
    }
  }

  const rateLimit = parsed.data.rate_limit
  const windows = [
    toWindow("5h", "5h", rateLimit.primary_window),
    toWindow("weekly", "Weekly", rateLimit.secondary_window),
  ].filter((window): window is RateLimitWindow => window !== null)
  const credits = toCredits(parsed.data.credits)
  const planType = toPlanType(parsed.data.plan_type)

  return {
    snapshot: {
      windows,
      credits,
      planType,
      updatedAt: Date.now(),
    },
  }
}

export async function fetchChatgptUsageWithAuth(auth: OpenAIAuth): Promise<UsageFetchResult> {
  if (auth.expires > 0 && Date.now() >= auth.expires) {
    return {
      snapshot: null,
      error: {
        kind: "auth",
        message: "OpenAI ChatGPT credentials expired. Send a prompt to refresh them or run: opencode auth login",
      },
    }
  }

  return fetchChatgptUsage(auth.access, auth.accountId)
}

function fetchError(provider: string, detail: string | null) {
  return {
    kind: "transient" as const,
    message: detail ? `${provider} usage request failed (${detail})` : `${provider} usage request failed`,
  }
}

function toWindow(id: string, label: string, window: ChatgptUsageResponseWindow | null): RateLimitWindow | null {
  if (!window) return null
  return {
    id,
    label,
    usedPercent: window.used_percent,
    windowMinutes: Math.round(window.limit_window_seconds / 60),
    resetsAt: window.reset_at,
  }
}

function toCredits(credits: ChatgptUsageResponse["credits"]): CreditsSnapshot | null {
  if (!credits) return null
  return {
    hasCredits: credits.has_credits,
    unlimited: credits.unlimited,
    balance: credits.balance,
    label: "Credits Balance",
  }
}

function toPlanType(value: ChatgptUsageResponse["plan_type"]): PlanType | null {
  if (!value) return null
  return Option.getOrNull(decodePlanType(value))
}
