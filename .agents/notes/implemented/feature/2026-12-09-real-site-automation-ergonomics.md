# Agent Note: 真实社区站点自动化体验增强（基于知乎/Reddit/B站/小红书实测）

Status: implemented

## Problem

在真实社区站点（知乎、Reddit、B站、小红书）的多轮只读巡检与内容发布实测中，`dsh-browser` 暴露出 7 类高频通用摩擦，导致模型在单个页面反复试错、浪费大量 tool_calls：

1. **`browser_wait({ time })` 撞默认 `timeoutMs` 报错**：[src/tools/index.ts](../../../../src/tools/index.ts) 中 `timeoutMs` 默认为 `WAIT_DEFAULT_MS`（10s），仅传 `time: 19000` 未显式传 `timeoutMs` 时直接抛错 `time > timeoutMs`。
2. **`browser_navigate` 冷启动无激活页空转**：浏览器已就绪（或 `workspace` 共享模式下本会话尚无归属页）但没有打开页面时，模型直接调 `browser_navigate` 会报错。
3. **多段落富文本输入排版崩坏 / 无法清空**：[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts) 中 `type()` 仅走 `Input.insertText` 且 `clear` 仅调 `select()`，在 Draft.js / Lexical 等 `contenteditable` 富文本编辑器里会吞换行且无法清空。
4. **Shadow DOM 跨边界选择与隐藏同名节点定位失败**：`selectorProbe` 虽已递归遍历 `shadowRoot`，但 `element.matches(selector)` 无法跨 Shadow 边界匹配后代选择器，退化为单段选择器后又会被 `0×0` 不可见副本判歧义；且 `document.activeElement` 在 Shadow DOM 内停留在 host 上。
5. **受控/富文本编辑器“静默未落值”无回读提示**：向受控编辑器写入文本后，`browser_type` 返回成功但实际输入框为空或未变化，模型只能靠额外 `evaluate` 或截图才发现。
6. **`placeholder` 无法被 `text:` 定位 & 遮挡缺少拦截节点句柄**：[src/browser/locate.ts](../../../../src/browser/locate.ts) 仅匹配 AX 树 `nameOf(node)`，无法命中仅靠 `placeholder`/`description` 标识的控件；点击被占位层遮挡时只报角色和文字，缺少可直接操作的 `ref`。
7. **视频站点自动播放消耗资源**：打开视频页自动播放消耗带宽并留下异常停留特征。

## Decision

全部 7 项按通用浏览器能力在插件层收敛（不引入新工具名，不写站点特定业务规则）：

1. **`browser_wait` 预算推导**（[src/tools/index.ts](../../../../src/tools/index.ts)）：新增 `waitBudget(args)`（`timeoutMs ?? time ?? WAIT_DEFAULT_MS`）；仅传 `time` 时自动以 `time` 作为预算，显式 `timeoutMs` 仍优先并保留 30s 上限与 `time <= timeoutMs` 校验。
2. **`browser_navigate` 无页自动开页**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)）：新增 `pageToActOn()`，在动作窗口内 `context.newPage()` + `adopt()`，复用 `SharedBrowser.owners` 归属记账与侧栏标签对账。
3. **`browser_type` 新增 `mode: 'paste'` 与 `contenteditable` 清空**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)、[src/tools/index.ts](../../../../src/tools/index.ts)）：
   - `mode: 'paste'` 通过带独立 `DataTransfer` 的 `ClipboardEvent('paste')` 派发（零污染宿主剪贴板），页面未 `preventDefault()` 时回退 `execCommand('insertText')` / `Input.insertText`。
   - `clear !== false` 对 `contenteditable` 发送平台全选快捷键（`Meta+A` / `Control+A`）+ `Backspace`。
   - `typedProbe`、`pasteProbe`、`contentEditableProbe`、`selectFocusedProbe`、`readbackProbe` 统一通过 `DEEP_ACTIVE_JS` 穿透 Open Shadow DOM 与同源 iframe（`typedProbe` 同步采用组合树包含判定）。
4. **Shadow DOM 跨边界穿透（`>>>`）与可见性过滤**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)、[src/browser/locate.ts](../../../../src/browser/locate.ts)）：
   - `selectorProbe` 支持 `>>>` 分段跨边界接力匹配并逐段校验语法。
   - 歧义判定通过 `visibleCandidates()` + `preferVisible()` 在可见与不可见（`0×0`、`display: none`、`visibility: hidden`）副本混合时优先可见控件；全部不可见时保留全部候选（不误杀隐藏 `<input type="file">`）。
5. **`browser_type` 写入后客观回读**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)、[src/tools/index.ts](../../../../src/tools/index.ts)）：
   - `value !== ''` 时在写入前后通过 `readbackProbe()` 读取深度聚焦元素长度与前 4096 字符样本，仅在 `ActionReport.readback` 上回报紧凑计数与标记（`beforeLength` / `afterLength` / `empty` / `unchanged`，不泄露原文）；仅在 `empty` 或 `unchanged` 时追加可执行提示，建议改用 `mode: "paste"` 或切换 Markdown 模式。
6. **`text:` 回退匹配 `placeholder`/`description` 与遮挡节点 `ref`**（[src/browser/locate.ts](../../../../src/browser/locate.ts)、[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)）：
   - `locateInTree()` 仅在 `nameOf(node)` 零命中时回退匹配 AX `placeholder` 属性与 `description`，保持既有单命中零回归。
   - `pressProbe()` 将顶层拦截元素写入 `globalThis.__dshIntercepted`，`pressPoint()` 解析 `backendNodeId` 并通过 `labels.labelFor(...)` 签发 `ref`，直接附在遮挡拒绝与 `force: true` 回报的 `[ref=...]` 中，随后清空槽位。
7. **默认阻止视频自动播放开关 `blockAutoplay`**（[src/config.ts](../../../../src/config.ts)、[src/browser/launch.ts](../../../../src/browser/launch.ts)、[src/client/settings-layout.ts](../../../../src/client/settings-layout.ts)、[src/client/settings.tsx](../../../../src/client/settings.tsx)、[src/client/locales.ts](../../../../src/client/locales.ts)）：
   - 新增 volatile 布尔配置 `blockAutoplay`（默认 `true`），开启时向 Chromium 追加 `--autoplay-policy=document-user-activation-required`（注意必须是 Chromium `AutoplayPolicy` 合法枚举值，曾误写为 `document-user-gesture-required` 导致 Chrome 158 启动 `CHECK` 崩溃，现由 `AUTOPLAY_POLICIES` 与单测钉住）；不加音频静音开关（避免影响用户手动点击播放的声音）。同步接入 `LAUNCH_FIELDS` 与设置页高级区。

## Consequences

- `browser_wait`、`browser_navigate`、`browser_type`、`browser_click` 与定位器在真实富文本、Shadow DOM、受控输入、遮挡占位层与视频页场景下的试错成本显著下降，工具面仍维持 9 个工具不变。
- `lib/index.js` 与 `lib/client.js` 同步重建；全量单测增至 615 条（`pnpm run typecheck && pnpm test && pnpm run build` 全部通过）。
- `paste` 模式依赖合成 `ClipboardEvent('paste')`（`isTrusted: false`）；若极少数站点严格拒绝非可信 paste，仍可通过 `browser_evaluate` 或其他模式兜底。

## Alternatives considered

- **全部留在站点 Playbook 文档里，不改插件**：每次接入新站点都会重复踩相同通用浏览器坑，且需要模型手写大段 `browser_evaluate` 绕路。
- **在插件里内置特定网站适配逻辑（如小红书 token、B站评论 API）**：维护成本高且违背通用插件边界，明确不采纳。
- **把 `--mute-audio` 与自动播放策略绑在一起**：会把用户手动点开观看的视频一并静音，因此仅保留 `--autoplay-policy=document-user-activation-required`。
