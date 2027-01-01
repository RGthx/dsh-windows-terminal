/**
 * 判断完整 CSI 序列是否可能来自用户的真实按键或粘贴。
 * 只有这类输入才应触发“用户接管”；终端自动应答、报告、鼠标、焦点等一律不算。
 */
export function isUserInputSequence(seq) {
  return (
    /^\x1b\[[0-9]*(?:;[0-9]+)*[ABCDHFZPQS]$/.test(seq) // 方向键、Home/End、Shift+Tab、F1-F4（P/Q/S；故意不含 R，R 与光标位置报告冲突）
    || /^\x1b\[(?:[1-9]|1[0-9]|2[0-4])(?:;[0-9]+)*~$/.test(seq) // Insert/Delete/PageUp/PageDown/F1-F12 及修饰键
    || /^\x1b\[20[01]~$/.test(seq) // bracketed paste 起止标记
  )
}
