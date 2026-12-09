# Agent Note: 真实社区站点自动化体验增强待办（基于知乎/Reddit/B站/小红书实测）

Status: proposed

## Problem

在真实社区站点（知乎、Reddit、B站、小红书）的多轮只读巡检与内容发布实测中，`dsh-browser` 暴露出 7 类高频摩擦，导致模型在单个页面反复试错、浪费大量 tool_calls（例如 Reddit 发一条评论前后尝试了 5+ 次才绕过 Shadow DOM 与 Lexical 编辑器）：

1. **`browser_wait({ time })` 撞默认 `timeoutMs` 报错**：[src/tools/index.ts](../../../../src/tools/index.ts) 中 `timeoutMs` 默认为 `WAIT_DEFAULT_MS`（10s），传入 `time: 19000` 但未显式传 `timeoutMs` 时直接抛错 `time > timeoutMs`；超过 `WAIT_MAX_MS`（30s）的固定等待还需拆成多次调用。
2. **`browser_navigate` 冷启动无激活页空转**：浏览器已就绪但尚无打开页面时，模型习惯先调 `browser_navigate`，而不是 `browser_tabs({ action: 'open', url })`，导致冷启动必撞一次报错。
3. **多段落富文本输入排版崩坏 / 无法清空**：[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts) 中 `type()` 通过 `Input.insertText` 写入整段文本，在知乎 Draft.js 等富文本编辑器里会把含 `\n` 的多段文字全部塞进单个 `[data-block="true"]` 毁掉排版；且 `clear !== false` 仅执行 `activeElement?.select?.()`，对 `contenteditable` 无效。
4. **Shadow DOM 跨边界选择与隐藏同名节点定位失败**：[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts) 中 `selectorProbe` 虽已递归遍历 `shadowRoot`，但 `element.matches(selector)` 无法跨 Shadow 边界匹配后代选择器（Reddit `shreddit-composer` / `shreddit-markdown-composer`、B站 `bili-comments`），退化为单段选择器后遇到 `0×0` 不可见同名副本（Reddit 两个 `faceplate-textarea-input`）又会直接判歧义拒绝；此外 `typedProbe` / `pasteProbe` / `contentEditableProbe` 若只读 `document.activeElement` 也会停在 shadow host 上。
5. **受控/富文本编辑器“静默未落值”无回读提示**：向 Reddit Lexical 等受控编辑器写入文本后，`browser_type` 返回成功，实际输入框为空，模型只能靠额外 `evaluate` 或截图才发现失败。
6. **`placeholder` 无法被 `text:` 定位**：[src/browser/locate.ts](../../../../src/browser/locate.ts) 仅匹配 AX 树的 `nameOf(node)`，像 Reddit 评论胶囊的 `placeholder`（`加入对话`）无法匹配，只能退回 `elementsFromPoint`。
7. **视频站点自动播放消耗资源**：打开 B站视频页后自动播放长达 76s 才被发现并手动 `video.pause()`。

## Proposal

按投入产出比（P0 优先、P1 次之）分项在插件层收敛，**严禁把站点特定业务规则（如小红书 `xsec_token`、300 字上限、B站评论接口）塞进插件**：

### P0（高通用性，已完成实现与验收）

- [x] **1. `browser_wait` 固定等待自动推导 `timeoutMs`**（[src/tools/index.ts](../../../../src/tools/index.ts)）
  - 新增 `waitBudget(args)`（`timeoutMs ?? time ?? WAIT_DEFAULT_MS`），仅传 `time` 且未传 `timeoutMs` 时自动推导 `timeoutMs = args.time`；显式 `timeoutMs` 仍优先且校验 `time <= timeoutMs`。
  - `WAIT_MAX_MS` 维持 30s（覆盖 `time: 19000` 且与 `WAIT_TIMEOUT_MS` 45s 预算保持一致）。
- [x] **2. `browser_navigate` 无打开页时自动开新页**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)）
  - 在 `navigate(url)` 中改走 `pageToActOn()`：`ensure()` 后若本会话尚无可用页，在动作窗口内 `context.newPage()` + `adopt()`（复用归属记账与侧栏标签对账路径），再执行 `goto(url)`。
- [x] **3. `browser_type` 新增 `paste` 模式 + `contenteditable` 清空支持**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)、[src/tools/index.ts](../../../../src/tools/index.ts)）
  - 增加可选参数 `mode?: 'type' | 'paste'`（默认 `'type'`）：`'paste'` 模式通过带独立 `DataTransfer` 的 `ClipboardEvent('paste')` 写入（不污染宿主剪贴板），页面未 `preventDefault()` 时自动回退 `execCommand('insertText')` / `Input.insertText`。
  - 当 `clear !== false` 且焦点元素为 `contenteditable` 时，改用平台对应的 `Control+A` / `Meta+A` + `Backspace` 真实按键清空；`pasteProbe` / `contentEditableProbe` / `selectFocusedProbe` / `typedProbe` 统一通过 `DEEP_ACTIVE_JS` 穿透 Open Shadow DOM 与同源 iframe（`typedProbe` 同时支持组合树包含判断）。
- [x] **4. Shadow DOM 跨边界穿透（`>>>`）与可见性过滤**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)、[src/browser/locate.ts](../../../../src/browser/locate.ts)）
  - `selectorProbe` 支持 `>>>` 分段跨 Shadow 边界接力匹配（逐段校验语法，兼容嵌套 shadowRoot 与同源 iframe）。
  - 歧义判定时通过 `visibleCandidates()` + `preferVisible()` 过滤 `0×0` / `display:none` / `visibility:hidden` 的不可见副本；若全部候选均不可见（如隐藏 `<input type="file">`）则全部保留。

### P1（显著减少盲猜与额外校验调用）

- [ ] **5. `browser_type` 写入后轻量回读（Readback）**（[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)、[src/tools/index.ts](../../../../src/tools/index.ts)）
  - 当 `value !== ''` 时，写入并 `settle` 后读取焦点元素的 `value` / `innerText` 长度；若实际读回为空或与写入前完全无变化，在结果文本中显式附加提示（例如提示目标可能是受控/富文本编辑器，建议切换 Markdown 或使用 `mode: 'paste'`）。
- [ ] **6. 定位器补充 `placeholder` 匹配与遮挡诊断**（[src/browser/locate.ts](../../../../src/browser/locate.ts)）
  - `text:` 定位在 `nameOf(node)` 未命中时回退匹配 AX 节点属性中的 `placeholder` / `description`。
  - 点击被同容器占位层（如小红书 `说点什么...` 遮挡 `#content-textarea`）拦截时，在报错信息里直接给出顶层拦截节点的 `ref` 或描述。
- [ ] **7. 可选静音 / 禁自动播放启动参数**（[src/browser/launch.ts](../../../../src/browser/launch.ts)、[src/config.ts](../../../../src/config.ts)）
  - 增加可配置开关（默认或按需开启 `--mute-audio` 与 `--autoplay-policy=document-user-gesture-required`），避免打开视频站点自动播放消耗带宽并触发异常停留特征。

## Alternatives considered

- **全部留在站点 Playbook 文档里，不改插件**：成本最低，但每次接入新站点（Quora、V2EX、即刻、Notion 等）仍会重复踩 `browser_wait` 超时、Shadow DOM 不可见、Draft/Lexical 富文本吞换行与静默不落值这几类纯通用浏览器问题，且每次都要靠模型手写大段 `browser_evaluate` 绕路。
- **在插件里内置特定网站适配逻辑（如小红书 token、B站评论 API）**：维护成本极高，网站一改版插件就坏，违背 `dsh-browser` 保持通用、精简工具面的设计原则，故明确不采纳——站点级规则继续留在业务仓库的 `docs/growth/dsh-browser-playbook.md`。

## Acceptance criteria

1. `browser_wait({ time: 19000 })` 不传 `timeoutMs` 即可正常等待 19s 并返回结果；相关单元测试通过。
2. 浏览器无打开页面时，直接调用 `browser_navigate({ url })` 可自动打开新页并完成导航。
3. 在 `contenteditable` / Draft.js 风格的测试夹具页面上，`browser_type({ ..., mode: 'paste' })` 写入多段落文本能生成独立段落节点，`clear: true` 能完整清空旧内容。
4. 在包含 Open Shadow DOM 与 `0×0` 隐藏同名控件的测试夹具上，定位器可直接命中唯一可见控件，不再误报歧义或找不到。
5. 当 `browser_type` 面对忽略输入的只读/受控模拟组件时，返回文本包含明确的“未落值”提示，无需额外截图即可察觉。
6. `pnpm test` 全部既有单测（含 `test/notes.test.ts`）通过。

## Risks

- **`mode: 'paste'` 的事件可信度差异**：合成 `ClipboardEvent('paste')` 的 `isTrusted` 为 `false`，个别严格站点可能忽略；若改走系统剪贴板 + `Control/Meta+v` 则可能污染宿主剪贴板。实现时需权衡优先 CDP/合成粘贴还是隔离剪贴板，并在测试夹具中验证。
- **Shadow DOM 穿透性能**：大型页面全树递归 `shadowRoot` 可能有开销，需限制遍历深度或在标准 `querySelectorAll` 零命中时再触发穿透回退。
- **隐式过滤不可见节点**：极少数场景（如触发隐藏 `<input type="file">`）确实需要定位不可见元素，过滤策略应仅作用于可点击/可输入交互动作，或仅在“存在可见候选与不可见候选混合”时优先可见候选。
