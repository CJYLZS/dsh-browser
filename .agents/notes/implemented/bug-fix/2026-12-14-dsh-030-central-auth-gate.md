# Agent Note: 适配 DSH 0.3.0-rc.1 集中式认证门（修复 HTTP 400 与侧栏无法打开）

Status: implemented

## Problem

DSH 升级到 `0.3.0-rc.1` 后，`browser_*` 工具侧正常，但设置页状态横幅报错 `The browser state could not be read: HTTP 400`，侧栏点击打开浏览器也无法连通。

对照 `dsh-v0.2.2-rc.5..dsh-v0.3.0-rc.1` 源码定位到三处相关改动（PR #8266 / #9447）：

1. **`packages/host/webserver` 新增集中式认证门**：路由与 Upgrade 注册支持 `auth: 'required' | 'optional' | 'none'`（省略默认 `'required'`），请求进入 handler 前已完成鉴权，并把已认证的 `peer` 作为额外参数传入（HTTP handler 第 3 参，Upgrade handler 第 4 参）。
2. **`connection.requestRejection` 被删除，仅留带副作用的 `connection.admit`**：新版 `admit(request: ConnectionTrustRequest)` 走 Provider 链（含登录账本与 `TokenLoginPeers` 持有），要求 `WebAuthRequest` 结构；官方集成笔记明确要求业务 handler 不再跑第二遍 Provider pass。
3. **`webserver` 异常兜底压成 HTTP 400**：handler 在 `res.writeHead(...)` 之前抛错时，宿主吞掉异常并写出裸 `HTTP 400`；Upgrade 路径则直接 `socket.destroy()`。

插件的三条路由（`/dsh-browser/status`、`/dsh-browser/pages`、`/dsh-browser/stream`）在 `writeHead` 之前都会调用 `rejectionOf(ctx, request)`。在 `0.3.0-rc.1` 上 `requestRejection` 已不存在，`rejectionOf` 回退到 `connection.admit(裸 IncomingMessage)` 触发二次鉴权抛错，从而导致 HTTP 400 与 WebSocket 静默断开。

## Decision

同时兼容 `0.3.x` 与 `0.2.x` 两代宿主，不升级钉死的 `0.1.7-rc.1` devDependencies：

1. 在 `src/view/route.ts` 提供局部兼容类型 `RouteAuth`、`AuthedRoute`、`AuthedUpgradeRoute` 与透传辅助 `registerWebRoute` / `registerWebUpgradeRoute`，将包含 `auth: 'required'` 的注册对象原样交给 `ctx.webServer`（`0.3.x` 宿主读取 `auth` 走集中认证门，`0.2.x` 宿主忽略未知字段）。
2. `status.ts`、`pages.ts`、`server.ts` 均显式声明 `auth: 'required'`，并在 handler 中接收宿主传入的可选 `peer` 参数传给 `rejectionOf(ctx, request, peer)`。
3. `rejectionOf` 在 `peer !== undefined` 时直接返回 `undefined`（信任 `0.3.x` 集中认证门，绝不再调 `admit`）；仅在 `peer === undefined`（`0.2.x` 宿主）时保留原有 `requestRejection` → `admit` → `403` fail-closed 回退。

## Alternatives considered

- **彻底删除 `rejectionOf`、只依赖宿主集中认证门**：会让 `0.1.7-rc.1 ~ 0.2.2-rc.5` 上的路由暴露在无鉴权状态，违背 `peerDependencies >= 0.1.7-rc.1` 的向后兼容承诺。
- **升级本地 `devDependencies` 到 `0.3.0-rc.1` 以获得 `auth` / `peer` 类型**：会隐式允许源码依赖其他 0.3.x 新增 API 而失去在 0.1.7 类型地板上的编译期护栏，因此改为在 `src/view/route.ts` 中局部声明兼容类型并原样转发。

## Consequences

- `dsh-browser` 三条路由同时兼容 DSH `0.2.x`（无 `peer` 回退 `rejectionOf`）与 `0.3.x`（集中认证门传入 `peer` 直接放行，不触发二次 `admit`）。
- 未来若新增自定义 HTTP/Upgrade 路由，须复用 `registerWebRoute` / `registerWebUpgradeRoute` 声明 `auth: 'required'` 并透传 `peer`。

## Testing

- `test/support/routes.ts` 扩展支持记录 `auth` 字段并可选传入 `hostPeer` 模拟 `0.3.x` 宿主。
- `test/view-status.test.ts`、`test/view-pages.test.ts`、`test/view-server.test.ts` 均新增用例验证：
  - 注册对象显式声明 `auth: 'required'`；
  - 传入 `peer` 时，即使 `requestRejection` 不存在且 `admit` 会抛错，路由依然放行且 `admit` 调用次数为 0；
  - 未传 `peer` 时继续走 `0.2.x` 的 `requestRejection` / `admit` / `403` 回退路径。
- 本地独立验证：`pnpm run typecheck`、`pnpm run build`（已同步更新 `lib/`）、`pnpm test` 795/795 全部通过。
