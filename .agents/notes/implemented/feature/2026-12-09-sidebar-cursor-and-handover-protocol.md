# Agent Note: 侧栏实时操作光标与显式暂停-接管协议

Status: implemented

## Problem

在 agent 驱动真实站点、用户在右侧栏同步观看并按需接管的协作流程中，存在两类人机协同摩擦：

1. **侧栏缺少 agent 操作落点可视化**：`browser_click` 与 `browser_type` 已经作用于精确视口坐标，但在高速操作或页面变化微弱的场景下，用户在右侧栏 canvas 镜像里不容易一眼看清 agent 刚刚点击或聚焦了哪里。
2. **登录墙 / 验证码 / 支付页缺少显式暂停-接管纪律**：遇到需要用户手动登录、过验证码或确认支付的站点时，模型容易反复重试触发风控，需要明确约定「暂停并指引用户在右侧栏接手，完成后再继续」。

## Decision

1. **侧栏实时光标 / 点击波纹叠加层（纯前端覆盖层，零页面 DOM 注入）**
   - **归一化事件与零观看者零开销**（[session-browser.ts](../../../../src/browser/session-browser.ts)）：新增 `CursorEvent`（`kind: 'click' | 'double' | 'type'`，归一化视口坐标 `x, y ∈ [0, 1]`，可选 `targetId` 与 `button`）与 `watchActions()` 订阅接口。`click()` 在验证通过、派发鼠标事件前（且在 `armSettle` 之前）发射坐标；`type()` 仅在指定目标元素且 `scrollIntoViewIfNeeded` + `DOM.focus` + `assertTyped` 成功后，仅当存在订阅者（`actionWatchers.size > 0`）时才按 `getBoundingClientRect` 最佳努力读取元素中心点并发射。无观看者时零额外 CDP 开销，且任何读取或监听器异常都不会影响主操作结果。
   - **WS 转发与按页隔离**（[server.ts](../../../../src/view/server.ts)）：`attach()` 订阅 `browser.watchActions()` 并在 `release` 中注销；若 viewer 指定了 `pageId`，只转发 `event.targetId === pageId` 的事件，不串页；未指定 `pageId` 的旧式 viewer 跟随当前页接收全部事件。
   - **共享几何与纯前端叠加层**（[overlay.ts](../../../../src/client/overlay.ts)、[view.tsx](../../../../src/client/view.tsx)）：将 `object-fit: contain` 的黑边居中几何提取为纯 TS、可被 Node 直接 import 测试的 `frameRect` / `clientToFraction` / `fractionToStage`，使上行点击转发（`fractionOf`）与下行光标绘制共享同一套换算，杜绝缩放漂移。叠加层挂在 `stage` 内 `<canvas>` 之上且 `pointerEvents: 'none'`，用 Web Animations API 绘制瞬态圆点与脉冲波纹（`click` 单环、`double` 双环、`type` 轻聚焦环），仅使用已登记主题 token `--dsw-alias-state-business-primary` 且无 fallback；队列上限 6 个、TTL 700 ms，卸载时清理全部定时器与动画。

2. **显式暂停-接管协作规范（纯 Skill 纪律，不改插件代码）**
   - 在 [SKILL.md](../../../../skills/dsh-browser/SKILL.md) 中新增 `Pause and hand over when a human must act` 章节，明确要求：遇到登录墙 / 2FA / 扫码登录、CAPTCHA / 人机校验、支付确认、OAuth 授权或不可逆高风险确认时，立刻停止调用浏览器工具，禁止循环重试或绕过，直接告知用户卡点并请其在右侧栏镜像中完成操作；用户回复完成后再通过新 `browser_snapshot` 接续。
   - 不为此新增工具或面板状态机：`dsh-browser` 工具由当前对话的 agent 直接调用，右侧栏镜像随时接受用户真实鼠键输入且无独占锁；只要 agent 停下来回复用户，控制权天然交回用户。

## Alternatives considered

- **把光标直接注入目标页面 DOM**：会污染页面 DOM、干扰 `browser_snapshot` 与 DOM 变更清单，并可能触发站点风控检测；改用侧栏 client 端 `pointerEvents: 'none'` 叠加层彻底隔离。
- **在插件代码里新增 `browser_handover` 工具或 `waitingForUser` 侧栏横幅状态**：违背仓库「工具少而必要」的原则，且会引入“用户操作完成、切页或直接跳过时横幅何时消除”的冗余状态机；在单对话直连架构下，纯 `SKILL.md` 纪律已完整覆盖用户闭环。
- **在客户端用独立公式换算光标位置**：容易在窄侧栏 letterbox / 宽面板 pillarbox 下与 `fractionOf` 产生像素漂移；抽到 `overlay.ts` 让双向共用 `frameRect` 并在单测中钉死互逆性。

## Consequences

- 用户在右侧栏观看 agent 操作时可以直观看到每次点击、双击与输入聚焦的真实落点，且不拦截用户自己的鼠键接管、不污染目标页面 DOM 或截图。
- 侧栏未打开时，工具调用零额外 CDP 成本。
- 模型在遇到登录/验证码/支付门禁时有明确、可遵循的交接纪律，减少无效重试与风控触发。

## Testing

- [client-overlay.test.ts](../../../../test/client-overlay.test.ts)：11 个用例钉住 letterbox / pillarbox 双向几何互逆、越界 clamp、零尺寸保护、队列上限与 TTL 淘汰、严格 payload 校验。
- [view-server.test.ts](../../../../test/view-server.test.ts)：新增 4 个用例验证 `cursor` 消息下发、按 `pageId` 隔离不串页、socket 断开后注销 `watchActions`。
- [session-browser.test.ts](../../../../test/session-browser.test.ts)：新增用例钉住无监听者时不触发额外测量。
- `pnpm run typecheck`、`pnpm test`（644/644）、`pnpm run build`、`test/client-tokens.test.ts`、`test/artifact.test.ts`、`test/notes.test.ts` 全部通过。
