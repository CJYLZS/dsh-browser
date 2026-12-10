/**
 * Which workspace a session belongs to, when the profile mode needs to know.
 *
 * `session` mode never asks: the unit is the conversation. `workspace` mode
 * asks every time it is about to start a browser or look one up, because the
 * answer is what selects both the profile directory and the browser instance
 * key — two conversations in one project must resolve to the same one, and two
 * projects must never.
 *
 * The registry is read structurally rather than imported. This plugin is an
 * external one and takes no dependency on `@deepseek-ai/dsh-workspace`; the
 * shape it needs is one synchronous `list()`, and a composition that does not
 * mount the registry is a deployment where `workspace` mode cannot work — which
 * is reported as a failure rather than quietly degraded to per-session
 * profiles, because a user who chose the mode chose shared sign-ins.
 *
 * `sessionIds` is the membership the registry already validates against each
 * session's own working directory, so this module never re-derives "which
 * project is this" from paths: doing that twice is how the two answers start to
 * disagree.
 *
 * A subagent is not a workspace member of its own. It is a session with
 * `header.origin === 'subagent'` and `header.parentSession` naming the
 * conversation that spawned it, and the registry accounts only that
 * conversation. So a subagent inherits the workspace of the nearest ancestor
 * the registry does account for, found by walking `parentSession` up while the
 * origin says subagent — the same resolution the harness itself uses. Walking
 * only subagent links is deliberate: a fork also carries `parentSession`, and a
 * fork started outside a project must not be pulled into it.
 */
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { serviceOf } from '../tools/spill.ts'

/** One workspace, as far as this plugin reads it. */
export interface WorkspaceFacts {
  /** The durable workspace id: stable across renames and path normalization. */
  readonly id: string
  /** The canonical project directory. */
  readonly path: string
  /** The sessions the registry accounts to it. */
  readonly sessionIds: readonly string[]
}

/** The `ctx.workspaceRegistry` face this plugin reads, declared structurally. */
interface WorkspaceRegistryService {
  /**
   * Every registered workspace, in registry order.
   * @returns the workspaces; synchronous, because the registry caches them.
   */
  list?(): readonly WorkspaceFacts[]
}

/** One session header, as far as the lineage walk reads it. */
interface SessionHeaderFacts {
  /** `subagent` for a session a conversation spawned; anything else is a conversation. */
  readonly origin?: string
  /** The conversation a spawned session descends from. */
  readonly parentSession?: string
}

/** One session, as far as this module reads it. */
interface SessionFacts {
  /** The durable facts the session was created with. */
  readonly header?: SessionHeaderFacts
}

/** The `ctx.sessions` face this plugin reads, declared structurally. */
interface SessionRegistryService {
  /**
   * One live session, or none when this process does not have it open.
   * @param sessionId - the session to read.
   * @returns the session, or `undefined` when it is not loaded here.
   */
  get?(sessionId: string): SessionFacts | undefined
}

/**
 * The subdirectory a workspace-mode profile lives in, under the project.
 *
 * The profile follows the project, so a directory inside it is what makes the
 * mode work without anyone choosing a path — and `.dsh` is the convention the
 * harness already uses for its own per-project state.
 */
export const WORKSPACE_PROFILE_SUBDIR = join('.dsh', 'browser')

/**
 * The workspace registry, when the composition mounts one.
 * @param ctx - the plugin context.
 * @returns the registry, or `undefined` when this deployment has none.
 */
export function workspaceRegistryOf(ctx: Context): WorkspaceRegistryService | undefined {
  const candidate = serviceOf(ctx, 'workspaceRegistry') as Partial<WorkspaceRegistryService> | undefined
  return typeof candidate?.list === 'function' ? candidate as WorkspaceRegistryService : undefined
}

/**
 * The workspaces that exist, or none when the registry cannot be read.
 *
 * A registry whose `list()` throws is treated as absent rather than as empty:
 * "this project has no workspace" and "the registry is broken" lead to the same
 * action — refuse to start a shared browser, and say which one it was — while
 * an empty list would silently give the session a private browser instead.
 * @param ctx - the plugin context.
 * @returns the workspaces, empty when nothing can be read.
 */
function workspacesOf(ctx: Context): readonly WorkspaceFacts[] {
  const registry = workspaceRegistryOf(ctx)
  if (registry === undefined) return []
  try {
    return registry.list?.() ?? []
  } catch {
    return []
  }
}

/** Why a session in `workspace` mode has no workspace to share. */
export const NO_WORKSPACE_REASON =
  'the workspace profile mode needs a workspace, and this deployment could not resolve one for the session'

/**
 * The session registry, when the composition mounts one.
 *
 * It is only needed to follow a subagent up to the conversation that owns it: a
 * composition with no session store can still account for top-level sessions,
 * and simply cannot place a subagent.
 * @param ctx - the plugin context.
 * @returns the registry, or `undefined` when this deployment has none.
 */
function sessionRegistryOf(ctx: Context): SessionRegistryService | undefined {
  const candidate = serviceOf(ctx, 'sessions') as Partial<SessionRegistryService> | undefined
  return typeof candidate?.get === 'function' ? candidate as SessionRegistryService : undefined
}

/**
 * One session's header, or nothing when the registry cannot answer.
 *
 * A read that throws is treated the same as a session this process does not have
 * open: the walk stops, and the session is a refusal rather than an error. A
 * subagent whose parent cannot be read has no workspace it can prove belongs to
 * it, and `workspace` mode would rather refuse than guess one.
 * @param sessions - the registry, when mounted.
 * @param sessionId - the session to read.
 * @returns the header, or `undefined` when there is none to read.
 */
function headerOf(
  sessions: SessionRegistryService | undefined,
  sessionId: string,
): SessionHeaderFacts | undefined {
  if (sessions === undefined) return undefined
  try {
    return sessions.get?.(sessionId)?.header
  } catch {
    // A registry that cannot answer is exactly a session that is not loaded.
    return undefined
  }
}

/**
 * The workspace a session belongs to.
 *
 * Membership is the registry's answer, not a path comparison: the registry
 * decides which sessions belong to which project, and it filters that account
 * against each session's own recorded working directory. A session the registry
 * does not account for has no workspace, which in `workspace` mode is a refusal.
 *
 * A subagent has no membership of its own, so its parent is asked instead —
 * repeatedly, because a subagent may spawn one of its own. The parent is checked
 * against the registry *before* its header is read, which covers both a parent
 * this process has open and one it does not: the registry still accounts for a
 * disposed conversation's session id, and the surviving subagent must keep
 * resolving while its parent is not loaded. The walk only follows subagent
 * links, so an ordinary fork that carries `parentSession` does not inherit.
 * @param ctx - the plugin context.
 * @param sessionId - the session asking.
 * @returns the workspace, or `undefined` when none accounts for the session.
 */
export function workspaceOf(ctx: Context, sessionId: string): WorkspaceFacts | undefined {
  const workspaces = workspacesOf(ctx)
  if (workspaces.length === 0) return undefined
  const sessions = sessionRegistryOf(ctx)
  // A cyclic `parentSession` chain is malformed data, not a reason to spin: the
  // visited set makes the walk finite, and the cycle ends as a refusal.
  const visited = new Set<string>()
  let current = sessionId
  for (;;) {
    for (const workspace of workspaces) {
      if (workspace.sessionIds.includes(current)) return workspace
    }
    visited.add(current)
    const header = headerOf(sessions, current)
    if (header?.origin !== 'subagent') return undefined
    const parent = header.parentSession
    if (typeof parent !== 'string' || parent === '' || visited.has(parent)) return undefined
    current = parent
  }
}

/**
 * The profile directory a workspace shares, from the configuration.
 *
 * A configured parent is used as it is; an empty one derives
 * `<workspace.path>/.dsh/browser`, so the profile follows the project without
 * anyone naming a directory. That derivation is what makes the mode usable out
 * of the box, and it is also why the directory is not a launch field the
 * settings page can leave blank: blank means "here, with the project".
 * @param configuredBase - the configured `userDataDir`, empty when unset.
 * @param workspace - the workspace whose profile this is.
 * @returns the directory every session of the workspace opens.
 */
export function workspaceProfileBase(configuredBase: string, workspace: WorkspaceFacts): string {
  return configuredBase === '' ? join(workspace.path, WORKSPACE_PROFILE_SUBDIR) : configuredBase
}
