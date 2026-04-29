export type UsageWindow = {
  id: string
  label: string
  usedPercent: number
  windowMinutes: number | null
  resetsAt: number | null
}

export type UsageSnapshot = {
  windows: UsageWindow[]
  credits: {
    hasCredits: boolean
    unlimited: boolean
    balance: string | null
    label?: string
    overagePermitted?: boolean
    total?: number | null
    used?: number | null
    remaining?: number | null
  } | null
  planType: string | null
  updatedAt: number
}

export type UsageResultError = {
  code:
    | "fetch_failed"
    | "missing_auth"
    | "missing_oauth"
    | "missing_usage_token"
    | "reauth_required"
    | "unsupported_provider"
  message: string
  retryable: boolean
}

export type UsageProviderResult = {
  provider: string
  displayName: string
  status: "ok" | "stale" | "unavailable" | "unauthenticated" | "unsupported"
  snapshot: UsageSnapshot | null
  error?: UsageResultError
}

export type UsageEntry = UsageProviderResult & { snapshot: UsageSnapshot }

export type UsageResult = {
  results: UsageProviderResult[]
}

export function hasUsageSnapshot(result: UsageProviderResult): result is UsageEntry {
  return result.snapshot !== null
}
