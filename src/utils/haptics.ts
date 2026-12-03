/**
 * src/utils/haptics.ts
 *
 * 震动原子（唯一入口）。此前 PhoneApp / DoorbellApp 各自直接调 navigator.vibrate，
 * 且都无视设置里的 vibrationEnabled——玩家关掉震动仍然被震。
 *
 * 规则：只在这里读 settings，业务侧一律调 vibrate()/vibratePattern()。
 */
import { getSettings } from '@/game/settingsStore'

/** 单次震动（毫秒）。受设置 switch 控制，桌面/不支持震动的环境静默降级。 */
export function vibrate(ms = 30): void {
  if (!getSettings().vibrationEnabled) return
  try {
    navigator.vibrate?.(ms)
  } catch {
    // 忽略
  }
}

/** 周期震动（如门铃持续按铃）；返回停止函数。关闭震动时仍返回可安全调用的空实现。 */
export function startVibration(ms = 30, intervalMs = 2400): () => void {
  if (!getSettings().vibrationEnabled) return () => {}
  const timer = setInterval(() => {
    try {
      navigator.vibrate?.(ms)
    } catch {
      // 忽略
    }
  }, intervalMs)
  return () => clearInterval(timer)
}

/** 立即停止震动。 */
export function stopVibration(): void {
  try {
    navigator.vibrate?.(0)
  } catch {
    // 忽略
  }
}
