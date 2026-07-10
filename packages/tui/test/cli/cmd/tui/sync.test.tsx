/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { tmpdir } from "../../../fixture/fixture"
import { json, mount, wait } from "./sync-fixture"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"

function branchEvent(branch: string, workspace?: string): GlobalEvent {
  return {
    directory: "/tmp/other",
    project: "proj_test",
    workspace,
    payload: {
      id: `evt_vcs_${branch}`,
      type: "vcs.branch.updated",
      properties: { branch },
    },
  }
}

const sessionID = "ses_revert_window"
const session = {
  id: sessionID,
  title: "revert",
  time: { created: 0, updated: 0 },
  version: "1.15.13",
  directory: "/tmp/opencode/packages/tui",
  revert: { messageID: "msg_boundary" },
}
const user = (id: string, created: number) => ({
  id,
  sessionID,
  role: "user" as const,
  agent: "build",
  model: { providerID: "test", modelID: "model" },
  time: { created },
})
const assistant = (id: string, created: number) => ({
  id,
  sessionID,
  role: "assistant" as const,
  agent: "build",
  modelID: "model",
  providerID: "test",
  mode: "build",
  parentID: "msg_boundary",
  path: { cwd: session.directory, root: session.directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created, completed: created },
})
const link = (before: string) => `</session/${sessionID}/message?before=${before}>; rel="next"`

describe("tui sync", () => {
  test("refresh scopes sessions by default and lists project sessions when disabled", async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const { app, kv, sync, session } = await mount(undefined, tmp.path)

    try {
      expect(kv.get("session_directory_filter_enabled", true)).toBe(true)
      expect(session.at(-1)?.searchParams.get("roots")).toBeNull()
      expect(session.at(-1)?.searchParams.get("scope")).toBeNull()
      expect(session.at(-1)?.searchParams.get("path")).toBe("packages/tui")

      kv.set("session_directory_filter_enabled", false)
      await sync.session.refresh()

      expect(session.at(-1)?.searchParams.get("scope")).toBe("project")
      expect(session.at(-1)?.searchParams.get("path")).toBeNull()
      expect(session.at(-1)?.searchParams.get("roots")).toBeNull()
    } finally {
      app.renderer.destroy()
    }
  })

  test("vcs branch updates only apply for the active workspace", async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const { app, emit, project, sync } = await mount(undefined, tmp.path)

    try {
      expect(sync.data.vcs?.branch).toBe("main")

      project.workspace.set("ws_a")
      emit(branchEvent("other", "ws_b"))
      await Bun.sleep(30)

      expect(sync.data.vcs?.branch).toBe("main")

      emit(branchEvent("feature", "ws_a"))
      await wait(() => sync.data.vcs?.branch === "feature")

      expect(sync.data.vcs?.branch).toBe("feature")
    } finally {
      app.renderer.destroy()
    }
  })

  test("revert latest load inserts terminal boundary and drops raw hidden cursor", async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const { app, sync } = await mount((url) => {
      if (url.pathname === `/session/${sessionID}`) return json(session)
      if (url.pathname === `/session/${sessionID}/message`)
        return json([{ info: assistant("msg_newer", 3), parts: [] }], {
          headers: { link: link("raw-hidden-older") },
        })
      if (url.pathname === `/session/${sessionID}/message/msg_boundary`)
        return json({ info: user("msg_boundary", 2), parts: [] })
      if (url.pathname === `/session/${sessionID}/todo` || url.pathname === `/session/${sessionID}/diff`)
        return json([])
      return undefined
    }, tmp.path)

    try {
      await sync.session.sync(sessionID)

      expect(sync.data.message[sessionID].map((message) => message.id)).toEqual(["msg_boundary", "msg_newer"])
      expect(sync.data.message_page[sessionID]).toMatchObject({ hasOlder: false, olderCursor: undefined })
    } finally {
      app.renderer.destroy()
    }
  })

  test("revert latest load uses boundary cursor when prior user is already visible", async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const { app, sync } = await mount((url) => {
      if (url.pathname === `/session/${sessionID}`) return json(session)
      if (url.pathname === `/session/${sessionID}/message`)
        return json(
          [
            { info: user("msg_prior", 1), parts: [] },
            { info: assistant("msg_newer", 3), parts: [] },
          ],
          { headers: { link: link("raw-hidden-older") } },
        )
      if (url.pathname === `/session/${sessionID}/message/msg_boundary`)
        return json({ info: user("msg_boundary", 2), parts: [], cursor: "boundary-older" })
      if (url.pathname === `/session/${sessionID}/todo` || url.pathname === `/session/${sessionID}/diff`)
        return json([])
      return undefined
    }, tmp.path)

    try {
      await sync.session.sync(sessionID)

      expect(sync.data.message[sessionID].map((message) => message.id)).toEqual([
        "msg_prior",
        "msg_boundary",
        "msg_newer",
      ])
      expect(sync.data.message_page[sessionID]).toMatchObject({ hasOlder: true, olderCursor: "boundary-older" })
    } finally {
      app.renderer.destroy()
    }
  })
})
