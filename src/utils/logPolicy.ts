/**
 * 提示词日志开关（进程级全局）
 *
 * 目的：关闭后框架不再把提示词、命令行、执行信息写入本地磁盘，
 * 避免工作流产品的实现思路被反推窃取；其余日志产物与工作流功能不受影响。
 *
 * 公共入口是 globalState.ts 的 disablePromptLog()，这里只提供底层的状态存取。
 *
 * 本模块刻意保持零 import（叶子模块）：
 * globalState 已依赖 utils/performanceTracker，若开关放在 globalState
 * 而 performanceTracker 反向依赖它，会形成 globalState → performanceTracker
 * → globalState 的循环依赖。叶子模块从结构上杜绝此风险。
 *
 * 并发说明：状态是进程内唯一的模块级变量；forEachParallel 的 worker
 * 通过 Promise.all 在同一进程内并发，不是独立进程，故开关自动对所有 worker 生效。
 * 所有判定点都是同步读一个 boolean，不存在竞态。
 */

/** 是否已关闭提示词日志（默认 false = 保持既有行为，向后兼容） */
let promptLogDisabled = false;

/**
 * 设置提示词日志开关状态
 *
 * @param disabled true = 关闭记录（不写提示词 / 命令行 / 执行信息）
 */
export function setPromptLogDisabled(disabled: boolean): void {
  promptLogDisabled = disabled;
}

/**
 * 当前是否已关闭提示词日志
 */
export function isPromptLogDisabled(): boolean {
  return promptLogDisabled;
}
