import { Schema } from "effect"

export const planTypeSchema = Schema.Literals([
  "guest",
  "free",
  "go",
  "plus",
  "pro",
  "free_workspace",
  "team",
  "business",
  "education",
  "quorum",
  "k12",
  "enterprise",
  "edu",
] as const)
export type PlanType = Schema.Schema.Type<typeof planTypeSchema>

export const rateLimitWindowSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  usedPercent: Schema.Finite,
  windowMinutes: Schema.NullOr(Schema.Finite),
  resetsAt: Schema.NullOr(Schema.Finite),
})
export type RateLimitWindow = Schema.Schema.Type<typeof rateLimitWindowSchema>

export const creditsSnapshotSchema = Schema.Struct({
  hasCredits: Schema.Boolean,
  unlimited: Schema.Boolean,
  balance: Schema.NullOr(Schema.String),
  label: Schema.optional(Schema.String),
  overagePermitted: Schema.optional(Schema.Boolean),
  total: Schema.optional(Schema.NullOr(Schema.Finite)),
  used: Schema.optional(Schema.NullOr(Schema.Finite)),
  remaining: Schema.optional(Schema.NullOr(Schema.Finite)),
})
export type CreditsSnapshot = Schema.Schema.Type<typeof creditsSnapshotSchema>

export const snapshotSchema = Schema.Struct({
  windows: Schema.Array(rateLimitWindowSchema),
  credits: Schema.NullOr(creditsSnapshotSchema),
  planType: Schema.NullOr(planTypeSchema),
  updatedAt: Schema.Finite,
})
export type Snapshot = Schema.Schema.Type<typeof snapshotSchema>

// Provider fetchers never refresh or persist credentials: a usage read must not
// race the inference plugins' token refresh (rotating refresh tokens can revoke
// the family on reuse). Expired or rejected credentials surface as kind "auth".
export type UsageFetchError = {
  message: string
  // "transient" errors may succeed on retry without user action; "auth" errors
  // need inference to refresh the token or a re-login.
  kind: "transient" | "auth"
}

export type UsageFetchResult = {
  snapshot: Snapshot | null
  error?: UsageFetchError
}
