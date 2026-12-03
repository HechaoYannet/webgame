/**
 * src/game/audio.ts — 音频播放原子（全站音效唯一入口）
 *
 * 2026-12 重写：原实现的"池 + 裸 play()"没有生命周期，导致三类线上问题：
 *   1) 声音在该响的时候不响 / 迟到响：每次 play 都从候选 URL 的第 0 个（无扩展名）
 *      开始探测，先吃一次 404 才拿到真实文件；自动播放策略拦截后意图被丢弃，
 *      玩家再交互也不会补播。
 *   2) 停了还在响：stop() 只是从池里删掉条目并 pause，但 play() 的 Promise 与
 *      404 候选推进链仍在跑，网络稍慢时元素在 stop 之后才开始播——无法再被停止。
 *   3) 不该停的被停：调用方只能"停全部"，挂断电话会把终章心跳音一起掐掉。
 *
 * 现在的模型（三层，调用方只需给出"想要什么"）：
 *   - **voice key**：池的键是"语音键"而非 assetId。同一键 = 同一路声音，
 *     重复 play 先停旧再放新（幂等）；不同键互不干扰。默认为 assetId，
 *     需要"同一素材两路声音"时显式传 key（如来电铃声 call:ring 与
 *     外呼回铃音 call:ringback 共用 audio-call-ringback）。
 *   - **channel**：ring（振铃，通道独占）/ ambience（心跳等长音，通道独占）/
 *     sfx（一次性音效，可叠加）。通道独占保证不会同时有两路铃声。
 *   - **所有权**：stop(key) 只停自己那一路；stopAll() 仅用于"结局/重开一局"这类
 *     整机静音的场合。谁 play 谁 stop，禁止用 stopAll 做局部清理。
 *
 * 资源解析：public/data 的 assetId 不带扩展名（audio-heartbeat），真实文件带
 * （audio-heartbeat.mp3）。经 utils/assetUrl 的候选 URL 依序尝试，404 自动推进；
 * 成功过的候选下标会被缓存，后续播放直接命中，不再重复探测。
 *
 * 音量：主音量 × 音效音量 × 该路 gain（数据里可声明 volume，如门铃 0.8）。
 * 设置变更实时作用到所有在播元素（旧实现只在 play 时取一次）。
 */
import { getSettings, useSettingsStore } from './settingsStore'
import { mediaUrlCandidates } from '@/utils/assetUrl'

/** 音频通道：ring/ambience 通道独占（同通道只留一路），sfx 可叠加。 */
export type AudioChannel = 'ring' | 'ambience' | 'sfx'

export interface PlayOptions {
  /** 语音键（同键先停）。默认 = assetId。 */
  key?: string
  /** 通道，默认 'sfx'。 */
  channel?: AudioChannel
  /** 是否循环，默认 false。 */
  loop?: boolean
  /** 该路的相对音量（0..1），与设置音量相乘，默认 1。 */
  gain?: number
  /** 自动停止毫秒数（"敲门 15 秒"这类有限时长的循环）。重复 play 会重置。 */
  durationMs?: number
}

interface Voice {
  key: string
  assetId: string
  channel: AudioChannel
  el: HTMLAudioElement
  gain: number
  stopTimer: ReturnType<typeof setTimeout> | null
}

/** 当前在播的语音（key → voice）。 */
const voices = new Map<string, Voice>()
/** 每个 assetId 已知可用的候选下标（0 = 原样，1 = .mp3 …）——避免反复 404 探测。 */
const resolvedIdx = new Map<string, number>()
/** 被自动播放策略拦截、等下一次用户手势补播的意图。 */
const blocked = new Map<string, { assetId: string; channel: AudioChannel; opts: PlayOptions }>()

function clamp01(n: number): number {
  if (Number.isNaN(n)) return 0
  return Math.max(0, Math.min(1, n))
}

/** 设置音量（主 × 音效）。 */
function baseGain(): number {
  const { masterVolume, sfxVolume } = getSettings()
  return clamp01(masterVolume) * clamp01(sfxVolume)
}

function applyVolume(voice: Voice): void {
  try {
    voice.el.volume = clamp01(baseGain() * voice.gain)
  } catch {
    // 忽略
  }
}

/** 彻底释放一个媒体元素：解绑回调、暂停、清 src（不这么做会留下不可停止的幽灵音频）。 */
function releaseEl(el: HTMLAudioElement): void {
  try {
    el.onerror = null
    el.oncanplay = null
    el.pause()
    el.currentTime = 0
    el.removeAttribute('src')
    el.load()
  } catch {
    // 忽略
  }
}

/**
 * 从候选下标 idx 开始起播。
 * 所有异步回调都先校验"自己还是不是当前那条 voice"——被 stop 抢跑的回调一律回收，
 * 这是"停了之后不会再响"的关键。
 */
function startAt(
  key: string,
  assetId: string,
  channel: AudioChannel,
  opts: PlayOptions,
  idx: number,
): void {
  const candidates = mediaUrlCandidates(assetId)
  if (idx >= candidates.length) return // 全部候选失败：静默降级

  let el: HTMLAudioElement
  try {
    el = new Audio()
  } catch {
    return // 无 DOM 环境（SSR/测试）
  }
  el.preload = 'auto'
  el.loop = Boolean(opts.loop)
  el.src = candidates[idx]

  const voice: Voice = { key, assetId, channel, el, gain: opts.gain ?? 1, stopTimer: null }
  voices.set(key, voice)
  applyVolume(voice)

  el.onerror = () => {
    if (voices.get(key) !== voice) return // 已被替换/停止
    voices.delete(key)
    releaseEl(el)
    startAt(key, assetId, channel, opts, idx + 1)
  }
  el.oncanplay = () => {
    resolvedIdx.set(assetId, idx)
  }

  const ms = opts.durationMs ?? 0
  if (ms > 0) {
    voice.stopTimer = setTimeout(() => {
      // 只停"自己这一条"：期间被重新播放过的同名键不能误杀
      if (voices.get(key) === voice) stop(key)
    }, ms)
  }

  const p = el.play()
  if (p && typeof p.then === 'function') {
    p.then(() => {
      if (voices.get(key) === voice) resolvedIdx.set(assetId, idx)
      else releaseEl(el) // stop() 抢在起播前发生：立刻回收，绝不"挂了还响"
    }).catch(() => {
      if (voices.get(key) !== voice) {
        releaseEl(el)
        return
      }
      if (el.error) return // 真是文件缺失：交给 onerror 推进候选
      // 自动播放策略拦截：记下意图，等下一次用户手势补播（否则铃声永远不响）
      voices.delete(key)
      if (voice.stopTimer) clearTimeout(voice.stopTimer)
      blocked.set(key, { assetId, channel, opts })
      wireGestureUnlock()
    })
  }
}

let gestureWired = false

/** 首次用户手势时补播"被策略拦截"的声音。 */
function wireGestureUnlock(): void {
  if (gestureWired || typeof window === 'undefined') return
  gestureWired = true
  const unlock = (): void => {
    window.removeEventListener('pointerdown', unlock, true)
    window.removeEventListener('keydown', unlock, true)
    window.removeEventListener('touchstart', unlock, true)
    gestureWired = false
    const pending = Array.from(blocked.entries())
    blocked.clear()
    for (const [key, req] of pending) {
      play(req.assetId, { ...req.opts, key, channel: req.channel })
    }
  }
  window.addEventListener('pointerdown', unlock, true)
  window.addEventListener('keydown', unlock, true)
  window.addEventListener('touchstart', unlock, true)
}

/** 播放某音频（同 key 先停；独占通道会顶掉通道内旧声音）。 */
export function play(assetId: string, opts: PlayOptions = {}): void {
  try {
    const key = opts.key ?? assetId
    const channel = opts.channel ?? 'sfx'
    stop(key)
    if (channel !== 'sfx') stopChannel(channel)
    startAt(key, assetId, channel, opts, resolvedIdx.get(assetId) ?? 0)
  } catch {
    // 静默降级：音频永远不该弄崩游戏
  }
}

/** 停止某一路声音（key 省略 = 停全部，仅限整机静音场合）。 */
export function stop(key?: string): void {
  if (key === undefined) {
    stopAll()
    return
  }
  // 无论是否在播，都清掉待补播意图：调用方已经不要它了。
  blocked.delete(key)
  const v = voices.get(key)
  if (!v) return
  voices.delete(key)
  if (v.stopTimer) clearTimeout(v.stopTimer)
  releaseEl(v.el)
}

/** 停止某通道内所有声音（换铃声/换长音时用）。 */
export function stopChannel(channel: AudioChannel): void {
  for (const [key, v] of Array.from(voices.entries())) {
    if (v.channel === channel) stop(key)
  }
}

/** 全停（结局、重开一局、重置运行态）。不要用它做局部清理。 */
export function stopAll(): void {
  for (const key of Array.from(voices.keys())) stop(key)
  blocked.clear()
}

/** 该 key 是否在播（含"已发起、候选探测中"）。 */
export function isPlaying(key: string): boolean {
  return voices.has(key)
}

// 设置变更（音量滑块/静音）实时作用到在播声音。
if (typeof window !== 'undefined') {
  useSettingsStore.subscribe(() => {
    for (const v of voices.values()) applyVolume(v)
  })
}
