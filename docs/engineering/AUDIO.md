# 音频 / 音效生命周期契约

> 适用范围：`src/game/audio.ts`（播放原子）、`src/utils/shellState.ts`（调度与所有权）、
> `src/apps/PhoneApp/**`（通话铃声）、`src/apps/DoorbellApp/**`（门铃）、`src/utils/haptics.ts`（震动）。
> **改动任何播放/停止代码前先读本文件。**

## 1. 为什么要有这份契约

2026-12 的音效审查定位到三类线上问题，全部源于"没有生命周期"：

| 症状 | 根因 |
|---|---|
| 铃声在不该响的时机响起 | 通话界面入场即播回铃音、且一直循环到挂断；**接听来电后 CallView 又把刚停掉的铃声拉起来** |
| 铃声停不下来 | 来电振铃没有超时（不接就一直响，甚至响进结局画面）；通话脚本播完不自动挂断 |
| 该停时停不住 / 该响时不响 | `stop()` 后 Play() 的 Promise 与 404 候选推进链仍在跑，声音在 stop 之后才起播；自动播放被拦截后意图直接丢弃 |
| 不该停的被停 | 业务侧用 `AudioService.stop()`（停全部）做局部清理：**挂断电话会把终章心跳音掐死**、接听来电会把倒计时心跳掐死、关闭门铃同理 |
| 音量设置无效 | 音量只在 play 时取一次；数据里声明的 `audio.volume`（门铃 0.8）被丢弃 |

现在的模型只有三个概念：**voice key（谁）、channel（能否共存）、owner（谁负责停）**。

## 2. 播放原子 API（`src/game/audio.ts`）

```ts
play(assetId, { key?, channel?, loop?, gain?, durationMs? })
stop(key?)            // 省略 key = stopAll（只允许整机静音场景）
stopChannel(channel)  // 换铃声/换长音
stopAll()             // 结局 / 倒计时归零 / 重开一局
isPlaying(key)
```

- **voice key**：池的键是"语音键"而不是 assetId。同键 = 同一路声音，重复 play 先停旧再放新（幂等）。
  同一素材需要两路独立声音时必须显式给 key（例：`audio-call-ringback` 同时用作
  来电振铃 `call:ring` 与外呼回铃 `call:ringback`）。
- **channel**：
  | channel | 共存规则 | 用途 |
  |---|---|---|
  | `ring` | 通道独占 | 来电振铃 / 外呼回铃（永远只会有一路铃声） |
  | `ambience` | 通道独占 | 终章心跳、通话块伴音（单一来源，不会叠两路） |
  | `sfx` | 可叠加 | 门铃敲门等一次性音效 |
- **取消安全**：每次起播都带一个 voice 代次，所有异步回调（`play()` resolve、`onerror` 候选推进、
  `durationMs` 定时器）先校验"自己还是不是当前那条 voice"，否则立即回收元素。
  **stop 之后绝不会再有声音响起**。
- **候选解析**：`assetId` 不带扩展名，经 `utils/assetUrl.mediaUrlCandidates` 依序尝试；
  成功过的下标会缓存，后续播放不再重复吃 404。
- **自动播放策略**：被拦截的意图会被记住，在玩家下一次 pointerdown/keydown/touchstart 时补播。
- **音量** = `masterVolume × sfxVolume × gain`；`useSettingsStore` 变更实时作用到在播元素。

## 3. 所有权（谁 play 谁 stop）

| 声音 | owner | 起 | 止 |
|---|---|---|---|
| 来电振铃 `call:ring` | shellState | `triggerThreatIncomingCall` | 接听 / 拒接 / **30s 超时自动挂断** / 结局 / 倒计时归零 / 重开一局 |
| 外呼回铃 `call:ringback` | PhoneApp CallView | 未接通时 | 接通那一刻（脚本首条台词或"接通"系统提示出现）/ 挂断 / 卸载 |
| 终章心跳 `ambience` | shellState `syncAmbience` | 倒计时开始 / 威胁来电振铃 | 倒计时结束 / 来电结束 / 结局 |
| 通话块伴音 | PhoneApp → `setCallAudio(assetId)` | 当前块声明了 `audioAssetId` | 切块 / 通话结束 / 卸载 |
| 门铃敲门 `sfx` | shellState `deliverDoorbell` | 首次投递 | 15s 自动停（`durationMs`，重播重置）/ `dismissDoorbell` / 整机静音 |

**禁止清单**

- ❌ 业务组件里调 `AudioService.stop()`（无参数）——会连别人的声音一起停。
- ❌ 在 `useEffect` 里"入场就放、卸载才停"地做循环音（应绑定到业务状态，见 CallView 的 `connected`）。
- ❌ 用 `setTimeout` 自己管停止（`durationMs` 已托管，且能防"上一局的定时器杀掉这一局的声音"）。
- ❌ 直接 `navigator.vibrate`（会绕过设置的震动开关，统一走 `@/utils/haptics`）。
- ❌ 同一素材开两路而不给 key（会互相顶掉）；两路而不分 channel（会叠成叠音）。

## 4. 来电状态机

```
(空闲) --triggerThreatIncomingCall--> 振铃 + 心跳 + 通知
   ├─ answerIncomingCall → 停铃，登记 pendingAnsweredCallScriptId → PhoneApp 进 CallView
   │    └─ CallView 首块是台词 ⇒ 立即视为接通 ⇒ **不再起回铃音**（旧实现会重新响）
   ├─ endIncomingCall（拒接）
   └─ 30s 超时 → 自动挂断 + "未接来电"通知
任何一条路径都会 `clearRingTimer()` 且只停 `call:ring` 一路。
结局（`watchEndingAudio`）与倒计时归零（`watchCountdownExpiry`）会强制收起来电态并整机静音。
```

## 5. 通话脚本播放规则（PhoneApp）

- 逐块推进：system 块 1.4s、line 块 3.5s（倒计时紧迫时 2.4s，见 `blockDelayMs`）。
- 块播完（`nowIdx >= 总数`）→ **3s 后自动挂断**。旧实现直接 return，通话永远不结束。
- 提交证据后 `nowIdx` 必须跳到 `baseBlocks.length`（分支台词首块）。旧实现 `nowIdx+1`
  仍落在 `branch` 节点上，而该节点不推进 ⇒ 分支台词永远不滚动、通话卡死。
- 分支 `endEffects` 由"通话结束"事件驱动执行（不再用 `(块数+1)×2400ms` 估算定时器）。

## 6. 资源

| assetId | 文件 | 用途 | gain |
|---|---|---|---|
| `audio-call-ringback` | .mp3 | 来电振铃 + 外呼回铃（两种 voice key） | 1 |
| `audio-heartbeat` | .mp3 | 终章心跳 / 受威胁来电的静默段 | 1 |
| `audio-doorbell-knock` | .mp3 | 门铃敲门（循环 15s） | 0.8（数据 `audio.volume`） |

新增音频：先在本表与 `ASSETS.md` §5.3 登记，再由上表的 owner 接入，不要新建播放路径。

## 7. 回归验证

`_e2e/audio-lifecycle.mjs`（仓库外本地脚本，用 `playwright-core` + 本机 Chrome）：

```bash
cd webgame && npm run dev -- --port 5199   # 另开一个终端
cd ../_e2e && node audio-lifecycle.mjs     # 15 条断言：振铃/心跳/门铃/结局
node audio-finale-call.mjs                 # 9 条断言：终章举报电话全链路
```

做法：`addInitScript` 打桩 `HTMLMediaElement.prototype.play/pause` 记录每路声音的起停，
再用 `localStorage` 预置存档直接进入"威胁来电 / 终章倒计时"状态。

- `audio-lifecycle.mjs`：振铃+心跳同响、接听后振铃停且不再拉起、通话自动结束后无残留、
  挂断后终章心跳存活、门铃音量按数据衰减、结局出现即整机静音（跨标签页触发 finished）。
- `audio-finale-call.mjs`：拨号 → 回铃音 → 接通即停 → 证据勾选弹窗 → 分支台词滚动 →
  真结局渲染 → 整机静音（顺带守住"通话不卡死"与"分支台词不丢"两条回归）。

静态检查：`npm run typecheck` + `npm run lint` + `npm run build`。
