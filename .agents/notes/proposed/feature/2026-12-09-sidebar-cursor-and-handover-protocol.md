# Agent Note: 侧栏实时操作光标与显式暂停-接管协议

Status: proposed

## Problem

在 agent 驱动真实站点、用户在右侧栏同步观看并按需接管的协作流程中，还有两类人机协同摩擦：

1. **侧栏缺少 agent 操作落点可视化**：`browser_click` 已经计算出精确视口坐标，但在高速或页面变化微弱的点击场景下，用户在右侧栏 canvas 镜像里不容易一眼看清 agent 刚刚点击或聚焦了哪里。
2. **登录墙 / 验证码 / 支付页缺少显式暂停-接管协议**：遇到需要用户手动登录、过验证码或确认支付的站点时，模型容易反复重试触发风控，缺少一等的「暂停并提示用户在右侧栏接手，完成后再继续」的协作信号。

## Proposal

借鉴 Antigravity 内置浏览器的两项协作设计，分两块在下一轮落地：

1. **侧栏实时光标 / 点击波纹叠加层**（[src/client/view.tsx](../../../../src/client/view.tsx)、[src/view/server.ts](../../../../src/view/server.ts)、[src/browser/session-browser.ts](../../../../src/browser/session-browser.ts)）
   - `browser_click`（以及可选 `browser_type` 聚焦落点）在派发输入时，通过现有 viewer WS 通道向该页的侧栏面板广播轻量坐标事件（视口坐标 + 动作类型）。
   - 侧栏在 canvas 之上用纯前端覆盖层绘制瞬态光标/点击波纹动画，完全不侵入页面 DOM，也不影响截图或站点风控。
2. **显式暂停-接管协作规范与状态提示**（[skills/dsh-browser/SKILL.md](../../../../skills/dsh-browser/SKILL.md)、[src/client/view.tsx](../../../../src/client/view.tsx)）
   - 在 `SKILL.md` 中明确约定：遇到登录墙、验证码（CAPTCHA）、支付确认或权限拦截时，禁止反复重试或绕过，直接暂停并指引用户在右侧栏镜像中完成操作。
   - 评估是否在工具/面板状态栏提供轻量「等待用户接管」提示条，让用户在右侧栏一眼看到需要自己介入。

## Alternatives considered

- **把光标直接注入页面 DOM**：会污染页面 DOM、干扰 `browser_snapshot` 与 DOM 变更清单，且可能被风控检测，明确不采纳；只在侧栏 client 端 canvas 叠加层绘制。
- **自动尝试求解验证码或绕过登录墙**：违背安全边界且极易触发封号风控，明确不采纳。

## Acceptance criteria

1. agent 执行 `browser_click` 时，右侧栏镜像面板在对应视口位置绘制瞬态点击光标/波纹动画，页面 DOM 零改动。
2. `SKILL.md` 明确写入登录/验证码/支付场景的暂停-接管纪律，并在面板或工具回报中有清晰可测试的状态表达。
3. `pnpm run typecheck && pnpm test && pnpm run build` 全部通过（含 `test/client-tokens.test.ts` 与 `test/notes.test.ts`）。

## Risks

- **视口缩放坐标映射偏差**：侧栏 canvas 存在缩放比与黑边偏移，光标叠加层必须复用与鼠标事件转发完全一致的坐标换算函数，避免画偏。
- **高频动作叠加干扰**：连续点击或快速输入时需对动画做节流与自动淡出，避免遮挡画面本身。
