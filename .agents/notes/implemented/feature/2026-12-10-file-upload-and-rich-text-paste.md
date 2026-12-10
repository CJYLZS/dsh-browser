# Agent Note: 原生本地文件上传与富文本粘贴增强

Status: implemented

## Problem

在真实跨平台图文发布与富文本编辑场景（隐藏多图 `<input type="file">`、点击工具栏按钮动态弹出原生文件选择器、严格 CSP 站点编辑器内插图、以及分段「文字 → 插图 → 文字」与富文本排版录入）中，原有工具面暴露出三处硬缺口：

1. **缺少本地文件跨沙箱上传能力**：模型只能临时在宿主机起 `http://127.0.0.1` HTTP 服务再让页面 `fetch`，在严格 CSP（封杀 `127.0.0.1`）或 loopback 隔离环境下彻底失效，且对不挂载 `<input type="file">` 的动态 `filechooser` 无解。
2. **`browser_type({ mode: "paste" })` 默认 `clear: true` 误清空富文本**：在 `contenteditable` 中分段粘贴时，第二次调用默认触发全选 + Backspace，直接把前一段文字与已插入的图片一并清空。
3. **`browser_type({ mode: "paste" })` 仅提供 `text/plain`**：富文本编辑器无法原生解析 Markdown 样式，而同时携带 `text/html` 与 `text/plain` 的粘贴事件可直接还原标题、加粗、代码、列表与链接。

## Decision

1. **新增独立工具 `browser_upload`（收拢 3 种模式）**（[upload.ts](../../../../src/browser/upload.ts)、[session-browser.ts](../../../../src/browser/session-browser.ts)、[index.ts](../../../../src/tools/index.ts)）
   - 统一入口收拢所有「宿主机本地文件跨浏览器沙箱送入页面」的能力，绝对路径与相对会话工作区路径均在触碰页面前通过 `stat` 校验存在且为常规文件，返回 `{ mode, files: [{ name, path, mime, bytes }] }` 与标准页面变更报告。
   - **`mode: "input"`（默认）**：定位时设置 `preferVisible: false`，避免隐藏的 `display: none` `<input type="file">` 被可见性过滤误杀；支持 `>>>` 穿透 Open Shadow DOM；注入前在页内校验节点确实是未禁用的 `<input type="file">` 且多文件时具备 `multiple` 属性，随后通过 CDP `DOM.setFileInputFiles` 按数组顺序注入。
   - **`mode: "chooser"`**：先注册 `page.waitForEvent('filechooser', { timeout })`（并立即绑定错误处理避免点击失败时产生 unhandled rejection），再经共享的 `pressElement` 派发可信点击，捕获后调用 `fileChooser.setFiles(resolvedPaths)`，兼容仅在内存中创建、未挂载到 DOM 的 `<input type="file">`。
   - **`mode: "paste"`**：Node 侧读取字节（单文件上限 `25 MiB` 防渲染进程 OOM）、按扩展名推断 MIME，以参数形式经协议直接传入页面解码为 `Uint8Array → File → DataTransfer` 并派发 `ClipboardEvent('paste')`，零网络请求、完全免疫严格 CSP。

2. **修正 `browser_type({ mode: "paste" })` 的 `clear` 默认值**（[session-browser.ts](../../../../src/browser/session-browser.ts)、[index.ts](../../../../src/tools/index.ts)）
   - `shouldClear = options.clear ?? (options.mode !== 'paste')`：`type` 模式保持默认 `clear: true`，`paste` 模式默认 `clear: false`（直接粘贴到当前光标/选区，保留已有段落与图片），显式传 `clear: true` 仍可先清空再粘贴。

3. **`browser_type({ mode: "paste" })` 支持可选 `html` 富文本粘贴**（[session-browser.ts](../../../../src/browser/session-browser.ts)、[index.ts](../../../../src/tools/index.ts)）
   - 增加可选 `html?: string`（非 `paste` 模式下传入明确拒绝；允许仅传 `html` 不传 `value`，`text/plain` 自动用轻量去标签文本兜底），在 `DataTransfer` 上同时写入 `text/html` 与 `text/plain`，并与现有回读逻辑保持兼容。

## Alternatives considered

- **把粘贴图片塞进 `browser_type({ files })`、把文件框与选择器塞进 `browser_click({ files })`**：将“本地文件跨沙箱进入页面”这一同一语义割裂到两个工具中，且隐藏 `<input type="file">` 根本不是点击，`browser_click` 参数表也已过重；独立为 `browser_upload`（类似 `browser_wait`、`browser_console`、`browser_tabs` 的破例标准）既统一了模型心智，也让未来若需文件目录白名单或审计时只有一道门。
- **保持 `paste` 默认 `clear: true`，仅在检测到 `contenteditable` 非空时拒绝**：会给每次分段粘贴引入额外报错往返；真实用户粘贴语义本身就是光标处插入，改为 `paste` 默认 `clear: false` 更符合直觉且零往返成本。
- **在 `html` 未传 `mode: "paste"` 时隐式切到 `paste`**：违背本仓库「显式不猜」的接口纪律；在工具层与会话层双重拒绝并提示 `mode: "paste"` 更清晰。

## Consequences

- 工具总数由 9 个增至 10 个，覆盖全部主流中英文图文与富文本平台，不再需要任何 `127.0.0.1` 临时 HTTP 服务绕路。
- `browser_type({ mode: "paste" })` 连续分段粘贴不再破坏前文与已上传图片；需要覆盖旧内容时需显式传 `clear: true`。
- `mode: "paste"` 传文件受 25 MiB 单文件上限约束，超大文件报错会直接引导改用无内存拷贝负担的 `input` 或 `chooser` 模式。

## Testing

- [upload.test.ts](../../../../test/upload.test.ts)：MIME 推断、相对工作区路径解析与顺序保持、缺失/目录/空列表拒绝、字节精确读取、25 MiB 上限拒绝。
- [session-browser.test.ts](../../../../test/session-browser.test.ts)、[tools.test.ts](../../../../test/tools.test.ts)、[ptc.test.ts](../../../../test/ptc.test.ts)：10 工具 PTC 合约、隐藏/Shadow DOM file input、`chooser` 成功与超时清理、CSP `paste`、`paste` 默认不清空、`html` 双格式粘贴与拒绝路径。
- [upload-regression.mjs](../../../../scripts/upload-regression.mjs)（真实 headless Chrome）：**26/26 项全部通过**，包括严格 CSP（`default-src 'none'; script-src 'unsafe-inline'`）下 **0 网络请求、0 CSP 违例** 的字节无损图片粘贴。
- `pnpm run typecheck`、`pnpm test`（672/672）、`pnpm run build`、`test/artifact.test.ts`、`test/notes.test.ts` 全部通过。
