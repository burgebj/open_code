import type { Auth } from "@/auth"
import { fetchAntigravityUsageWithAuth } from "./providers/antigravity"
import { fetchClaudeUsage } from "./providers/anthropic"
import { fetchCopilotUsage } from "./providers/github-copilot"
import { fetchChatgptUsageWithAuth } from "./providers/openai"
import type { UsageFetchResult } from "./types"

type OAuthAuth = Extract<Auth.Info, { type: "oauth" }>

// Some providers need a second credential to read usage that is unrelated to
// inference (e.g. Copilot's GitHub device token). It is stored as its own auth
// record so it never pollutes the shared OAuth schema used for inference.
export type UsageSecondaryAuth = {
  key: string
  requiredMessage?: string
}

export type UsageFetchInput = {
  auth: OAuthAuth
  secondary: Auth.Info | null
}

export type UsageProviderInfo = {
  authKeys: readonly string[]
  cacheIdentity?: (input: { auth: OAuthAuth; secondary: Auth.Info | null }) => readonly string[]
  displayName: string
  fetch: (input: UsageFetchInput) => Promise<UsageFetchResult>
  allowMissingAccess?: boolean
  oauthRequiredMessage?: string
  requiresOAuth: boolean
  secondary?: UsageSecondaryAuth
}

export function secondaryAuthToken(info: Auth.Info | null | undefined): string | null {
  if (!info) return null
  if (info.type === "oauth") return info.access || null
  if (info.type === "wellknown") return info.token || null
  if (info.type === "api") return info.key || null
  return null
}

// Providers are listed in alphabetical order by company name. Display order
// follows this declaration order end-to-end (see usage/usage.ts getAuthenticatedProviders
// and the HttpApi usage handler response mapping, both preserve order).
export const usageProviders = {
  anthropic: {
    authKeys: ["anthropic"],
    displayName: "Anthropic Claude",
    fetch: ({ auth }: UsageFetchInput) => fetchClaudeUsage(auth),
    oauthRequiredMessage:
      "Claude usage requires Anthropic OAuth credentials. Anthropic API key auth cannot access Claude usage; authenticate with an OAuth-capable Claude plugin.",
    requiresOAuth: true,
  },
  "github-copilot": {
    authKeys: ["github-copilot"],
    displayName: "GitHub Copilot",
    cacheIdentity: ({ auth, secondary }: { auth: OAuthAuth; secondary: Auth.Info | null }) => [
      auth.accountId ?? "",
      auth.enterpriseUrl ?? "",
      auth.access,
      secondaryAuthToken(secondary) ?? "",
      auth.refresh,
    ],
    fetch: ({ auth, secondary }: UsageFetchInput) =>
      fetchCopilotUsage({
        access: auth.access,
        refresh: auth.refresh,
        usage: secondaryAuthToken(secondary) ?? "",
        enterpriseUrl: auth.enterpriseUrl,
      }),
    requiresOAuth: true,
    secondary: {
      key: "github-copilot-usage",
      requiredMessage: "Copilot usage requires a GitHub OAuth device token. Run: opencode auth login",
    },
  },
  google: {
    authKeys: ["google"],
    displayName: "Google Antigravity",
    allowMissingAccess: true,
    fetch: ({ auth }: UsageFetchInput) => fetchAntigravityUsageWithAuth(auth),
    oauthRequiredMessage:
      "Google Antigravity usage requires OAuth credentials. API key auth cannot access Antigravity usage; authenticate with an OAuth-capable Antigravity auth plugin.",
    requiresOAuth: true,
  },
  openai: {
    authKeys: ["openai"],
    displayName: "OpenAI ChatGPT",
    fetch: ({ auth }: UsageFetchInput) => fetchChatgptUsageWithAuth(auth),
    requiresOAuth: true,
  },
} as const

export type UsageProviderId = keyof typeof usageProviders

export function isUsageProvider(provider: string): provider is UsageProviderId {
  return Object.hasOwn(usageProviders, provider)
}

export function getUsageProviderInfo(provider: string): UsageProviderInfo | null {
  if (!isUsageProvider(provider)) return null
  return usageProviders[provider]
}

export function listUsageProviders(): Array<{ id: UsageProviderId } & UsageProviderInfo> {
  const providers = Object.keys(usageProviders) as UsageProviderId[]
  return providers.map((id) => ({ id, ...usageProviders[id] }))
}
