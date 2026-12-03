/**
 * 全局状态管理模块
 * 内部维护 taskName、resumePath、debugMode、agentType、workerId、已注册的名字列表
 */
import * as path from 'path';
import { appendJsonArray, loadJsonFile } from './utils/fileHelper';
import { AgentType } from './types';
import { PerformanceTracker } from './utils/performanceTracker';
import { EXEC_INFO_DIR, REPORT_DIR } from './constants';
import { normalizePaths } from './utils/promptBuilder';
import { setPromptLogDisabled, isPromptLogDisabled } from './utils/logPolicy';

/** 全局状态 */
interface GlobalState {
  /** 任务名称 */
  taskName: string;
  /** 恢复路径 */
  resumePath: string;
  /** 调试模式 */
  debugMode: boolean;
  /** 跳过 summarize（反思性能 skill） */
  skipSummarize: boolean;
  /** 智能体类型：'claude'、'opencode'、'codeagent'、'pi' 或 'mcode'，默认 'claude' */
  agentType: AgentType;
  /** 已注册的 StepWise 名字列表 */
  registeredNames: Set<string>;
  /** 是否已打印启动信息 */
  hasPrintedStartup: boolean;
  /** Worker 标识（用于 forEachParallel 并发处理） */
  workerId: string;
  /** 任务目录路径（用于性能统计报告输出） */
  taskDir: string;
  /** 全局允许读取的目录路径列表（已规范化） */
  allowRead: string[];
  /** 全局允许写入的目录路径列表（已规范化） */
  allowWrite: string[];
}

/** 全局状态实例 */
const globalState: GlobalState = {
  taskName: '',
  resumePath: '',
  debugMode: false,
  skipSummarize: false,
  agentType: 'claude', // 默认使用 Claude Code
  registeredNames: new Set<string>(),
  hasPrintedStartup: false,
  workerId: '',
  taskDir: '',
  allowRead: [],
  allowWrite: []
};

/**
 * 生成任务目录时间戳
 * 格式：{YYYYMMDD}_{HHmmss}_{毫秒}
 */
function generateTaskDirTimestamp(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hour = String(now.getHours()).padStart(2, '0');
  const minute = String(now.getMinutes()).padStart(2, '0');
  const second = String(now.getSeconds()).padStart(2, '0');
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  return `${year}${month}${day}_${hour}${minute}${second}_${ms}`;
}

/**
 * 打印 Task 级别启动信息
 */
function printTaskStartup(taskName: string, taskDirName: string): void {
  console.log('================================================================================');
  console.log('StepWise 任务启动');
  console.log(`任务名称: ${taskName}`);
  console.log(`任务目录: ${taskDirName}`);
  console.log(`恢复命令: setResumePath("${taskDirName}")`);
  console.log('================================================================================');
}

/**
 * 初始化任务（合并 taskName 与可选 resumePath,消除调用顺序依赖）
 *
 * resumePath 指定时为恢复模式:复用旧任务目录;否则为新任务:生成时间戳目录。
 * 内部先设 resumePath(若有)再走 setTaskName,保证顺序正确。
 *
 * @param taskName 任务名称
 * @param resumePath 可选,恢复路径(任务目录名)。指定时从该目录恢复执行
 */
export function initTask(taskName: string, resumePath?: string): void {
  if (resumePath !== undefined && resumePath.trim() !== '') {
    setResumePath(resumePath);
  }
  setTaskName(taskName);
}

/**
 * 设置任务名称
 * 基于任务名称加时间生成任务目录
 *
 * @deprecated 请使用 {@link initTask},可在单接口中同时指定 taskName 与 resumePath,
 * 避免与 setResumePath 的调用顺序依赖
 */
export function setTaskName(taskName: string): void {
  if (!taskName || taskName.trim() === '') {
    throw new Error('[setTaskName] TaskName 不能为空');
  }

  const trimmedName = taskName.trim();

  // 检查名字是否重复（TaskName 和 StepWise Name 全局不能重复）
  if (globalState.registeredNames.has(trimmedName)) {
    throw new Error(`[setTaskName] 名字重复: "${trimmedName}"，请使用不同的名字区分`);
  }

  // 注册 TaskName
  globalState.registeredNames.add(trimmedName);
  globalState.taskName = trimmedName;

  // 初始化性能追踪器
  PerformanceTracker.getInstance().init(trimmedName);

  if (_getResumePath() == '') {
    // 生成任务目录
    const taskDirName = `${trimmedName}_${generateTaskDirTimestamp()}`;
    globalState.taskDir = path.resolve(process.cwd(), EXEC_INFO_DIR, taskDirName);

    // 打印 Task 级别启动信息（只在首次 setTaskName 时打印）
    if (!globalState.hasPrintedStartup) {
      printTaskStartup(trimmedName, taskDirName);
      globalState.hasPrintedStartup = true;
    }
  } else {
    console.log('================================================================================');
    console.log(`StepWise 恢复任务启动: ${_getResumePath()}`);
    console.log('================================================================================');
  }
}

/**
 * 设置恢复路径
 * 从指定任务目录恢复执行
 *
 * @deprecated 请使用 {@link initTask}(传 resumePath 参数),避免与 setTaskName 的调用顺序依赖
 * （setResumePath 必须在 setTaskName 之前调用,initTask 内部保证此顺序）
 */
export function setResumePath(resumePath: string): void {
  globalState.resumePath = resumePath.trim();
  // 设置 taskDir（恢复模式）
  globalState.taskDir = path.resolve(process.cwd(), EXEC_INFO_DIR, resumePath.trim());
}

/**
 * 启用/禁用调试模式
 * 调试模式打开后，所有收集任务执行完成以后，在返回给用户前只返回第一个数据
 */
export function enableDebugMode(enabled: boolean = true): void {
  globalState.debugMode = enabled;
}

/**
 * 设置智能体类型
 * - 'claude': 使用 Claude Code 智能体（默认）
 * - 'opencode': 使用 OpenCode 智能体
 * - 'codeagent': 使用 CodeAgent 智能体（命令参数与 claude 基本一致，另额外携带 --skip-safe-check）
 * - 'pi': 使用 Pi 智能体（@earendil-works/pi-coding-agent）
 * - 'mcode': 使用 mcode 智能体（Minimax Code；会话 ID 由 mcode 自行分配，不支持 fork）
 * 注意：应在 setTaskName() 之前调用，同一任务内所有 Agent 使用相同智能体类型
 */
export function setAgentType(type: AgentType): void {
  globalState.agentType = type;
}

/**
 * 设置是否跳过 summarize（反思性能 skill）
 * @param skip 是否跳过，默认为 true
 */
export function setSkipSummarize(skip: boolean = true): void {
  globalState.skipSummarize = skip;
}

/**
 * 关闭/开启提示词日志
 *
 * 关闭后，框架不再把「提示词 / 命令行 / 执行信息」三类产物写入本地磁盘。
 *
 * **被抑制的产物**：
 * - 提示词：`prompt.txt` / `post_check_prompt.txt` / `file_missing_prompt.txt` /
 *   `validation_fix_prompt.txt` / `summarize_prompt.txt` / `self_check_prompt.txt`
 * - 命令行：`command.sh` 及各前缀变体（post_check_ / file_missing_ / …）
 * - 执行信息：`execution_info.json` 及各前缀变体
 * - 汇总日志：`execute.log`（其内容含执行命令、任务起止与重试信息）
 * - stdin 临时文件：`.stdin_prompt`（提示词改为直接从内存进 stdin）
 * - debug 日志：`debug.log` 及各前缀变体——由 Claude CLI 依据 `--debug-file` 写出，
 *   内容含完整请求体（即提示词原文）。关闭后框架不再传该参数，CLI 便不会写它，
 *   连 CLI 自己的 `~/.claude/debug/` 目录也不会产生。
 *
 * **不受影响、照常写入的产物**：
 * - 执行轨迹与输出：`verbose_output.txt` / `output.txt` / `post_check_output.txt` /
 *   `self_check.md` / `usage.json` / `error.txt` / `error_report.txt`
 * - 性能报告：`performance.json` / `performance.txt`
 * - 工作流产物：`schema.json` / `collect/**` / `report/**`
 * - 断点状态：`data/progress.json`（含 shell 命令原文）
 * - shell 步骤自己的 `command.sh` 与 `execution_info.json`
 *
 * **注意**：
 * - 非追溯：不会删除此前已写盘的文件。要得到不含提示词的目录，需从任务开始就关闭。
 * - verbose_output.txt 记录的是 agent 自己的输出（思考、工具调用、返回值）。
 *   若 agent 在回答里引用了提示词内容，那部分仍会留在文件里——那是 agent 的输出，
 *   不是框架记录的提示词。
 * - CLI 自身的会话库（~/.claude/projects 等）不在抑制范围内：
 *   抑制它需要 `--no-session-persistence`，而那会直接破坏断点续跑。
 *
 * @param disabled 是否关闭，默认 true
 */
export function disablePromptLog(disabled: boolean = true): void {
  setPromptLogDisabled(disabled);
}

/**
 * 获取提示词日志开关状态
 * @internal
 */
export function _isPromptLogDisabled(): boolean {
  return isPromptLogDisabled();
}

/**
 * 解析收集数据文件路径
 * - 绝对路径：原样使用，直接读写该位置
 * - 相对路径/纯文件名：相对 process.cwd() 解析
 */
function resolveCollectFilePath(fileName: string): string {
  return path.isAbsolute(fileName) ? fileName : path.join(process.cwd(), fileName);
}

/**
 * 保存收集的数据到磁盘
 * fileName 支持绝对路径（直接使用）或相对路径/纯文件名（相对当前工作目录 cwd）
 */
export function saveCollectData(data: Record<string, any>[], fileName: string = 'collect_data.json'): void {
  const outputPath = resolveCollectFilePath(fileName);
  appendJsonArray(outputPath, data);
}

/**
 * 从磁盘加载收集的数据
 * fileName 支持绝对路径（直接读取）或相对路径/纯文件名（相对当前工作目录 cwd）
 */
export function loadCollectData(fileName: string = 'collect_data.json'): Record<string, any>[] {
  const filePath = resolveCollectFilePath(fileName);
  const data = loadJsonFile<Record<string, any>[]>(filePath);
  return data || [];
}

// ========== 内部函数（不对外导出，供 StepWise 类使用） ==========

/**
 * 获取任务名称
 * @internal
 */
export function _getTaskName(): string {
  return globalState.taskName;
}

/**
 * 获取恢复路径
 * @internal
 */
export function _getResumePath(): string {
  return globalState.resumePath;
}

/**
 * 获取调试模式状态
 * @internal
 */
export function _isDebugMode(): boolean {
  return globalState.debugMode;
}

/**
 * 获取智能体类型
 * @internal
 */
export function _getAgentType(): AgentType {
  return globalState.agentType;
}

/**
 * 获取是否跳过 summarize
 * @internal
 */
export function _shouldSkipSummarize(): boolean {
  return globalState.skipSummarize;
}

/**
 * 注册 StepWise 名字
 * @returns true 表示注册成功，false 表示名字已存在
 * @internal
 */
export function _registerName(name: string): boolean {
  if (globalState.registeredNames.has(name)) {
    return false;
  }
  globalState.registeredNames.add(name);
  return true;
}

/**
 * 清除所有已注册的名字（用于恢复模式）
 * @internal
 */
export function _clearRegisteredNames(): void {
  globalState.registeredNames.clear();
}

/**
 * 设置全局允许读取的目录路径列表
 * 对所有 StepWise 实例的所有步骤生效，步骤级别可通过 ExecOptions.allowRead 覆盖
 * 路径在设置时规范化（展开 ~、解析相对路径、去重）
 */
export function setAllowRead(paths: string[]): void {
  globalState.allowRead = normalizePaths(paths, process.cwd());
}

/**
 * 设置全局允许写入的目录路径列表
 * 对所有 StepWise 实例的所有步骤生效，步骤级别可通过 ExecOptions.allowWrite 覆盖
 * 路径在设置时规范化（展开 ~、解析相对路径、去重）
 */
export function setAllowWrite(paths: string[]): void {
  globalState.allowWrite = normalizePaths(paths, process.cwd());
}

/**
 * 获取全局允许读取的目录路径列表
 * @internal
 */
export function _getAllowRead(): string[] {
  return globalState.allowRead;
}

/**
 * 获取全局允许写入的目录路径列表
 * @internal
 */
export function _getAllowWrite(): string[] {
  return globalState.allowWrite;
}

/**
 * 重置全局状态（仅用于测试）
 * @internal
 */
export function _resetState(): void {
  globalState.taskName = '';
  globalState.resumePath = '';
  globalState.debugMode = false;
  globalState.skipSummarize = false;
  globalState.agentType = 'claude';
  globalState.registeredNames.clear();
  globalState.hasPrintedStartup = false;
  globalState.workerId = '';
  globalState.taskDir = '';
  globalState.allowRead = [];
  globalState.allowWrite = [];
  setPromptLogDisabled(false);
}

/**
 * 获取任务目录路径
 * @internal
 */
export function _getTaskDir(): string {
  return globalState.taskDir;
}

/**
 * 设置任务目录路径
 * @internal
 */
export function _setTaskDir(dir: string): void {
  globalState.taskDir = dir;
}

/**
 * 获取任务目录路径（Task 级别）
 */
export function getTaskDir(): string {
  return globalState.taskDir;
}

/**
 * 获取任务级别报告文件的绝对路径
 */
export function getReportPath(fileName: string): string {
  return path.join(globalState.taskDir, REPORT_DIR, fileName);
}
