import z from "zod"
import { Auth } from "../../auth"
import { iife } from "../../util/iife"
import type { CreditsSnapshot, RateLimitWindow, UsageFetchResult } from "../types"

const usageEndpoint = "https://api.anthropic.com/api/oauth/usage"

type ClaudeUsageWindow = {
  utilization: number
  resets_at: string | null
}

type ClaudeUsageResponse = {
  five_hour?: ClaudeUsageWindow | null
  seven_day?: ClaudeUsageWindow | null
  extra_usage?: {
    is_enabled?: boolean | null
    monthly_limit?: number | null
    used_credits?: number | null
    utilization?: number | null
  } | null
}

type ClaudeAuth = Extract<Auth.Info, { type: "oauth" }>

const windowSchema = z.object({
  utilization: z.number(),
  resets_at: z.string().nullable(),
})

const responseSchema = z.object({
  five_hour: windowSchema.nullish(),
  seven_day: windowSchema.nullish(),
  extra_usage: z
    .object({
      is_enabled: z.boolean().nullish(),
      monthly_limit: z.number().nullish(),
      used_credits: z.number().nullish(),
      utilization: z.number().nullish(),
    })
    .nullish(),
}) satisfies z.ZodType<ClaudeUsageResponse>

const reauthError = {
  kind: "auth" as const,
  message: "Claude credentials expired. Send a prompt to refresh them or run: opencode auth login",
}

export async function fetchClaudeUsage(auth: ClaudeAuth): Promise<UsageFetchResult> {
  if (auth.expires > 0 && Date.now() >= auth.expires) {
    return { snapshot: null, error: reauthError }
  }

  const response = await requestUsage(auth.access)
  if (!response) {
    return {
      snapshot: null,
      error: fetchError("Claude", "network"),
    }
  }

  if (response.status === 401) {
    return { snapshot: null, error: reauthError }
  }

  if (!response.ok) {
    return {
      snapshot: null,
      error: fetchError("Claude", String(response.status)),
    }
  }

  const body = await response.json().catch(() => null)
  if (!body) {
    return {
      snapshot: null,
      error: fetchError("Claude", "empty response"),
    }
  }

  const parsed = responseSchema.safeParse(body)
  if (!parsed.success) {
    return {
      snapshot: null,
      error: fetchError("Claude", "parse failed"),
    }
  }

  const data = parsed.data
  const windows = [
    toWindow("5h", "5h", data.five_hour, 5 * 60),
    toWindow("weekly", "Weekly", data.seven_day, 7 * 24 * 60),
  ].filter((window): window is RateLimitWindow => window !== null)
  const credits = toCredits(data.extra_usage)

  return {
    snapshot: {
      windows,
      credits,
      planType: null,
      updatedAt: Date.now(),
    },
  }
}

async function requestUsage(accessToken: string): Promise<Response | null> {
  return fetch(usageEndpoint, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    return null
  })
}

function fetchError(provider: string, detail: string | null) {
  return {
    kind: "transient" as const,
    message: detail ? `${provider} usage request failed (${detail})` : `${provider} usage request failed`,
  }
}

function toWindow(
  id: string,
  label: string,
  window: ClaudeUsageWindow | null | undefined,
  windowMinutes: number | null,
): RateLimitWindow | null {
  if (!window) return null

  const resetsAt = iife(() => {
    if (!window.resets_at) return null
    const ms = new Date(window.resets_at).getTime()
    if (Number.isNaN(ms)) return null
    return Math.floor(ms / 1000)
  })

  return {
    id,
    label,
    usedPercent: window.utilization,
    windowMinutes,
    resetsAt,
  }
}

function toCredits(extra: ClaudeUsageResponse["extra_usage"]): CreditsSnapshot | null {
  if (!extra) return null
  if (extra.is_enabled === false) return null

  const limit = typeof extra.monthly_limit === "number" ? extra.monthly_limit : null
  const used = typeof extra.used_credits === "number" ? extra.used_credits : null
  if (limit !== null && used !== null) {
    const remaining = Math.max(0, Math.round((limit - used) * 100) / 100)
    return {
      hasCredits: remaining > 0,
      unlimited: false,
      balance: String(remaining),
      label: "Usage Credits",
    }
  }

  const utilization = typeof extra.utilization === "number" ? extra.utilization : null
  if (utilization !== null) {
    return {
      hasCredits: utilization < 100,
      unlimited: false,
      balance: null,
      label: "Usage Credits",
    }
  }

  return null
}
