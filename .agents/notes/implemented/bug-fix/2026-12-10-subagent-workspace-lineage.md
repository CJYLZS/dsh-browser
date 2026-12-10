# Agent Note: 工作区共享模式下子 Agent 找不到所属工作区（Issue #5）

Status: implemented

## Problem

在 `profileMode: 'workspace'`（整个工作区共享登录态）下，主会话派发 DSH 子 Agent 调用 `browser_navigate`、`browser_tabs` 等浏览器工具时，所有调用均失败并报错：

> `the workspace profile mode shares one browser per workspace, and session <id> is not accounted to any workspace`

根因两处：

1. **子会话不在 `workspace.sessionIds` 里**：DSH 中子 Agent 拥有独立的 `SessionId`，其会话头记录 `header.origin === 'subagent'` 与 `header.parentSession`，但不会调用 `workspace.attachSession()` 挂进 `workspaceRegistry`。`workspaceOf(ctx, sessionId)` 仅检查 `workspace.sessionIds.includes(sessionId)`，导致子会话永远返回 `undefined`（同时也会影响 `browser_upload` 解析工作区相对路径）。
2. **顺带暴露的相邻缺陷**：在编写「主会话与子 Agent 共用工作区浏览器，子 Agent 退出后主会话继续使用」的集成测试时发现，`SessionBrowser.close()` 会无条件把共享 `host` 的生命周期状态写成 `closed`（`this.setState('closed')`），导致同一共享进程上还存活的其它会话在下一次请求时误以为浏览器已关闭而重新拉起第二个进程。

## Decision

1. **`workspaceOf(ctx, sessionId)` 沿子会话祖先链向上追溯**（`src/browser/workspace.ts`）：
   - 通过 `serviceOf(ctx, 'sessions')` 以结构化方式读取 `ctx.sessions`（不新增对 `@deepseek-ai/dsh-session` 的强依赖）。
   - 每一步先检查 `workspace.sessionIds.includes(current)`——普通顶层会话走快路径不读会话头，同时即使父会话未加载到内存（`ctx.sessions.get(parentId)` 为 `undefined`），只要工作区注册表仍记录着父会话 id 也能命中。
   - 未命中时，仅在 `header?.origin === 'subagent'` 且 `header.parentSession` 为非空字符串时继续向上走，并用 `visited` 集合防环、`try/catch` 兜底异常。
   - **刻意不沿非 subagent 的 `parentSession` 向上找**：普通 fork 会话同样携带 `parentSession`，但属于独立对话，不能被拉进原会话的工作区（与 DSH 宿主自身策略一致）。
2. **共享进程的 `close()` 不提前写 `closed`**（`src/browser/session-browser.ts`）：
   - 当 `this.host.refCount > 1` 时，当前会话离开只清自己的流与会话态并 `publish()`，不改共享进程状态；进程是否关闭仍由最后一个离开者通过 `SharedBrowser.leave()` 决定。

## Alternatives considered

- **按子会话的 `cwd` 路径匹配工作区**：被否决。`workspace.ts` 刻意把"哪个会话属于哪个项目"的单一权威交给 `workspaceRegistry`，插件不自行用路径比较重算，否则两套判定容易分叉，而且可能把未加入工作区的独立会话错误拉进来。
- **在工具层把 `exec.agent.session.header.parentSession` 直接替换成 `sessionId`**：被否决。子 Agent 仍需要独立的 `SessionBrowser` 视图和页面归属，否则子 Agent 结束时的 `session/disposed` 会与父会话的页面生命周期互相干扰；只在 `workspaceOf()` 里沿 `parentSession` 解析所属工作区，既共享同一进程/登录态，又保持每会话独立的页归属与清理边界。

## Consequences

- `profileMode: 'workspace'` 下，单层与多层嵌套的子 Agent 均可正常共享所属工作区的浏览器进程、端口与登录态；`browser_upload` 在子 Agent 中解析工作区相对路径也一并生效。
- 任意会话（含子 Agent）退出后，仅关闭其自身拥有的页面，不再误把共享 `host` 标为 `closed`，幸存会话可无感继续复用同一浏览器进程。
- 若部署环境未挂载 `ctx.sessions`，顶层会话仍正常工作，子 Agent 安全返回未归属错误而非抛异常或静默降级。

## Testing

- `pnpm run typecheck` 通过。
- `pnpm test` 680/680 全部通过，其中 `test/workspace-profile.test.ts` 新增 8 条覆盖：直接命中无须读 `sessions`、单层与多层嵌套子 Agent 继承、父会话未加载仍解析、非 subagent fork 不继承、环路与自环终止、`sessions` 缺失或抛错安全拒绝，以及基于真实 `ctx` 的 `BrowserPool` 主/子会话共享进程与子会话销毁后幸存者复用。
- `pnpm run build` 重新生成 `lib/index.js` 与 `lib/index.js.map`。
