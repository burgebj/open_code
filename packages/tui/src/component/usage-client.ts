import type { LocationRef } from "@opencode-ai/sdk/v2"
import { createEffect, createMemo, createResource, createRoot, createSignal, type Accessor } from "solid-js"
import { useLocal } from "../context/local"
import { useSDK } from "../context/sdk"
import { useTuiConfig } from "../config"
import { useLocation } from "../context/location"
import type { UsageResult } from "./usage-data"
import { resolveUsageProvider, type UsageScope } from "./usage-provider"

type UsageResource = {
  data: Accessor<UsageResult | undefined>
  refetch: () => void
  scope: () => UsageScope
  provider: () => string | null
  setLocation: (location: LocationRef | undefined) => void
}

const emptyUsage: UsageResult = { results: [] }

export async function fetchUsage(
  sdk: ReturnType<typeof useSDK>,
  params: {
    location?: LocationRef
    provider?: string
    refresh?: boolean
  },
): Promise<UsageResult> {
  const response = await sdk.client.usage.get({
    directory: params.location?.directory,
    workspace: params.location?.workspaceID,
    provider: params.provider,
    refresh: params.refresh,
  })
  if (response.error) {
    throw new Error(responseErrorMessage(response.error))
  }
  const data = response.data as UsageResult | undefined
  return {
    results: data?.results ?? [],
  }
}

function responseErrorMessage(error: unknown) {
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message
  return "Usage request failed"
}

// Keep one resource across sidebar slot re-renders to avoid duplicate fetches.
// Invariant: this module singleton assumes the TUI app tree mounts once per
// process; the detached root and the contexts captured on first call live for
// the process lifetime. Location changes are re-synced via setLocation on every
// hook call. If the app ever remounts, this must become a context provider.
let cached: UsageResource | null = null

export function useUsageResource(): UsageResource {
  const location = useLocation()

  if (cached) {
    const resource = cached
    createEffect(() => resource.setLocation(location()))
    return resource
  }

  const local = useLocal()
  const sdk = useSDK()
  const tuiConfig = useTuiConfig()

  const resource = createRoot(() => {
    const scope = createMemo<UsageScope>(() => tuiConfig.show_usage_provider_scope ?? "current")
    const provider = createMemo(() =>
      resolveUsageProvider({
        scope: scope(),
        modelProviderID: local.model.current()?.providerID ?? null,
      }),
    )
    const [resourceLocation, setLocation] = createSignal(location())
    const source = createMemo(() => {
      const current = resourceLocation()
      return {
        key: `${scope()}\u0000${provider() ?? ""}\u0000${current?.directory ?? ""}\u0000${current?.workspaceID ?? ""}`,
        location: current,
        provider: provider(),
        scope: scope(),
      }
    })

    const [state, { refetch }] = createResource(
      source,
      async (current) => {
        if (current.scope === "current" && !current.provider) {
          return { key: current.key, result: emptyUsage }
        }

        return {
          key: current.key,
          result: await fetchUsage(sdk, {
            location: current.location,
            provider: current.provider ?? undefined,
            refresh: false,
          }),
        }
      },
      { initialValue: { key: source().key, result: emptyUsage } },
    )

    const data = createMemo(() => {
      const current = state()
      if (current?.key !== source().key) return emptyUsage
      return current.result
    })

    return {
      data,
      refetch,
      scope,
      provider,
      setLocation,
    }
  })

  cached = resource
  createEffect(() => resource.setLocation(location()))
  return resource
}

export function refetchUsageResource() {
  cached?.refetch()
}
