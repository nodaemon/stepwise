import * as path from 'path';
import * as fs from 'fs';
import {
  ExecOptions,
  ExecutionResult,
  CollectResult,
  CheckResult,
  OutputFormat,
  TaskStatus,
  TaskStatusType,
  ProgressInfo,
  SummarizeOptions,
  SummarizeResult,
  ShellOptions,
  ShellResult,
  JsonSchemaDef,
  SchemaResult,
  ValidateOptions
} from './types';
import { generateUUID } from './utils/uuid';
import { Logger } from './utils/logger';
import { createExecutor } from './utils/executor';
import { ShellExecutor } from './utils/shellExecutor';
import { AgentExecutor } from './executors/types';
import { ExecutorError } from './executors/base';
import {
  ensureDir,
  saveJsonFile,
  loadJsonFile
} from './utils/fileHelper';
import {
  linkCrossCwdSession,
  isLocalSession,
  resolveSessionProjectsDir,
  SessionLinkLog,
  SESSION_LINK_LOG_PREFIX
} from './utils/sessionLinker';
import {
  validateJsonArray,
  validateJsonObject,
  validateJsonBySchema,
  buildFixPrompt,
  buildSchemaFixPrompt,
  ValidationResult,
  unrollRecursiveSchema,
  validateRecursiveSchema,
  validateRefsAndDefs
} from './utils/validator';
import { SchemaValidationError } from './utils/schemaUtils';
import {
  buildCollectPrompt,
  buildReportPrompt,
  buildSchemaPrompt,
  buildPostCheckPrompt,
  buildFullPrompt,
  replaceVariables,
  buildSummarizePrompt,
  buildFileMissingPrompt,
  normalizePaths,
  mergePaths,
  buildFileAccessPrompt,
  buildSelfCheckPrompt
} from './utils/promptBuilder';
import {
  EXEC_INFO_DIR,
  DATA_DIR,
  PROGRESS_FILE,
  COLLECT_DIR,
  LOGS_DIR,
  REPORT_DIR,
  SELF_CHECK_FILE,
  SELF_CHECK_PROMPT_FILE,
  SELF_CHECK_ARTIFACT_PREFIX,
  PROMPT_FILE,
  POST_CHECK_PROMPT_FILE,
  POST_CHECK_OUTPUT_FILE,
  POST_CHECK_ARTIFACT_PREFIX,
  FILE_MISSING_ARTIFACT_PREFIX,
  VALIDATION_FIX_ARTIFACT_PREFIX,
  SUMMARIZE_ARTIFACT_PREFIX,
  SUMMARIZE_PROMPT_FILE,
  FILE_MISSING_PROMPT_FILE,
  VALIDATION_FIX_PROMPT_FILE,
  OUTPUT_FILE,
  TRACE_FILE,
  TaskType,
  TASK_TYPE_NAMES
} from './constants';
import {
  _getTaskName,
  _getResumePath,
  _isDebugMode,
  _shouldSkipSummarize,
  _registerName,
  _getTaskDir,
  _getAllowRead,
  _getAllowWrite,
  _getAgentType
} from './globalState';
import { trackPerformance } from './utils/performanceDecorator';
import { PerformanceTracker } from './utils/performanceTracker';
import { resolveSkillRefs } from './utils/skillResolver';

/**
 * StepWise 主类
 * 实现复杂代码任务处理流程的接口
 */
export class StepWise {
  private name: string;
  private agentDir: string = '';
  private taskDir: string = '';
  private taskCounter: number = 0;
  private executionIndex: number = 0;  // 恢复模式下用于匹配历史任务序号
  /** 当前会话ID，用于默认复用上一个任务的session */
  private currentSessionId: string = '';
  private logger: Logger | null = null;
  /** 执行器实例 */
  private executor: AgentExecutor;
  /** Shell 命令执行器 */
  private shellExecutor: ShellExecutor;
  private progress: ProgressInfo | null = null;
  /** 默认工作目录，当 options.cwd 未指定时使用 */
  private defaultCwd?: string;
  /** 默认环境变量数组，格式为 "KEY=VALUE" */
  private defaultEnv?: string[];
  /** Worker 标识（用于 forEachParallel 并发处理） */
  private workerId?: string;
  /** 主仓库 cwd（forEachParallel 场景用于跨 worktree session 软链；非并行时为空） */
  private mainCwd?: string;
  /** 当前任务的日志目录（用于性能统计） */
  private _currentTaskLogDir: string = '';
  /** 当前步骤的 JSON 产物文件路径（非 JSON 产物的步骤为空串） */
  private _currentOutputJsonPath: string = '';

  constructor(name: string, defaultCwd?: string, defaultEnv?: string[], workerId?: string, mainCwd?: string) {
    // 检查 TaskName 是否设置
    const taskName = _getTaskName();
    if (!taskName) {
      throw new Error('[StepWise] TaskName 未设置，请先调用 setTaskName("your_task_name") 设置任务名称');
    }

    // 检查名字是否重复
    if (!_registerName(name)) {
      throw new Error(`[StepWise] 名字重复: "${name}"，请使用不同的名字区分`);
    }

    this.name = name;
    this.defaultCwd = defaultCwd;
    this.defaultEnv = defaultEnv;
    this.workerId = workerId;
    this.mainCwd = mainCwd;
    this.executor = createExecutor();
    this.shellExecutor = new ShellExecutor();

    // 初始化目录
    this.initDirectories();

    // 打印 StepWise 启动信息
    console.log(`StepWise [${name}] 已就绪`);
  }

  /**
   * 将全局路径从 process.cwd() 基准重映射到 this.defaultCwd 基准
   * 用于 forEachParallel 并行 worker 场景，使全局 allowRead/allowWrite 路径
   * 指向 worktree 目录而非主仓目录
   */
  private remapGlobalPaths(globalPaths: string[]): string[] {
    const mainCwd = process.cwd();
    const myCwd = this.defaultCwd;

    if (!myCwd || myCwd === mainCwd) return globalPaths;

    return globalPaths.map(p => {
      if (p === mainCwd) {
        return myCwd;
      }
      if (p.startsWith(mainCwd + '/')) {
        return myCwd + p.slice(mainCwd.length);
      }
      return p;
    });
  }

  /**
   * 合并全局和步骤级别的路径配置，生成文件访问限制提示词
   * 如果没有限制则返回 null
   *
   * 注意：框架内部目录（agentDir）始终被允许写入，这是框架运行的必要条件
   *
   * @param extraReadDirs 额外放行的读取目录（仅本方法调用期间生效，不修改全局配置）。
   *   debug 模式自检步骤用它放行 agentDir：审查者运行在全新会话中，
   *   必须能读取父任务目录下的证据文件，否则功能直接失效。
   *   用户未配置读取限制时（mergedRead === undefined）不注入，
   *   沿用「无限制即可读」的既有行为。
   */
  private buildMergedFileAccessPrompt(stepAllowRead?: string[], stepAllowWrite?: string[], extraReadDirs: string[] = []): string | null {
    // 从全局状态读取
    const globalRead = _getAllowRead();
    const globalWrite = _getAllowWrite();

    // 规范化步骤级别路径
    const effectiveCwd = this.defaultCwd;
    const normalizedStepRead = stepAllowRead !== undefined
      ? normalizePaths(stepAllowRead, effectiveCwd)
      : undefined;
    const normalizedStepWrite = stepAllowWrite !== undefined
      ? normalizePaths(stepAllowWrite, effectiveCwd)
      : undefined;

    // 全局配置为空数组时视为未设置；非空时重映射到 worktree 基准
    const effectiveGlobalRead = globalRead.length > 0 ? this.remapGlobalPaths(globalRead) : undefined;
    const effectiveGlobalWrite = globalWrite.length > 0 ? this.remapGlobalPaths(globalWrite) : undefined;

    // 合并：步骤指定 → 步骤覆盖全局；未指定 → 继承全局
    const mergedRead = mergePaths(effectiveGlobalRead, normalizedStepRead);
    const mergedWrite = mergePaths(effectiveGlobalWrite, normalizedStepWrite);

    // 用户未设置任何限制时，不注入文件访问提示词
    if (mergedRead === undefined && mergedWrite === undefined) {
      return null;
    }

    // 框架内部目录自动白名单（仅在用户已设置写限制时追加）
    const frameworkDirs = [this.agentDir];

    // 合并用户配置和框架白名单（去重）
    const finalWrite = mergedWrite !== undefined
      ? [...mergedWrite, ...frameworkDirs.filter(d => !mergedWrite.includes(d))]
      : undefined;

    // 额外放行的读取目录（去重）；用户未设置读取限制时保持 undefined
    const finalRead = mergedRead !== undefined
      ? [...mergedRead, ...extraReadDirs.filter(d => !mergedRead.includes(d))]
      : undefined;

    return buildFileAccessPrompt(finalRead, finalWrite);
  }

  /**
   * 注入文件访问限制提示词到已有 prompt 中
   * 如果没有限制则原样返回
   */
  private injectFileAccessPrompt(prompt: string, options?: ExecOptions): string {
    const accessPrompt = this.buildMergedFileAccessPrompt(options?.allowRead, options?.allowWrite);
    return accessPrompt
      ? `${accessPrompt}\n\n---\n\n${prompt}`
      : prompt;
  }

  /**
   * 生成包含毫秒的时间戳
   * 格式：{YYYYMMDD}_{HHmmss}_{毫秒}
   */
  private formatTimestamp(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hour = String(date.getHours()).padStart(2, '0');
    const minute = String(date.getMinutes()).padStart(2, '0');
    const second = String(date.getSeconds()).padStart(2, '0');
    const ms = String(date.getMilliseconds()).padStart(3, '0');
    return `${year}${month}${day}_${hour}${minute}${second}_${ms}`;
  }

  /**
   * 初始化目录结构
   */
  private initDirectories(): void {
    const taskName = _getTaskName();
    const resumePath = _getResumePath();
    const taskDir = _getTaskDir();

    if (resumePath) {
      // 恢复模式
      if (!taskDir || !fs.existsSync(taskDir)) {
        throw new Error(
          `[StepWise] 无法恢复任务：找不到任务目录 "${resumePath}"\n` +
          `建议: 去掉 setResumePath() 调用，从头开始执行`
        );
      }

      this.taskDir = taskDir;

      // 加载已有的性能数据（恢复模式）
      const performancePath = path.join(this.taskDir, LOGS_DIR, 'performance.json');
      PerformanceTracker.getInstance().loadReport(performancePath);

      // 根据 agentName 查找对应的 Agent 目录
      const agentDir = this.findAgentDir(taskDir, this.name);
      if (agentDir) {
        // 找到已有目录，恢复模式
        this.agentDir = agentDir;
        this.logger = new Logger(this.agentDir, this.name);
        this.loadProgress();
      } else {
        // 找不到目录，说明该 Agent 从未开始过，创建新目录
        const timestamp = this.formatTimestamp(new Date());
        const agentDirName = this.workerId
          ? `${this.name}_${this.workerId}_${timestamp}`
          : `${this.name}_${timestamp}`;
        this.agentDir = path.join(this.taskDir, agentDirName);

        // 创建 Agent 目录结构
        ensureDir(this.agentDir);
        ensureDir(path.join(this.agentDir, DATA_DIR));
        ensureDir(path.join(this.agentDir, LOGS_DIR));
        ensureDir(path.join(this.agentDir, COLLECT_DIR));

        this.logger = new Logger(this.agentDir, this.name);

        // 初始化空的 progress
        this.progress = {
          taskName: this.name,
          taskDir: this.agentDir,
          taskCounter: 0,
          tasks: [],
          lastUpdated: Date.now(),
          isCompleted: false
        };
        this.taskCounter = 0;

        console.log(`[StepWise] Agent "${this.name}" 首次执行，已创建新目录`);
      }
    } else {
      // 新任务模式
      // taskDir 已在 setTaskName() 中设置
      this.taskDir = taskDir;

      // 加载已有的性能数据（恢复模式或新任务模式）
      const performancePath = path.join(this.taskDir, LOGS_DIR, 'performance.json');
      PerformanceTracker.getInstance().loadReport(performancePath);

      // Agent 目录使用新的时间戳
      const agentTimestamp = this.formatTimestamp(new Date());
      const agentDirName = this.workerId
        ? `${this.name}_${this.workerId}_${agentTimestamp}`
        : `${this.name}_${agentTimestamp}`;
      this.agentDir = path.join(this.taskDir, agentDirName);

      // 确保目录存在
      ensureDir(this.taskDir);
      ensureDir(path.join(this.taskDir, REPORT_DIR));
      ensureDir(this.agentDir);
      ensureDir(path.join(this.agentDir, DATA_DIR));
      ensureDir(path.join(this.agentDir, LOGS_DIR));
      ensureDir(path.join(this.agentDir, COLLECT_DIR));

      this.logger = new Logger(this.agentDir, this.name);
      this.progress = {
        taskName: this.name,
        taskDir: this.agentDir,
        taskCounter: 0,
        tasks: [],
        lastUpdated: Date.now(),
        isCompleted: false
      };
      this.saveProgress();
    }
  }

  /**
   * 根据 agentName 查找对应的 Agent 目录
   * 支持 workerId 模式：{agentName}_{workerId}_{timestamp}
   * @throws 当找到多个匹配目录时抛出错误，需要用户明确处理
   */
  private findAgentDir(taskDir: string, agentName: string): string | null {
    const entries = fs.readdirSync(taskDir, { withFileTypes: true });

    // 如果有 workerId，优先匹配 {agentName}_{workerId}_* 格式
    if (this.workerId) {
      const prefix = `${agentName}_${this.workerId}_`;
      const matches: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith(prefix)) {
          matches.push(entry.name);
        }
      }
      if (matches.length > 1) {
        throw new Error(
          `[StepWise] 找到多个匹配目录 "${prefix}*": ${matches.join(', ')}\n` +
          `无法确定使用哪个目录恢复。建议：\n` +
          `1. 删除多余的目录，只保留一个\n` +
          `2. 或者使用不同的 agentName 创建新的 StepWise 实例`
        );
      }
      if (matches.length > 0) {
        return path.join(taskDir, matches[0]);
      }
      // 没有 workerId 的匹配，返回 null（说明该 worker 之前没有执行过）
      return null;
    }

    // 没有 workerId，匹配传统格式 {agentName}_*
    const prefix = agentName + '_';
    const matches: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith(prefix)) {
        matches.push(entry.name);
      }
    }
    if (matches.length > 1) {
      throw new Error(
        `[StepWise] 找到多个匹配目录 "${prefix}*": ${matches.join(', ')}\n` +
        `无法确定使用哪个目录恢复。建议：\n` +
        `1. 删除多余的目录，只保留一个\n` +
        `2. 或者使用不同的 agentName 创建新的 StepWise 实例`
      );
    }
    if (matches.length > 0) {
      return path.join(taskDir, matches[0]);
    }
    return null;
  }

  /**
   * 获取当前的 session id
   */
  getCurrentSessionId(): string {
    return this.currentSessionId;
  }

  /**
   * 获取有效的 cwd
   * 优先级：options.cwd > defaultCwd > process.cwd()
   */
  private getEffectiveCwd(cwd?: string): string | undefined {
    return cwd ?? this.defaultCwd;
  }

  /**
   * 获取有效的环境变量数组
   * 优先级：options.env > defaultEnv
   */
  private getEffectiveEnv(env?: string[]): string[] | undefined {
    return env ?? this.defaultEnv;
  }

  /**
   * 获取或创建 session id
   */
  private getOrCreateSessionId(newSession?: boolean): string {
    if (newSession || !this.currentSessionId) {
      this.currentSessionId = generateUUID();
    }
    return this.currentSessionId;
  }

  /**
   * 解析 fork 与 useResume 标志
   * - fork：sessionId 与 newSession 同时指定时，从 sessionId 派生新会话（原会话保留）
   * - useResume：指定 sessionId（含 fork）时强制 true（恢复/派生都需 --resume）；
   *   否则按 newSession + 历史任务判断
   * - allowSessionFallback：本步骤是否允许「会话不存在 → 放弃 resume，
   *   改为指定 session id 新建会话」的回退（见下方说明）
   *
   * 抽取此方法以避免 5 个执行入口重复计算并漏改。
   */
  private resolveForkAndResume(
    options: { sessionId?: string; newSession?: boolean } | undefined,
    taskIndex: number,
    taskType: TaskType,
    sessionId: string
  ): { fork: boolean; useResume: boolean; allowSessionFallback: boolean } {
    const fork = !!(options?.sessionId && options.newSession);
    // 后端能力前置校验：mcode 等不支持 fork 的后端在此提前失败。
    // 必须早于 recordTaskStart()——否则任务已被标记 in_progress，
    // 续跑时仍会走到同一处失败，进度状态无法自愈。
    if (fork) {
      this.executor?.assertForkSupported?.();
    }
    const useResume = options?.sessionId
      ? true
      : this.shouldUseResume(taskIndex, options?.newSession);

    /**
     * 回退许可：仅限「本步骤拥有自己的会话」
     *
     * - useResume === false：全新执行且本步骤正在新建会话（newSession 步骤 /
     *   本轮首个任务）。失败后重试若报「会话不存在」，说明会话从未建出来，
     *   改为指定同一 id 新建即可，不丢任何上下文。
     * - ownsItsSession()：续跑执行时，本任务自己的 progress 记录持有该
     *   sessionId（首次执行没建成会话，续跑按 resume 执行必然报「会话不存在」）。
     *   这是「首次执行失败（未登录等原因）→ 之后登录成功再续跑」这一故障的修复点：
     *   续跑时框架会把 in_progress 的 sessionId 写回 effectiveOptions，
     *   于是本步骤变成一次 resume/fork 执行，只有靠这条才能识别出
     *   「这个会话本来就是本步骤自己建的，只是没建成」。
     *
     * 排除（allowSessionFallback = false）：延续上一步会话的步骤、调用方
     * 指定的外部会话（fork 源）——那里「会话不存在」意味着真实上下文丢失，
     * 静默新建会话会掩盖问题，保持「缺会话即失败」的既有语义。
     */
    const ownsSession = this.ownsItsSession(taskIndex, taskType, sessionId);
    const allowSessionFallback = useResume === false || ownsSession;

    return { fork, useResume, allowSessionFallback };
  }

  /**
   * 判断本步骤是否「拥有自己的会话」
   *
   * 判据：progress 中本任务自己的记录持有该 sessionId，且没有更早的任务
   * 也在用同一个会话。
   * - 续跑场景：首次执行没建成会话，本任务记录里就是这个 id → 归本步骤所有
   * - 延续上一步会话的步骤：更早的任务持有同一个 id → 不归本步骤所有
   * - 调用方指定的外部会话（fork 源）：不在 progress 里 → 不归本步骤所有
   * - 全新执行：本任务还没有记录 → 不归本步骤所有（由 useResume === false 覆盖）
   */
  private ownsItsSession(taskIndex: number, taskType: TaskType, sessionId: string): boolean {
    if (!this.progress || !sessionId) return false;

    const tasks = this.progress.tasks;
    const ownIndex = tasks.findIndex(
      t => t.taskIndex === taskIndex && t.taskType === taskType
    );
    // 本任务还没有记录（全新执行）→ 不是续跑场景
    if (ownIndex < 0) return false;
    // 本任务记录里的会话与本次用的不是同一个 → 本次用的是别的会话
    if (tasks[ownIndex].sessionId !== sessionId) return false;

    // 同一个会话若被更早的任务使用，本步骤只是延续它 → 不算拥有
    // （tasks 按首次执行顺序排列，故用下标判断先后）
    return !tasks.slice(0, ownIndex).some(t => t.sessionId === sessionId);
  }

  /**
   * 续跑（in_progress 恢复）时合并调用方选项与历史会话
   *
   * - 命中历史：用历史 sessionId 覆盖（历史优先于调用方传入的 sessionId）
   * - 派生已完成（本地实体文件）→ 续传，取消 fork
   * - 派生前中断（非本地，原始 sessionId 来自主仓库）→ 保留用户原始 newSession，重新 fork
   *
   * 【fork 判定】只有**用户显式指定了 sessionId** 时，sessionId + newSession 才是 fork 语义。
   *
   * 用户只传了 newSession（没传 sessionId）时，恢复出来的 sessionId 是**本步骤自己的会话**
   * （首次执行没建成会话就中断了），它与 newSession 组合成 fork 是误判：
   * - 源会话根本不存在，无从派生：`--resume <id> --fork-session` 只会报「会话不存在」，
   *   徒增一次失败，还把重试预算浪费在同一个错误上；
   * - 不支持 fork 的后端（如 mcode）会直接抛错（fork 模式不受支持），
   *   根本走不到「会话不存在 → 改为指定 session id 新建」的自愈。
   *
   * 故这种情况按**普通续传**处理：resume 本步骤自己的会话；会话确实不存在时，
   * 由执行器识别「会话不存在」并回退到「指定同一 session id 新建」。
   */
  private buildResumedExecOptions(
    options: ExecOptions | undefined,
    resumedSessionId: string | undefined,
    effectiveCwd: string | undefined
  ): ExecOptions {
    const cfgSubdir = this.getConfigSubdir();
    const isDerived = (cfgSubdir && effectiveCwd && resumedSessionId)
      ? isLocalSession(cfgSubdir, effectiveCwd, resumedSessionId)
      : false;

    // 用户显式指定了 sessionId → 源会话归调用方所有，那才是真 fork
    const userRequestedFork = !!options?.sessionId;

    return {
      ...options,
      sessionId: resumedSessionId || options?.sessionId,
      newSession: (isDerived || !userRequestedFork) ? false : options?.newSession
    };
  }

  /**
   * 并行 worktree 场景下的跨目录 session 处理
   * Claude/CodeAgent session 按 cwd 隔离，worktree cwd 与主仓库不同 → 显式 sessionId 跨目录失败。
   *
   * 判断 sessionId 是否"本地"：worktree 自己的 projects 目录里已有该 sessionId 的实体文件（非软链）
   * → 本地会话（worker 之前在本 worktree 创建/派生的），resume 同 cwd，无需任何跨目录处理。
   * 否则视为来自主仓库或其他目录（跨目录）：
   * - fork（只读原会话派生新会话）：软链主仓库 session 文件到 worktree projects 目录，安全
   * - 纯 resume（共享写）：报错，并发写有风险
   *
   * 注意用实际使用的 sessionId（含 in_progress 恢复取的历史/派生 ID）判断，而非用户原始 options.sessionId。
   * 非并行场景（无 workerId）不做任何处理。
   */
  /**
   * 按执行器类型获取 session 存储 config 目录标记
   * - claude → '.claude'，codeagent → '.cac'，pi → '.pi'
   * - opencode 不按 cwd 文件隔离（全局 db），返回 null
   * - mcode 会话按日期分区存于 $MINIMAX_DATA_DIR/v2/sessions/，同样不按 cwd
   *   文件隔离；且 mcode 硬性校验会话的 workspaceDir 必须与 --cwd 严格一致，
   *   跨目录 resume 本就不可能，返回 null 以跳过软链处理
   *
   * 返回的是「目录标记」而非字面路径：实际目录由 sessionLinker 解析，
   * codeagent 会优先取 CODEAGENT3_CONFIG_DIR，pi 会优先取 PI_CODING_AGENT_DIR。
   */
  private getConfigSubdir(): string | null {
    const agentType = _getAgentType();
    if (agentType === 'opencode') return null;
    if (agentType === 'mcode') return null;
    if (agentType === 'codeagent') return '.cac';
    if (agentType === 'pi') return '.pi';
    return '.claude';
  }

  /**
   * 创建软链流程的日志回调（仅写入任务汇总日志 execute.log，不打印控制台）
   *
   * 软链诊断日志在每个 exec 步骤都会产生，打印控制台会刷屏（并行多 worker 时尤甚），
   * 排查 session 问题查 execute.log 即可。
   * 前缀与 sessionLinker 共用 SESSION_LINK_LOG_PREFIX，保证同一子系统的日志可统一检索。
   * 抽成方法而非内联闭包：handleParallelCrossCwdSession 在每个 exec 步骤都会执行，
   * 避免每次重建闭包，也让编排层主体聚焦闸门逻辑。
   */
  private createSessionLinkLogger(): SessionLinkLog {
    return (message: string): void => {
      const line = `${SESSION_LINK_LOG_PREFIX} ${message}`;
      this.logger?.writeSummaryLog(line);
    };
  }

  private handleParallelCrossCwdSession(
    fork: boolean,
    effectiveCwd: string | undefined,
    sessionId: string
  ): void {
    // 本方法在 logTaskStart / recordTaskStart 之前调用，execute.log 此时已就绪，
    // 因此这里能覆盖到「跨目录处理阶段失败」这一段的全部留痕。
    const linkLog = this.createSessionLinkLogger();

    if (!this.workerId || !this.mainCwd || !effectiveCwd) {
      linkLog('非并行场景（缺 workerId/mainCwd/cwd），跳过跨目录处理');
      return;
    }
    if (!sessionId) {
      linkLog('无 sessionId（默认场景），worktree 内自建会话，跳过跨目录处理');
      return;
    }

    const configSubdir = this.getConfigSubdir();
    if (!configSubdir) {
      linkLog('该执行器不按 cwd 文件隔离（OpenCode 全局 db / mcode 按日期分区且校验 workspaceDir），跳过跨目录处理');
      return;
    }

    linkLog(`进入跨目录处理 fork=${fork} 主仓库=${this.mainCwd} worktree=${effectiveCwd} sessionId=${sessionId}`);

    // 本地会话：worktree 自己的 projects 目录已有实体文件 → 同 cwd resume，无需处理
    // isLocalSession 是纯查询原语（无日志），故探测路径与决策结果均由本层记录
    linkLog(`探测 worktree 会话目录: ${resolveSessionProjectsDir(configSubdir, effectiveCwd)}`);
    if (isLocalSession(configSubdir, effectiveCwd, sessionId)) {
      linkLog('闸门3：worktree 已有本地实体会话，同 cwd resume，跳过跨目录处理');
      return;
    }

    // 新会话：worktree 和主仓库都没有该 session 文件 → 首次执行，不需要跨目录处理
    linkLog(`探测 主仓库会话目录: ${resolveSessionProjectsDir(configSubdir, this.mainCwd)}`);
    if (!isLocalSession(configSubdir, this.mainCwd, sessionId)) {
      linkLog('闸门4：worktree 与主仓库均无该会话（首次执行），跳过跨目录处理');
      return;
    }

    // 跨目录会话（主仓库有该 session 但 worktree 没有）：
    linkLog('闸门4 通过：确认为跨目录会话，主仓库确有该 session，将执行建链或报错');
    if (fork) {
      // fork 只读原会话，软链主仓库 session 到 worktree 目录
      linkLog('fork 模式，执行跨目录软链');
      linkCrossCwdSession(configSubdir, this.mainCwd, effectiveCwd, sessionId, linkLog);
    } else {
      // 纯 resume 跨目录：共享写并发风险，报错
      linkLog('纯 resume 跨目录，共享写并发风险，即将抛出错误');
      throw new Error(
        `[StepWise] 并行 worktree 下不能直接复用其他目录的 session（sessionId=${sessionId}）。` +
        `${_getAgentType()} session 按 cwd 隔离，worktree（${effectiveCwd}）与主仓库（${this.mainCwd}）不同目录无法 resume。` +
        `请改用 fork（sessionId + newSession:true）派生新会话，或去掉 sessionId 让 worker 在本 worktree 内独立会话。`
      );
    }
  }

  /**
   * 校验 sessionId 选项的合法性
   * - sessionId 与 newSession:true 同时指定时为 fork 语义（从 sessionId 派生新会话）
   * - sessionId 不能为空字符串
   */
  private validateSessionIdOption(options?: ExecOptions): void {
    if (options?.sessionId !== undefined && options.sessionId.trim() === '') {
      throw new Error('[StepWise] sessionId 不能为空字符串');
    }
  }

  /**
   * 获取或创建 session id（带自动总结）
   * 如果 newSession=true 且存在 currentSessionId，先总结前一个 session
   *
   * @param newSession 是否创建新会话
   * @param cwd 工作目录（用于总结时的日志目录计算）
   * @param env 环境变量（用于总结执行）
   * @param sessionId 调用者显式指定的会话 ID（可选）
   *   - 指定后直接使用该 ID，跳过新 UUID 生成，也不触发总结（复用已有会话）
   *   - 与 newSession 同时指定时为 fork 语义，由入口处计算 fork 标志传入 executor
   */
  private async getOrCreateSessionIdWithSummarize(
    newSession?: boolean,
    cwd?: string,
    env?: string[],
    sessionId?: string
  ): Promise<string> {
    // 指定 sessionId 时：直接使用，不生成新 UUID，也不触发总结（复用已有会话）
    if (sessionId) {
      this.currentSessionId = sessionId;
      return sessionId;
    }
    if (newSession && this.currentSessionId && !_isDebugMode() && !_shouldSkipSummarize()) {
      // 找到当前 session 的最后一个任务
      const lastTask = this.getLastTaskOfSession(this.currentSessionId);
      // 在创建新 session 之前，总结前一个 session
      await this.summarizeInternal(this.currentSessionId, cwd, env, lastTask);
    }
    return this.getOrCreateSessionId(newSession);
  }

  /**
   * 获取指定 session 的最后一个任务
   */
  private getLastTaskOfSession(sessionId: string): { taskIndex: number; taskType: TaskType } | null {
    if (!this.progress) return null;

    const sessionTasks = this.progress.tasks.filter(t => t.sessionId === sessionId);
    if (sessionTasks.length === 0) return null;

    // 找到 taskIndex 最大的任务
    const lastTask = sessionTasks.reduce((max, task) =>
      task.taskIndex > max.taskIndex ? task : max
    );

    return { taskIndex: lastTask.taskIndex, taskType: lastTask.taskType };
  }

  /**
   * 内部总结方法
   * 日志写入到 session 最后一个任务的目录中
   */
  private async summarizeInternal(
    sessionId: string,
    cwd?: string,
    env?: string[],
    lastTask?: { taskIndex: number; taskType: TaskType } | null
  ): Promise<void> {
    // 获取技能文件目录
    const skillsDir = this.getSkillsDir(cwd);

    // 构建总结提示词
    const summarizePrompt = buildSummarizePrompt(skillsDir);

    // 确定日志目录：使用 session 最后一个任务的目录
    let logDir: string;
    if (lastTask) {
      // 使用最后一个任务的目录
      logDir = this.createTaskLogDir(lastTask.taskIndex, lastTask.taskType);
    } else {
      // 没有任务记录时，使用默认目录
      const timestamp = this.formatTimestamp(new Date());
      const logDirName = `summarize_${timestamp}`;
      logDir = this.logger?.createTaskLogDirByName(logDirName) || '';
    }

    if (!logDir) return;

    this.logger?.logTaskStart(lastTask?.taskIndex || 0, 'summarize', sessionId);

    if (logDir) {
      this.logger?.writeTaskLog(logDir, SUMMARIZE_PROMPT_FILE, summarizePrompt);
    }

    try {
      // 使用 --resume 模式执行总结
      // 已知盲点（既有行为）：此处执行结果被丢弃，若命中 429 限额等待，
      // 该等待时间不计入外层步骤的性能统计（性能统计记录的是主任务的 executor 结果）
      await this.executor.execute(summarizePrompt, {
        cwd: cwd,
        env: env,
        sessionId: sessionId,
        useResume: true,
        // 在旧会话上继续：不用「会话缺失→新建」回退（会话丢失意味着真实上下文丢失）
        allowSessionFallback: false,
        taskLogDir: logDir,
        promptLogFile: SUMMARIZE_PROMPT_FILE,
        // 总结落在步骤目录内，产物加前缀，不覆盖步骤本体的 command.sh
        artifactPrefix: SUMMARIZE_ARTIFACT_PREFIX,
        logger: this.logger!,
        taskIndex: lastTask?.taskIndex || 0,
        taskType: 'summarize'
      });

      this.logger?.logTaskComplete(lastTask?.taskIndex || 0, 'summarize', true, 0);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger?.logTaskComplete(lastTask?.taskIndex || 0, 'summarize', false, 0, errorMsg);
      // 总结失败不影响主流程，只记录日志
    }
  }

  /**
   * 获取技能文件目录
   */
  private getSkillsDir(cwd?: string): string {
    const baseDir = cwd || process.cwd();
    return path.join(baseDir, '.claude', 'skills');
  }

  /**
   * 查找生成的 Skill 文件
   */
  private findGeneratedSkillFiles(cwd?: string): string[] {
    const skillsDir = this.getSkillsDir(cwd);

    if (!fs.existsSync(skillsDir)) {
      return [];
    }

    const skillFiles: string[] = [];

    const scanDir = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDir(fullPath);
        } else if (entry.name === 'SKILL.md') {
          skillFiles.push(fullPath);
        }
      }
    };

    scanDir(skillsDir);
    return skillFiles;
  }

  /**
   * 保存进度
   */
  private saveProgress(): void {
    if (!this.progress) return;
    const progressFile = path.join(this.agentDir, DATA_DIR, PROGRESS_FILE);
    saveJsonFile(progressFile, this.progress);
  }

  /**
   * 标记任务完全完成
   * 用于 forEachParallel 恢复时判断任务是否真正完成
   */
  public markCompleted(): void {
    if (this.progress) {
      this.progress.isCompleted = true;
      this.progress.lastUpdated = Date.now();
      this.saveProgress();
    }
  }

  /**
   * 加载进度
   */
  private loadProgress(): void {
    const progressFile = path.join(this.agentDir, DATA_DIR, PROGRESS_FILE);
    this.progress = loadJsonFile<ProgressInfo>(progressFile);
    if (this.progress) {
      if (this.progress.tasks.length > 0) {
        const maxIndex = Math.max(...this.progress.tasks.map(t => t.taskIndex));
        this.taskCounter = maxIndex;

        // 从最后一个已完成任务恢复 currentSessionId
        const lastCompletedTask = this.progress.tasks
          .filter(t => t.status === 'completed')
          .sort((a, b) => b.taskIndex - a.taskIndex)[0];
        if (lastCompletedTask && lastCompletedTask.sessionId) {
          this.currentSessionId = lastCompletedTask.sessionId;
        }
      } else {
        this.taskCounter = 0;
      }
      this.executionIndex = 0;
    } else {
      // progress.json 损坏或不存在时的处理
      if (fs.existsSync(progressFile)) {
        console.warn(`[StepWise] 警告: progress.json 文件损坏，已重置进度`);
        console.warn(`文件路径: ${progressFile}`);
      }
      // 初始化空的 progress
      this.progress = {
        taskName: this.name,
        taskDir: this.agentDir,
        taskCounter: 0,
        tasks: [],
        lastUpdated: Date.now(),
        isCompleted: false
      };
      this.taskCounter = 0;
      this.executionIndex = 0;
    }
  }

  /**
   * 获取下一个任务序号
   */
  private getNextTaskIndex(taskType: TaskType): number {
    const resumePath = _getResumePath();

    if (resumePath && this.progress) {
      this.executionIndex++;

      // 1. 精确匹配：查找同 taskIndex 同 taskType 的 in_progress 任务
      // 恢复中断的任务时，需要精确匹配类型
      const inProgressTask = this.progress.tasks.find(
        t => t.taskIndex === this.executionIndex && t.taskType === taskType && t.status === 'in_progress'
      );

      if (inProgressTask) {
        return this.executionIndex;
      }

      // 2. 精确匹配：查找同 taskIndex 同 taskType 的 completed 任务
      // 跳过已完成的任务时，需要精确匹配类型
      const completedTask = this.progress.tasks.find(
        t => t.taskIndex === this.executionIndex && t.taskType === taskType && t.status === 'completed'
      );

      if (completedTask) {
        return this.executionIndex;
      }

      // 3. 检查是否存在同 taskIndex 但不同 taskType 的任务（循环结构导致）
      const mismatchTask = this.progress.tasks.find(
        t => t.taskIndex === this.executionIndex && t.taskType !== taskType
      );

      if (mismatchTask) {
        // 循环结构中同一 taskIndex 对应不同 taskType 是正常现象
        // 例如：第一次循环 taskIndex=7 是 check，第二次循环 taskIndex=7 是 task
        // 此时需要创建新的任务记录（7_task），不影响已有的 7_check
        console.warn(`[StepWise] 任务 ${this.executionIndex} 类型不匹配 - 历史: ${mismatchTask.taskType}, 当前: ${taskType}`);
      }

      // 4. 创建新任务记录
      this.taskCounter = this.executionIndex;
      this.progress.taskCounter = this.executionIndex;
      this.progress.lastUpdated = Date.now();
      this.saveProgress();
      return this.executionIndex;
    }

    this.taskCounter++;
    if (this.progress) {
      this.progress.taskCounter = this.taskCounter;
      this.progress.lastUpdated = Date.now();
      this.saveProgress();
    }
    return this.taskCounter;
  }

  /**
   * 记录任务状态
   */
  private recordTaskStatus(
    taskIndex: number,
    taskName: string,
    sessionId: string,
    taskType: TaskType,
    status: TaskStatusType,
    outputFileName?: string,
    checkResult?: boolean
  ): void {
    if (!this.progress) return;

    const existingIndex = this.progress.tasks.findIndex(
      (t) => t.taskIndex === taskIndex && t.taskType === taskType
    );

    const taskStatus: TaskStatus = {
      taskIndex,
      taskName,
      sessionId,
      status,
      timestamp: Date.now(),
      taskType,
      outputFileName,
      checkResult
    };

    if (existingIndex >= 0) {
      this.progress.tasks[existingIndex] = taskStatus;
    } else {
      this.progress.tasks.push(taskStatus);
    }

    this.saveProgress();
  }

  /**
   * 更新当前 in_progress 任务记录的 sessionId（fork 派生 ID 实时回写）
   * fork 执行时子进程派生出新 session ID，立即调用此方法把派生 ID 写入 progress，
   * 使 fork 步骤即使中断，恢复时也能按派生 ID 续传（而非重新派生）。
   */
  private updateInProgressSessionId(taskIndex: number, taskType: TaskType, derivedSessionId: string): void {
    if (!this.progress) return;
    const task = this.progress.tasks.find(t => t.taskIndex === taskIndex && t.taskType === taskType);
    if (task && task.status === 'in_progress' && task.sessionId !== derivedSessionId) {
      task.sessionId = derivedSessionId;
      this.currentSessionId = derivedSessionId;
      this.saveProgress();
    }
  }

  /**
   * 记录任务开始
   */
  private recordTaskStart(
    taskIndex: number,
    taskName: string,
    sessionId: string,
    taskType: TaskType,
    outputFileName?: string
  ): void {
    this.recordTaskStatus(taskIndex, taskName, sessionId, taskType, 'in_progress', outputFileName);
  }

  /**
   * 记录任务完成
   */
  private recordTaskComplete(
    taskIndex: number,
    taskName: string,
    sessionId: string,
    taskType: TaskType,
    outputFileName?: string,
    checkResult?: boolean
  ): void {
    this.recordTaskStatus(taskIndex, taskName, sessionId, taskType, 'completed', outputFileName, checkResult);
  }

  /**
   * 获取当前日志目录名称
   */
  private getLogName(taskIndex: number, taskType: TaskType): string {
    const typeName = TASK_TYPE_NAMES[taskType];
    return `${taskIndex}_${typeName}`;
  }

  /**
   * 判断是否应该使用 resume 模式
   * 使用 resume 模式的条件：
   * 1. newSession 不为 true
   * 2. 在 resume 模式下（有 resumePath）
   * 3. 存在之前已完成的任务，或者当前任务是 in_progress 状态（中断恢复）
   */
  private shouldUseResume(taskIndex: number, newSession?: boolean): boolean {
    if (newSession) {
      return false;
    }

    const resumePath = _getResumePath();
    if (resumePath && this.progress) {
      // 检查是否有之前完成的任务
      const hasPreviousCompleted = this.progress.tasks.some(
        t => t.taskIndex < taskIndex && t.status === 'completed'
      );
      // 检查当前任务是否是 in_progress 状态（上次执行中断）
      const isCurrentTaskInProgress = this.progress.tasks.some(
        t => t.taskIndex === taskIndex && t.status === 'in_progress'
      );
      return hasPreviousCompleted || isCurrentTaskInProgress;
    }

    // 检查是否存在之前已完成的 Claude 类型任务（sessionId 非空）
    // shell 等非 Claude 任务的 sessionId 为空字符串，不会创建 Claude 会话
    const hasCompletedClaudeTask = this.progress?.tasks.some(
      t => t.taskIndex < taskIndex && t.status === 'completed' && t.sessionId !== ''
    ) || false;
    return hasCompletedClaudeTask;
  }

  /**
   * 获取收集类任务的输出目录
   */
  private getCollectOutputDir(taskIndex: number, taskType: TaskType): string {
    const typeName = TASK_TYPE_NAMES[taskType];
    const dir = path.join(this.agentDir, COLLECT_DIR, `${taskIndex}_${typeName}`);
    ensureDir(dir);
    return dir;
  }

  /**
   * 获取报告任务的输出目录（在 TaskName 目录下）
   * 如果是 forEachParallel 场景（有 workerId），则输出到 agent 目录下的 report 子目录
   * 否则输出到 taskDir 下的 report 目录
   */
  private getReportOutputDir(): string {
    // 如果是 forEachParallel 场景（有 workerId），则输出到当前 agent 目录下的 report 子目录
    if (this.workerId) {
      const dir = path.join(this.agentDir, REPORT_DIR);
      ensureDir(dir);
      return dir;
    }
    // 否则输出到 taskDir 下的 report 目录（原有的逻辑）
    const dir = path.join(this.taskDir, REPORT_DIR);
    ensureDir(dir);
    return dir;
  }

  /**
   * 获取收集类任务的完整输出路径
   */
  private getCollectOutputPath(taskIndex: number, taskType: TaskType, outputFileName: string): string {
    const dir = this.getCollectOutputDir(taskIndex, taskType);
    return path.join(dir, outputFileName);
  }

  /**
   * 获取报告任务的完整输出路径
   */
  private getReportOutputPath(outputFileName: string): string {
    const dir = this.getReportOutputDir();
    return path.join(dir, outputFileName);
  }

  /**
   * 推导某一步「JSON 产物文件」的绝对路径
   *
   * 只覆盖产物为 JSON 文件的步骤类型：
   * - collect / check → collect/<序号>_<类型>/<outputFileName>
   * - report / schema → report/<outputFileName>（forEachParallel worker 内为 <agentDir>/report/…）
   *
   * 其余类型（task / shell / summarize）的产物不是 JSON 文件，一律返回空串。
   * 纯路径推导，不读文件；文件是否存在由调用方自行判断。
   */
  private buildOutputJsonPath(taskIndex: number, taskType: TaskType, outputFileName?: string): string {
    switch (taskType) {
      case 'collect':
      case 'process':
      case 'process_collect':
      case 'check':
        return outputFileName ? this.getCollectOutputPath(taskIndex, taskType, outputFileName) : '';
      case 'report':
      case 'schema':
        return outputFileName ? this.getReportOutputPath(outputFileName) : '';
      default:
        return '';
    }
  }

  /**
   * 检查任务是否已完成
   */
  private isTaskCompleted(taskIndex: number, taskType: TaskType): boolean {
    if (!this.progress) return false;
    const task = this.progress.tasks.find(
      (t) => t.taskIndex === taskIndex && t.taskType === taskType
    );
    return task?.status === 'completed';
  }

  /**
   * 检查任务是否正在进行中
   */
  private isTaskInProgress(taskIndex: number, taskType: TaskType): boolean {
    if (!this.progress) return false;
    const task = this.progress.tasks.find(
      (t) => t.taskIndex === taskIndex && t.taskType === taskType
    );
    return task?.status === 'in_progress';
  }

  /**
   * 清理未完成任务的相关文件
   */
  private cleanupInProgressTask(taskIndex: number, taskType: TaskType): void {
    if (!this.progress) return;

    const task = this.progress.tasks.find(
      (t) => t.taskIndex === taskIndex && t.taskType === taskType
    );

    if (!task) return;

    if (taskType === 'collect' || taskType === 'process_collect' || taskType === 'check') {
      if (task.outputFileName) {
        const outputPath = this.getCollectOutputPath(taskIndex, taskType, task.outputFileName);
        if (fs.existsSync(outputPath)) {
          fs.unlinkSync(outputPath);
        }
      }
    } else if (taskType === 'report') {
      if (task.outputFileName) {
        const outputPath = this.getReportOutputPath(task.outputFileName);
        if (fs.existsSync(outputPath)) {
          fs.unlinkSync(outputPath);
        }
      }
    }
  }

  /**
   * 获取已完成任务的 sessionId
   */
  private getCompletedSessionId(taskIndex: number, taskType: TaskType): string | undefined {
    if (!this.progress) return undefined;
    const task = this.progress.tasks.find(
      (t) =>
        t.taskIndex === taskIndex &&
        t.taskType === taskType &&
        t.status === 'completed'
    );
    return task?.sessionId;
  }

  /**
   * 获取任务状态信息
   */
  private getTaskStatus(taskIndex: number, taskType: TaskType): TaskStatus | undefined {
    if (!this.progress) return undefined;
    return this.progress.tasks.find(t => t.taskIndex === taskIndex && t.taskType === taskType);
  }

  /**
   * 获取任务的 sessionId（不管状态）
   */
  private getTaskSessionId(taskIndex: number, taskType?: TaskType): string | undefined {
    if (!this.progress) return undefined;
    if (taskType) {
      const task = this.progress.tasks.find(t => t.taskIndex === taskIndex && t.taskType === taskType);
      return task?.sessionId;
    }
    const task = this.progress.tasks.find(t => t.taskIndex === taskIndex);
    return task?.sessionId;
  }

  /**
   * 创建任务日志目录
   */
  private createTaskLogDir(taskIndex: number, taskType: TaskType): string {
    if (!this.logger) return '';
    const logName = this.getLogName(taskIndex, taskType);
    return this.logger.createTaskLogDirByName(logName);
  }

  /**
   * 处理 prompt 中的变量替换
   */
  private processPrompt(prompt: string, options?: ExecOptions): string {
    if (options?.data) {
      return replaceVariables(prompt, options.data);
    }
    return prompt;
  }

  /**
   * 验证 prompt 不为空
   */
  private validatePrompt(prompt: string): void {
    if (!prompt || prompt.trim() === '') {
      throw new Error('错误: prompt 不能为空');
    }
  }

  /**
   * 验证 OutputFormat 参数
   */
  private validateOutputFormat(outputFormat: OutputFormat | undefined, methodName: string): void {
    if (!outputFormat) {
      throw new Error(`[StepWise.${methodName}] outputFormat 参数不能为空`);
    }
    const propertyKeys = Object.keys(outputFormat);
    if (propertyKeys.length === 0) {
      throw new Error(`[StepWise.${methodName}] outputFormat 不能为空对象`);
    }
    for (const [name, def] of Object.entries(outputFormat)) {
      if (!def.type) {
        throw new Error(`[StepWise.${methodName}] outputFormat.${name} 必须包含 type 属性`);
      }
      const validTypes = ['string', 'number', 'boolean', 'object', 'array'];
      if (!validTypes.includes(def.type)) {
        throw new Error(`[StepWise.${methodName}] outputFormat.${name}.type 必须是 ${validTypes.join(', ')} 之一`);
      }
    }
  }

  /**
   * 验证输出文件名参数
   */
  private validateOutputFileName(outputFileName: string | undefined, methodName: string): void {
    if (!outputFileName || outputFileName.trim() === '') {
      throw new Error(`[StepWise.${methodName}] outputFileName 参数不能为空`);
    }
    if (outputFileName.includes('..') || outputFileName.includes('/') || outputFileName.includes('\\')) {
      throw new Error(`[StepWise.${methodName}] outputFileName 包含非法字符`);
    }
  }

  /**
   * 写入任务日志
   */
  private writeTaskLogs(taskLogDir: string, result: ExecutionResult, taskIndex?: number): void {
    if (taskLogDir) {
      this.logger?.writeTaskLog(taskLogDir, OUTPUT_FILE, result.output);
      // verbose_output.txt 已由 executor 在子进程执行期间实时写入，此处不再重复
      if (result.error) {
        this.logger?.writeTaskLog(taskLogDir, 'error.txt', result.error);
      }
      // token 用量导出：仅 NDJSON 执行器（Claude/CodeAgent）的 result.tokenUsage 有值
      // 结构：{ taskIndex, sessionId, duration, tokenUsage }
      if (result.tokenUsage) {
        this.logger?.writeTaskLog(
          taskLogDir,
          'usage.json',
          JSON.stringify(
            {
              taskIndex: taskIndex ?? 0,
              sessionId: result.sessionId,
              duration: result.duration,
              tokenUsage: result.tokenUsage
            },
            null,
            2
          )
        );
      }
    }
  }

  /**
   * 带校验和自动重试的 JSON 文件读取
   *
   * 执行流程：
   * 1. 如果校验被禁用，直接返回 loadJsonFile 结果
   * 2. 检查文件是否存在：
   *    - 文件不存在 + retryOnFileMissing 启用 → 生成提示词让 AI 写入文件，然后重试
   *    - 文件不存在 + retryOnFileMissing 禁用 → 直接返回 null
   * 3. 文件存在时，读取并校验内容
   * 4. 校验通过则返回数据
   * 5. 校验失败则生成修复提示词，让 AI 修复 JSON 文件
   * 6. 重复步骤 2-5，直到成功或达到最大重试次数
   * 7. 重试耗尽后返回 null（不抛异常，保持向后兼容）
   *
   * @param outputPath JSON 文件路径
   * @param execOptions 执行选项，包含 validateOptions 配置
   * @param context 执行上下文（cwd、env、日志目录等）
   * @param validateConfig 校验配置，包含校验函数和期望格式
   */
  private async readJsonWithValidation<T>(
    outputPath: string,
    execOptions: ExecOptions | undefined,
    context: {
      cwd: string | undefined;
      env: string[] | undefined;
      taskLogDir: string;
      taskIndex: number;
      taskType: TaskType;
    },
    validateConfig: {
      /** 校验函数：解析内容并返回校验结果 */
      validate: (content: string) => ValidationResult<T>;
      /** 期望的 JSON 格式类型，用于生成修复提示词 */
      expectedFormat: 'array' | 'object';
      /** 自定义修复提示词生成函数（可选），覆盖默认的 buildFixPrompt */
      buildFixPromptFn?: (errors: SchemaValidationError[], outputPath: string) => string;
    }
  ): Promise<T | null> {
    // 解析校验配置
    const validationEnabled = execOptions?.validateOptions?.enabled !== false;
    const maxRetryAttempts = execOptions?.validateOptions?.maxRetries ?? 3;
    const retryOnFileMissing = execOptions?.validateOptions?.retryOnFileMissing !== false;

    // 禁用校验时，使用原有逻辑（直接读取文件）
    if (!validationEnabled) {
      return loadJsonFile<T>(outputPath);
    }

    // 校验循环：attempt 从 1 开始，表示第几次尝试
    for (let attempt = 1; attempt <= maxRetryAttempts + 1; attempt++) {
      // 步骤 1: 检查文件是否存在
      if (!fs.existsSync(outputPath)) {
        // 文件不存在 + 不重试 → 直接返回 null
        if (!retryOnFileMissing) {
          return null;
        }

        // 记录文件缺失日志
        this.logger?.logFileMissing(context.taskIndex, attempt, outputPath);

        // 检查是否还能重试
        if (attempt > maxRetryAttempts) {
          console.error(`[StepWise] 输出文件不存在，已重试 ${maxRetryAttempts} 次: ${outputPath}`);
          return null;
        }

        // 生成文件缺失提示词并执行
        console.log(`[StepWise] 输出文件不存在，第 ${attempt} 次重试...`);
        const missingPrompt = buildFileMissingPrompt(outputPath, validateConfig.expectedFormat);

        // 已知盲点（既有行为）：校验重试的执行结果被丢弃，若命中 429 限额等待，
        // 该等待时间不计入性能统计
        await this.executor.execute(missingPrompt, {
          cwd: context.cwd,
          env: context.env,
          sessionId: this.currentSessionId,
          useResume: true,
          // 在旧会话上继续：不用「会话缺失→新建」回退（会话丢失意味着真实上下文丢失）
          allowSessionFallback: false,
          taskLogDir: context.taskLogDir,
          promptLogFile: FILE_MISSING_PROMPT_FILE,
          // 重试是独立的一次执行，产物加前缀，不覆盖步骤本体的 command.sh
          artifactPrefix: FILE_MISSING_ARTIFACT_PREFIX,
          logger: this.logger!,
          taskIndex: context.taskIndex,
          taskType: context.taskType
        });

        // 循环继续，重新检查文件是否存在
        continue;
      }

      // 步骤 2: 读取并校验文件内容
      const fileContent = fs.readFileSync(outputPath, 'utf-8');
      const validationResult = validateConfig.validate(fileContent);

      // 步骤 3: 校验通过，返回数据
      if (validationResult.valid) {
        return validationResult.data!;
      }

      // 步骤 4: 校验失败，记录日志
      this.logger?.logValidationFailed(context.taskIndex, attempt, validationResult.errors);

      // 步骤 5: 检查是否还能重试
      if (attempt > maxRetryAttempts) {
        // 重试耗尽，记录错误并返回 null
        const errorSummary = validationResult.errors.map(e => `  - ${e.message}`).join('\n');
        console.error(`[StepWise] JSON 校验失败，已重试 ${maxRetryAttempts} 次\n错误信息:\n${errorSummary}`);
        return null;
      }

      // 步骤 6: 生成修复提示词并执行
      console.log(`[StepWise] 校验失败，第 ${attempt} 次重试...`);
      const fixPrompt = validateConfig.buildFixPromptFn
        ? validateConfig.buildFixPromptFn(validationResult.errors, outputPath)
        : buildFixPrompt(validationResult.errors, outputPath, validateConfig.expectedFormat);

      // 已知盲点（既有行为）：校验重试的执行结果被丢弃，若命中 429 限额等待，
      // 该等待时间不计入性能统计
      await this.executor.execute(fixPrompt, {
        cwd: context.cwd,
        env: context.env,
        sessionId: this.currentSessionId,
        useResume: true,
        // 在旧会话上继续：不用「会话缺失→新建」回退（会话丢失意味着真实上下文丢失）
        allowSessionFallback: false,
        taskLogDir: context.taskLogDir,
        promptLogFile: VALIDATION_FIX_PROMPT_FILE,
        // 修复重试是独立的一次执行，产物加前缀，不覆盖步骤本体的 command.sh
        artifactPrefix: VALIDATION_FIX_ARTIFACT_PREFIX,
        logger: this.logger!,
        taskIndex: context.taskIndex,
        taskType: context.taskType
      });

      // 循环继续，重新读取并校验修复后的文件
    }

    // 理论上不会到达这里，但 TypeScript 需要返回值
    return null;
  }

  /**
   * 执行 postCheckPrompt
   *
   * 产物：
   * - `post_check_prompt.txt`：本次实际下发的后检查提示词
   * - `post_check_output.txt`：后检查的判定结果（stdout），失败时写入错误信息
   *
   * 判定结果落盘的意义：debug 模式下自检复盘要把后检查当作输入文件，
   * 「后检查要求是否清晰」与「步骤产出是否满足后检查要求」都要有据可查。
   */
  @trackPerformance('postCheck')
  private async runPostCheck(
    postCheckPrompt: string,
    cwd: string | undefined,
    env: string[] | undefined,
    sessionId: string,
    taskLogDir: string,
    taskIndex: number
  ): Promise<{ duration: number; retryWaitMs: number }> {
    const startTime = Date.now();
    const processedPostCheckPrompt = this.processPrompt(postCheckPrompt);

    // 写入 postCheckPrompt 日志
    if (taskLogDir) {
      this.logger?.writeTaskLog(taskLogDir, POST_CHECK_PROMPT_FILE, processedPostCheckPrompt);
    }

    // 捕获执行结果以透传重试等待耗时（供性能统计分离实际执行时间）
    const execResult = await this.executor.execute(processedPostCheckPrompt, {
      cwd,
      env,
      sessionId,
      useResume: true,
      // 在旧会话上继续：不用「会话缺失→新建」回退（会话丢失意味着真实上下文丢失）
      allowSessionFallback: false,
      taskLogDir,
      promptLogFile: POST_CHECK_PROMPT_FILE,
      // 后检查与步骤本体共用目录，产物加前缀，不覆盖步骤本体的 command.sh
      artifactPrefix: POST_CHECK_ARTIFACT_PREFIX,
      logger: this.logger!,
      taskIndex,
      taskType: 'check'
    });

    // 判定结果落盘：自检复盘要拿它当输入
    if (taskLogDir) {
      const content = execResult.success
        ? (execResult.output ?? '')
        : `后检查执行失败：${execResult.error ?? '未知错误'}`;
      this.logger?.writeTaskLog(taskLogDir, POST_CHECK_OUTPUT_FILE, content);
    }

    return { duration: Date.now() - startTime, retryWaitMs: execResult.retryWaitMs ?? 0 };
  }

  /**
   * 触发后检查，按 debug 模式区分失败语义
   *
   * - 生产模式：后检查失败向上抛出，中断该 exec* 调用（既有行为，不改动）
   * - debug 模式：后检查失败**不中断**步骤，只记录日志并继续走自检复盘
   *   ——自检是诊断手段，不应因为诊断对象本身出错而丢失；
   *   「后检查未完成」这一事实会通过 post_check_output.txt 呈现给审查者。
   *
   * @returns 本轮后检查产出的文件（未配置后检查时为 undefined）
   */
  private async triggerPostCheck(
    postCheckPrompt: string,
    cwd: string | undefined,
    env: string[] | undefined,
    sessionId: string,
    taskLogDir: string,
    taskIndex: number
  ): Promise<{ promptFilePath: string; outputFilePath: string } | undefined> {
    // 只有本轮真的跑了后检查，才把它的产物交给自检——
    // 否则断点恢复时会把上一轮残留的 post_check_*.txt 当成本轮输入
    const files = {
      promptFilePath: path.join(taskLogDir, POST_CHECK_PROMPT_FILE),
      outputFilePath: path.join(taskLogDir, POST_CHECK_OUTPUT_FILE)
    };

    if (!_isDebugMode()) {
      await this.runPostCheck(postCheckPrompt, cwd, env, sessionId, taskLogDir, taskIndex);
      return files;
    }

    try {
      await this.runPostCheck(postCheckPrompt, cwd, env, sessionId, taskLogDir, taskIndex);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger?.writeSummaryLog(`[debug] 后检查执行失败，已跳过（不影响主流程）: ${errorMsg}`);
      console.warn(`[StepWise] 后检查执行失败，已跳过: ${errorMsg}`);
      // 判定结果文件仍要落盘，让自检复盘知道「后检查没跑成」
      if (taskLogDir) {
        this.logger?.writeTaskLog(
          taskLogDir,
          POST_CHECK_OUTPUT_FILE,
          `后检查执行失败：${errorMsg}`
        );
      }
    }
    return files;
  }

  /**
   * debug 模式自检复盘
   *
   * 在**全新会话**中把这一步的输入文件交给一个独立审查者，复盘**输入本身**
   * 的工作流程与思路（目标与思路是否清晰 / 是否需要补充 / 是否冗余 /
   * 是否有逻辑错误），报告写入步骤日志目录下的 self_check.md（与 output.txt 同级）。
   *
   * 输入文件：
   * 1. prompt.txt —— 本步骤收到的提示词
   * 2. output.txt —— 本步骤的最终输出
   * 3. post_check_prompt.txt / post_check_output.txt —— 该步骤配置了 postCheckPrompt 时才有
   * 4. 提示词要求加载的 SKILL.md —— 由 skillResolver 定位
   *
   * 执行轨迹（verbose_output.txt）**不作为输入**：它既不是审查对象，
   * 又是「模型执行层面问题」的唯一来源；执行层面的问题由提示词里的禁止清单排除。
   *
   * 四条关键约束：
   * 1. 不调用 getNextTaskIndex()，复用父任务 taskIndex —— 否则恢复模式下任务序号整体错位；
   * 2. 审查者与步骤本体**共用步骤目录**，靠 `self_check_` 前缀区分产物
   *    （command.sh / execution_info.json / debug.log / verbose_output.txt 均不受影响）；
   * 3. self_check.md **必须存在**：审查者没写文件时由框架补一份说明文件；
   * 4. 失败一律吞掉，绝不影响主流程。
   */
  @trackPerformance('selfCheck')
  private async runSelfCheck(params: {
    taskIndex: number;
    taskType: TaskType;
    taskLogDir: string;
    cwd: string | undefined;
    env: string[] | undefined;
    allowRead?: string[];
    allowWrite?: string[];
    /** 该步骤的真实产出文件（collect/report 的 JSON 等），存在时纳入审查输入 */
    resultFilePath?: string;
    /** 本轮真实执行过的后检查产物（不传则视为本轮没有后检查） */
    postCheckFiles?: { promptFilePath: string; outputFilePath: string };
  }): Promise<{ duration: number; retryWaitMs: number }> {
    if (!_isDebugMode()) return { duration: 0, retryWaitMs: 0 };

    const {
      taskIndex, taskType, taskLogDir, cwd, env, allowRead, allowWrite,
      resultFilePath, postCheckFiles
    } = params;

    // 两层 try 是有意为之：外层兜住「准备阶段」异常（拼路径、读文件、构造提示词），
    // 此时尚未 logTaskStart，不需要配对的 logTaskComplete；内层只兜执行阶段的异常，
    // 此时已经打过 logTaskStart，必须补一条 logTaskComplete 保持开始/结束日志成对。
    try {
      // 报告与证据同级：logs/{n}_{type}/self_check.md
      const reportPath = path.join(taskLogDir, SELF_CHECK_FILE);
      const stepLabel = TASK_TYPE_NAMES[taskType];

      // 清掉上一轮遗留的报告：断点恢复会复用同一个步骤目录，
      // 旧报告若留下会被当成本轮结论（「文件存在」不再等于「本轮审查者写的」）。
      // 必须放在最前面：下面任何一步抛错都会走到外层 catch 的兜底，
      // 而兜底逻辑是「文件已存在就直接返回」，若此时旧报告还在，
      // 上一轮的结论就会冒充本轮结论。
      this.removeFileSafe(reportPath);

      // ---- 组装输入文件 ----
      const promptFilePath = path.join(taskLogDir, PROMPT_FILE);
      const outputFilePath = path.join(taskLogDir, OUTPUT_FILE);

      // 真实产出文件（collect/report 的 JSON）：审查者要能看到这一步到底交付了什么
      const hasResultFile = !!resultFilePath && fs.existsSync(resultFilePath);

      // 后检查的提示词与判定结果：只有本轮真的跑过后检查才算数，
      // 避免断点恢复时把上一轮残留的 post_check_*.txt 当成本轮输入
      const postCheckPromptFilePath = postCheckFiles?.promptFilePath;
      const postCheckOutputFilePath = postCheckFiles?.outputFilePath;
      const hasPostCheckPrompt = !!postCheckPromptFilePath && fs.existsSync(postCheckPromptFilePath);
      const hasPostCheckOutput = !!postCheckOutputFilePath && fs.existsSync(postCheckOutputFilePath);

      // Skill 引用解析：提示词点名 + 各次执行轨迹里出现过的 SKILL.md
      // 轨迹按执行分文件存放（verbose_output.txt / post_check_verbose_output.txt …），
      // 这里全部扫一遍，避免漏掉在重试或后检查里加载的 skill。
      // 排除自检自己的轨迹：审查者读它会形成自指。
      const promptText = this.readTextFileSafe(promptFilePath, 0);
      const traceText = this.readStepTraceText(taskLogDir);
      const skillResolution = resolveSkillRefs({ promptText, traceText, cwd });
      const skillFilePaths = skillResolution.skillFiles.map(s => s.filePath);

      const prompt = buildSelfCheckPrompt({
        taskName: _getTaskName(),
        stepLabel,
        taskIndex,
        promptFilePath,
        outputFilePath,
        resultFilePath: hasResultFile ? resultFilePath : undefined,
        postCheckPromptFilePath: hasPostCheckPrompt ? postCheckPromptFilePath : undefined,
        postCheckOutputFilePath: hasPostCheckOutput ? postCheckOutputFilePath : undefined,
        skillFilePaths,
        skillDirs: skillResolution.skillDirs,
        skillUnresolved: skillResolution.unresolved,
        reportPath
      });

      // 全新会话下审查者没有记忆，必须显式放行 agentDir 才能读到证据文件；
      // skill 文件通常在 cwd 下，配置了读取白名单时也要放行它所在目录。
      // 真实产出文件（如 report 步骤的 {taskDir}/report/*.json）可能落在 agentDir 之外，
      // 审查者读不到就等于没给这份输入，所以其所在目录也要一并放行。
      const extraReadDirs = [this.agentDir, taskLogDir];
      for (const skill of skillResolution.skillFiles) {
        extraReadDirs.push(path.dirname(skill.filePath));
      }
      if (hasResultFile) {
        extraReadDirs.push(path.dirname(resultFilePath));
      }
      const accessPrompt = this.buildMergedFileAccessPrompt(allowRead, allowWrite, extraReadDirs);
      const fullPrompt = accessPrompt ? `${accessPrompt}\n\n---\n\n${prompt}` : prompt;

      // 审查者提示词与步骤本体的 prompt.txt 同目录，靠文件名区分
      this.logger?.writeTaskLog(taskLogDir, SELF_CHECK_PROMPT_FILE, fullPrompt);

      // 预生成新 sessionId：既保证走 --session-id 分支创建全新会话，也让开始日志能记录真实 ID
      const reviewSessionId = generateUUID();
      this.logger?.logTaskStart(taskIndex, 'self_check', reviewSessionId);

      const startTime = Date.now();

      try {
        const result = await this.executor.execute(fullPrompt, {
          cwd,
          env,
          sessionId: reviewSessionId,
          useResume: false,
          // 与步骤本体共用目录，产物加前缀，绝不覆盖步骤本体的文件
          taskLogDir,
          promptLogFile: SELF_CHECK_PROMPT_FILE,
          artifactPrefix: SELF_CHECK_ARTIFACT_PREFIX,
          logger: this.logger!,
          taskIndex,
          taskType: 'self_check'
        });

        // 刻意不写回 currentSessionId：自检是旁路，不能污染主会话
        if (result.sessionId !== reviewSessionId) {
          console.log(`[StepWise] 自检会话实际 sessionId: ${result.sessionId}`);
        }

        const duration = Date.now() - startTime;
        // 捕获 retryWaitMs 透传给性能统计，使其能把 429/503 等待与实际执行耗时分开
        const retryWaitMs = result.retryWaitMs ?? 0;

        this.logger?.logTaskComplete(
          taskIndex,
          'self_check',
          result.success,
          duration,
          result.error
        );

        // 报告必须存在：审查者没写文件时补一份说明（不得谎报「未发现问题」）
        this.ensureSelfCheckReport(
          reportPath,
          stepLabel,
          taskIndex,
          result.success
            ? '审查者未生成报告文件。'
            : `自检执行失败：${result.error ?? '未知错误'}`
        );

        // 返回值供 @trackPerformance 装饰器提取（与 runPostCheck 同约定）
        return { duration, retryWaitMs };
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        this.logger?.logTaskComplete(taskIndex, 'self_check', false, Date.now() - startTime, errorMsg);
        // 自检失败不影响主流程，只记录日志
        console.warn(`[StepWise] 自检复盘执行失败，已跳过: ${errorMsg}`);
        this.ensureSelfCheckReport(reportPath, stepLabel, taskIndex, `自检执行失败：${errorMsg}`);
        return { duration: Date.now() - startTime, retryWaitMs: 0 };
      }
    } catch (error) {
      // 自检是调试辅助，任何异常都不得中断被调试的流程
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.warn(`[StepWise] 自检复盘准备失败，已跳过: ${errorMsg}`);
      this.ensureSelfCheckReport(
        path.join(taskLogDir, SELF_CHECK_FILE),
        TASK_TYPE_NAMES[taskType],
        taskIndex,
        `自检准备失败：${errorMsg}`
      );
      return { duration: 0, retryWaitMs: 0 };
    }
  }

  /**
   * 读取某步骤目录下所有执行轨迹的文本（供 Skill 引用解析使用）
   *
   * 一个步骤目录里每次执行各有一份轨迹（verbose_output.txt /
   * post_check_verbose_output.txt / file_missing_verbose_output.txt …），
   * 全部拼起来扫一遍，避免漏掉在重试或后检查里加载的 skill。
   *
   * 排除自检自己的轨迹（self_check_verbose_output.txt）：审查者读它会形成自指。
   * 总长度上限 5 MB，超出部分丢弃——只用于匹配 SKILL.md 路径，不需要全文。
   */
  private readStepTraceText(taskLogDir: string): string {
    const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
    let entries: string[];
    try {
      entries = fs.readdirSync(taskLogDir);
    } catch {
      return '';
    }

    const parts: string[] = [];
    let total = 0;
    for (const entry of entries) {
      if (!entry.endsWith(TRACE_FILE)) continue;
      if (entry.startsWith(SELF_CHECK_ARTIFACT_PREFIX)) continue;

      // 先看文件大小再决定读多少，避免峰值内存超过上限
      let size: number;
      try {
        size = fs.statSync(path.join(taskLogDir, entry)).size;
      } catch {
        continue;
      }
      const remaining = MAX_TOTAL_BYTES - total;
      if (remaining <= 0) break;
      if (size <= 0) continue;

      const text = this.readTextFileSafe(
        path.join(taskLogDir, entry),
        Math.min(size, remaining)
      );
      if (!text) continue;
      total += text.length;
      parts.push(text);
    }
    return parts.join('\n');
  }

  /**
   * 安全删除文件（不存在或删不掉时静默忽略）
   */
  private removeFileSafe(filePath: string): void {
    try {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // 删不掉就留着，后续兜底逻辑会按「文件是否存在」处理
    }
  }

  /**
   * 保证 self_check.md 存在
   *
   * 审查者可能没写文件（执行失败、或它没遵守「必须创建」的约束）。
   * 此时由框架补一份**如实说明未完成**的文件——绝不谎报「未发现问题」。
   *
   * @param reportPath 报告文件路径
   * @param stepLabel 步骤类型名
   * @param taskIndex 任务序号
   * @param reason 未生成报告的原因
   */
  private ensureSelfCheckReport(
    reportPath: string,
    stepLabel: string,
    taskIndex: number,
    reason: string
  ): void {
    try {
      if (fs.existsSync(reportPath)) return;
      const content = `# 自检复盘：${stepLabel}（任务 ${taskIndex}）\n\n> ${reason}详见同目录 ${SELF_CHECK_ARTIFACT_PREFIX}verbose_output.txt。\n`;
      this.logger?.writeTaskLog(path.dirname(reportPath), SELF_CHECK_FILE, content);
    } catch {
      // 兜底本身失败也不能影响主流程
    }
  }

  /**
   * 安全读取文本文件（不存在或读失败时返回空串）
   *
   * @param filePath 文件路径
   * @param maxBytes 最多读取的字节数（0 表示不限制）；超长时只读前 maxBytes
   */
  private readTextFileSafe(filePath: string, maxBytes: number): string {
    try {
      if (!fs.existsSync(filePath)) return '';
      if (maxBytes > 0) {
        const stat = fs.statSync(filePath);
        if (stat.size <= maxBytes) {
          return fs.readFileSync(filePath, 'utf-8');
        }
        const fd = fs.openSync(filePath, 'r');
        try {
          const buffer = Buffer.alloc(maxBytes);
          const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
          return buffer.subarray(0, bytesRead).toString('utf-8');
        } finally {
          fs.closeSync(fd);
        }
      }
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return '';
    }
  }

  /**
   * 应用调试模式提示
   */
  private applyDebugModeHint(extraPrompt: string, debugMode: boolean): string {
    if (debugMode) {
      return '\n\n【调试模式】' + extraPrompt + '\n\n注意： 当前处于调试模式，请只收集 **1 条** 数据即可。';
    }
    return extraPrompt;
  }

  /**
   * 过滤调试模式数据
   */
  private filterDebugData(data: Record<string, any>[], debugMode: boolean): Record<string, any>[] {
    return debugMode && data.length > 0 ? [data[0]] : data;
  }

  /**
   * 执行普通任务
   */
  @trackPerformance('prompt')
  async execPrompt(prompt: string, options?: ExecOptions): Promise<ExecutionResult> {
    this.validatePrompt(prompt);
    this.validateSessionIdOption(options);

    const effectiveCwd = this.getEffectiveCwd(options?.cwd);
    const effectiveEnv = this.getEffectiveEnv(options?.env);
    const resumePath = _getResumePath();
    const taskType: TaskType = 'task';
    const taskIndex = this.getNextTaskIndex(taskType);
    // 本步产物是 output.txt，不是 JSON 文件 → 无 JSON 产物路径
    this._currentOutputJsonPath = '';

    // 处理变量替换
    const processedPrompt = this.processPrompt(prompt, options);

    // 注入文件访问限制提示词
    const promptWithAccess = this.injectFileAccessPrompt(processedPrompt, options);

    // 检查是否需要恢复（断点续传）
    // 即使调用者显式指定了 sessionId，也按历史进度走断点恢复：历史 sessionId 优先，
    // options.sessionId 仅在新任务（无历史记录）时用于创建会话
    if (resumePath && this.isTaskCompleted(taskIndex, taskType)) {
      const sessionId = this.getCompletedSessionId(taskIndex, taskType);
      // 重要：恢复 sessionId 到 currentSessionId，确保后续任务能复用
      if (sessionId) {
        this.currentSessionId = sessionId;
      }
      this.logger?.logTaskSkipped(taskIndex, taskType);
      return {
        sessionId: sessionId || '',
        output: '',
        success: true,
        timestamp: Date.now(),
        duration: 0
      };
    }

    // 检查是否有 in_progress 的任务需要重新执行
    // 历史 sessionId 优先：若 in_progress 记录已有派生 ID（fork 中断），用派生 ID 续传而非重新派生
    let effectiveOptions = options;
    if (resumePath && this.isTaskInProgress(taskIndex, taskType)) {
      const resumedSessionId = this.getTaskSessionId(taskIndex, taskType);
      if (resumedSessionId) {
        this.currentSessionId = resumedSessionId;
      }
      this.cleanupInProgressTask(taskIndex, taskType);
      // 命中历史：用历史 sessionId 覆盖，并按「是否用户主动 fork」决定续传还是重新 fork
      effectiveOptions = this.buildResumedExecOptions(options, resumedSessionId, effectiveCwd);
    }

    const sessionId = await this.getOrCreateSessionIdWithSummarize(effectiveOptions?.newSession, effectiveCwd, effectiveEnv, effectiveOptions?.sessionId);
    const taskLogDir = this.createTaskLogDir(taskIndex, taskType);
    this._currentTaskLogDir = taskLogDir;
    // 解析 fork / useResume：指定 sessionId（含 fork）时强制 useResume，从 sessionId 派生新会话
    const { fork, useResume, allowSessionFallback } = this.resolveForkAndResume(effectiveOptions, taskIndex, taskType, sessionId);

    // 并行 worktree 场景：跨目录 session 处理（fork 软链 / 纯 sessionId 报错）
    this.handleParallelCrossCwdSession(fork, effectiveCwd, sessionId);

    this.logger?.logTaskStart(taskIndex, taskType, sessionId);

    if (taskLogDir) {
      this.logger?.writeTaskLog(taskLogDir, PROMPT_FILE, promptWithAccess);
    }

    this.recordTaskStart(taskIndex, `${taskIndex}_task`, sessionId, taskType);

    const result = await this.executor.execute(promptWithAccess, {
      cwd: effectiveCwd,
      env: effectiveEnv,
      sessionId: sessionId,
      useResume,
      fork,
      allowSessionFallback,
      taskLogDir,
      promptLogFile: PROMPT_FILE,
      logger: this.logger!,
      taskIndex,
      taskType,
      // fork 派生 ID 实时回写：解析到 init session_id 时立即更新 progress，中断后可按派生 ID 恢复
      onDerivedSessionId: (derivedId) => this.updateInProgressSessionId(taskIndex, taskType, derivedId)
    });

    this.writeTaskLogs(taskLogDir, result, taskIndex);

    // 重要：更新 currentSessionId 为实际使用的 sessionId
    // OpenCode 等执行器可能从 stdout 解析出真实的 sessionId
    if (result.success && result.sessionId !== sessionId) {
      this.currentSessionId = result.sessionId;
    }

    this.logger?.logTaskComplete(taskIndex, taskType, result.success, result.duration, result.error);

    if (result.success) {
      const postCheckFiles = options?.postCheckPrompt
        ? await this.triggerPostCheck(options.postCheckPrompt, effectiveCwd, effectiveEnv, result.sessionId, taskLogDir, taskIndex)
        : undefined;
      // debug 模式：主步骤成功后追加一次自检复盘
      await this.runSelfCheck({
        taskIndex, taskType, taskLogDir,
        cwd: effectiveCwd, env: effectiveEnv,
        allowRead: options?.allowRead, allowWrite: options?.allowWrite,
        postCheckFiles
      });
      this.recordTaskComplete(taskIndex, `${taskIndex}_task`, result.sessionId, taskType);
    }

    return result;
  }

  /**
   * 执行收集任务
   */
  @trackPerformance('prompt')
  async execCollectPrompt(
    prompt: string,
    outputFormat: OutputFormat,
    options?: ExecOptions
  ): Promise<CollectResult> {
    this.validatePrompt(prompt);
    this.validateOutputFormat(outputFormat, 'execCollectPrompt');
    this.validateSessionIdOption(options);

    const effectiveCwd = this.getEffectiveCwd(options?.cwd);
    const effectiveEnv = this.getEffectiveEnv(options?.env);
    const resumePath = _getResumePath();
    const debugMode = _isDebugMode();
    const taskType: TaskType = 'collect';
    const taskIndex = this.getNextTaskIndex(taskType);

    // 生成默认输出文件名
    const outputFileName = `collect_${taskIndex}.json`;
    // 本步产物：collect/<序号>_collect/collect_<序号>.json（由 AI 写入）
    this._currentOutputJsonPath = this.buildOutputJsonPath(taskIndex, taskType, outputFileName);

    // 处理变量替换
    const processedPrompt = this.processPrompt(prompt, options);

    // 注入文件访问限制提示词
    const promptWithAccess = this.injectFileAccessPrompt(processedPrompt, options);

    // 检查是否需要恢复（断点续传）
    // 即使调用者显式指定了 sessionId，也按历史进度走断点恢复：历史 sessionId 优先，
    // options.sessionId 仅在新任务（无历史记录）时用于创建会话
    if (resumePath && this.isTaskCompleted(taskIndex, taskType)) {
      const sessionId = this.getCompletedSessionId(taskIndex, taskType);
      if (sessionId) {
        this.currentSessionId = sessionId;
      }
      this.logger?.logTaskSkipped(taskIndex, taskType);
      const outputPath = this.getCollectOutputPath(taskIndex, taskType, outputFileName);
      const data = loadJsonFile<Record<string, any>[]>(outputPath) || [];
      return {
        sessionId: sessionId || '',
        output: '',
        success: true,
        timestamp: Date.now(),
        duration: 0,
        data: this.filterDebugData(data, debugMode)
      };
    }

    // 检查是否有 in_progress 的任务需要重新执行
    // 历史 sessionId 优先：若 in_progress 记录已有派生 ID（fork 中断），用派生 ID 续传而非重新派生
    let effectiveOptions = options;
    if (resumePath && this.isTaskInProgress(taskIndex, taskType)) {
      const resumedSessionId = this.getTaskSessionId(taskIndex, taskType);
      if (resumedSessionId) {
        this.currentSessionId = resumedSessionId;
      }
      this.cleanupInProgressTask(taskIndex, taskType);
      // 命中历史：用历史 sessionId 覆盖，并按「是否用户主动 fork」决定续传还是重新 fork
      effectiveOptions = this.buildResumedExecOptions(options, resumedSessionId, effectiveCwd);
    }

    const sessionId = await this.getOrCreateSessionIdWithSummarize(effectiveOptions?.newSession, effectiveCwd, effectiveEnv, effectiveOptions?.sessionId);
    const taskLogDir = this.createTaskLogDir(taskIndex, taskType);
    this._currentTaskLogDir = taskLogDir;
    const outputPath = this.getCollectOutputPath(taskIndex, taskType, outputFileName);
    // 解析 fork / useResume：指定 sessionId（含 fork）时强制 useResume，从 sessionId 派生新会话
    const { fork, useResume, allowSessionFallback } = this.resolveForkAndResume(effectiveOptions, taskIndex, taskType, sessionId);

    // 并行 worktree 场景：跨目录 session 处理（fork 软链 / 纯 sessionId 报错）
    this.handleParallelCrossCwdSession(fork, effectiveCwd, sessionId);

    // 构建完整提示词
    const extraPrompt = this.applyDebugModeHint(
      buildCollectPrompt(outputFormat, outputPath, effectiveCwd),
      debugMode
    );

    const fullPrompt = buildFullPrompt(promptWithAccess, extraPrompt);

    this.logger?.logTaskStart(taskIndex, taskType, sessionId);

    if (taskLogDir) {
      this.logger?.writeTaskLog(taskLogDir, PROMPT_FILE, fullPrompt);
    }

    this.recordTaskStart(taskIndex, `${taskIndex}_collect`, sessionId, taskType, outputFileName);

    const result = await this.executor.execute(fullPrompt, {
      cwd: effectiveCwd,
      env: effectiveEnv,
      sessionId: sessionId,
      useResume,
      fork,
      allowSessionFallback,
      taskLogDir,
      promptLogFile: PROMPT_FILE,
      logger: this.logger!,
      taskIndex,
      taskType,
      // fork 派生 ID 实时回写：解析到 init session_id 时立即更新 progress，中断后可按派生 ID 恢复
      onDerivedSessionId: (derivedId) => this.updateInProgressSessionId(taskIndex, taskType, derivedId)
    });

    this.writeTaskLogs(taskLogDir, result, taskIndex);

    // 重要：更新 currentSessionId 为实际使用的 sessionId
    if (result.success && result.sessionId !== sessionId) {
      this.currentSessionId = result.sessionId;
    }

    // 在读取 JSON 之前执行 postCheckPrompt
    let postCheckFiles: { promptFilePath: string; outputFilePath: string } | undefined;
    if (result.success && options?.postCheckPrompt) {
      postCheckFiles = await this.triggerPostCheck(options.postCheckPrompt, effectiveCwd, effectiveEnv, result.sessionId, taskLogDir, taskIndex);
    }

    // debug 模式：主步骤成功后追加一次自检复盘
    if (result.success) {
      await this.runSelfCheck({
        taskIndex, taskType, taskLogDir,
        cwd: effectiveCwd, env: effectiveEnv,
        allowRead: options?.allowRead, allowWrite: options?.allowWrite,
        // 这一步真正交付的数据（collect/report 的 JSON），审查者要能看到
        resultFilePath: outputPath,
        postCheckFiles
      });
    }

    let data: Record<string, any>[] = [];
    if (result.success) {
      data = await this.readJsonWithValidation<Record<string, any>[]>(
        outputPath,
        options,
        { cwd: effectiveCwd, env: effectiveEnv, taskLogDir, taskIndex, taskType },
        {
          validate: (content) => validateJsonArray(content, { format: outputFormat, validateFields: true }),
          expectedFormat: 'array'
        }
      ) || [];
    }

    this.logger?.logTaskComplete(taskIndex, taskType, result.success, result.duration, result.error);

    if (result.success) {
      this.recordTaskComplete(taskIndex, `${taskIndex}_collect`, result.sessionId, taskType, outputFileName);
    }

    return {
      ...result,
      data: this.filterDebugData(data, debugMode)
    };
  }

  /**
   * 执行检查任务
   * 输出文件名固定为 check_result.json， 存放在 Agent 的 check 目录
   */
  @trackPerformance('prompt')
  async execCheckPrompt(
    prompt: string,
    options?: ExecOptions
  ): Promise<CheckResult> {
    this.validatePrompt(prompt);
    this.validateSessionIdOption(options);

    const effectiveCwd = this.getEffectiveCwd(options?.cwd);
    const effectiveEnv = this.getEffectiveEnv(options?.env);
    const resumePath = _getResumePath();
    const taskType: TaskType = 'check';
    const taskIndex = this.getNextTaskIndex(taskType);

    // 固定的输出文件名
    const outputFileName = 'check_result.json';
    // 本步产物：collect/<序号>_check/check_result.json（由 AI 写入）
    this._currentOutputJsonPath = this.buildOutputJsonPath(taskIndex, taskType, outputFileName);

    // 处理变量替换
    const processedPrompt = this.processPrompt(prompt, options);

    // 注入文件访问限制提示词
    const promptWithAccess = this.injectFileAccessPrompt(processedPrompt, options);

    // 检查是否需要恢复（断点续传）
    // 即使调用者显式指定了 sessionId，也按历史进度走断点恢复：历史 sessionId 优先，
    // options.sessionId 仅在新任务（无历史记录）时用于创建会话
    if (resumePath && this.isTaskCompleted(taskIndex, taskType)) {
      const sessionId = this.getCompletedSessionId(taskIndex, taskType);
      // 恢复 sessionId，确保后续任务能复用
      if (sessionId) {
        this.currentSessionId = sessionId;
      }
      this.logger?.logTaskSkipped(taskIndex, taskType);

      // 优先从 progress.json 读取 checkResult
      const taskStatus = this.getTaskStatus(taskIndex, taskType);
      let checkResult = taskStatus?.checkResult;

      // 向后兼容：如果 progress.json 中没有，尝试从文件读取
      if (checkResult === undefined) {
        const outputPath = this.getCollectOutputPath(taskIndex, taskType, outputFileName);
        const checkData = loadJsonFile<{ result: boolean }>(outputPath);
        checkResult = checkData?.result ?? false;
      }

      return {
        sessionId: sessionId || '',
        output: '',
        success: true,
        timestamp: Date.now(),
        duration: 0,
        result: checkResult
      };
    }

    // 检查是否有 in_progress 的任务需要重新执行
    // 历史 sessionId 优先：若 in_progress 记录已有派生 ID（fork 中断），用派生 ID 续传而非重新派生
    let effectiveOptions = options;
    if (resumePath && this.isTaskInProgress(taskIndex, taskType)) {
      const resumedSessionId = this.getTaskSessionId(taskIndex, taskType);
      if (resumedSessionId) {
        this.currentSessionId = resumedSessionId;
      }
      this.cleanupInProgressTask(taskIndex, taskType);
      // 命中历史：用历史 sessionId 覆盖，并按「是否用户主动 fork」决定续传还是重新 fork
      effectiveOptions = this.buildResumedExecOptions(options, resumedSessionId, effectiveCwd);
    }

    const sessionId = await this.getOrCreateSessionIdWithSummarize(effectiveOptions?.newSession, effectiveCwd, effectiveEnv, effectiveOptions?.sessionId);
    const taskLogDir = this.createTaskLogDir(taskIndex, taskType);
    this._currentTaskLogDir = taskLogDir;
    const outputPath = this.getCollectOutputPath(taskIndex, taskType, outputFileName);
    // 解析 fork / useResume：指定 sessionId（含 fork）时强制 useResume，从 sessionId 派生新会话
    const { fork, useResume, allowSessionFallback } = this.resolveForkAndResume(effectiveOptions, taskIndex, taskType, sessionId);

    // 并行 worktree 场景：跨目录 session 处理（fork 软链 / 纯 sessionId 报错）
    this.handleParallelCrossCwdSession(fork, effectiveCwd, sessionId);

    // 构建完整提示词
    const extraPrompt = buildPostCheckPrompt(outputPath, promptWithAccess, effectiveCwd);
    const fullPrompt = buildFullPrompt(promptWithAccess, extraPrompt);

    this.logger?.logTaskStart(taskIndex, taskType, sessionId);

    if (taskLogDir) {
      this.logger?.writeTaskLog(taskLogDir, PROMPT_FILE, fullPrompt);
    }

    this.recordTaskStart(taskIndex, `${taskIndex}_check`, sessionId, taskType, outputFileName);

    const result = await this.executor.execute(fullPrompt, {
      cwd: effectiveCwd,
      env: effectiveEnv,
      sessionId: sessionId,
      useResume,
      fork,
      allowSessionFallback,
      taskLogDir,
      promptLogFile: PROMPT_FILE,
      logger: this.logger!,
      taskIndex,
      taskType,
      // fork 派生 ID 实时回写：解析到 init session_id 时立即更新 progress，中断后可按派生 ID 恢复
      onDerivedSessionId: (derivedId) => this.updateInProgressSessionId(taskIndex, taskType, derivedId)
    });

    this.writeTaskLogs(taskLogDir, result, taskIndex);

    // 重要：更新 currentSessionId 为实际使用的 sessionId
    if (result.success && result.sessionId !== sessionId) {
      this.currentSessionId = result.sessionId;
    }

    // 在读取 check result JSON 之前执行 postCheckPrompt
    let postCheckFiles: { promptFilePath: string; outputFilePath: string } | undefined;
    if (result.success && options?.postCheckPrompt) {
      postCheckFiles = await this.triggerPostCheck(options.postCheckPrompt, effectiveCwd, effectiveEnv, result.sessionId, taskLogDir, taskIndex);
    }

    // debug 模式：主步骤成功后追加一次自检复盘
    if (result.success) {
      await this.runSelfCheck({
        taskIndex, taskType, taskLogDir,
        cwd: effectiveCwd, env: effectiveEnv,
        allowRead: options?.allowRead, allowWrite: options?.allowWrite,
        // 这一步真正交付的数据（check result JSON），审查者要能看到
        resultFilePath: outputPath,
        postCheckFiles
      });
    }

    let checkResult = false;
    if (result.success) {
      const checkData = await this.readJsonWithValidation<{ result: boolean }>(
        outputPath,
        options,
        { cwd: effectiveCwd, env: effectiveEnv, taskLogDir, taskIndex, taskType },
        {
          validate: (content) => validateJsonObject(content, {
            requiredFields: [{ name: 'result', type: 'boolean' }]
          }),
          expectedFormat: 'object'
        }
      );
      checkResult = checkData?.result ?? false;
    }

    this.logger?.logTaskComplete(taskIndex, taskType, result.success, result.duration, result.error);

    if (result.success) {
      this.recordTaskComplete(taskIndex, `${taskIndex}_check`, result.sessionId, taskType, outputFileName, checkResult);
    }

    return {
      ...result,
      result: checkResult
    };
  }

  /**
   * 执行报告任务
   * 输出到 TaskName 目录的 report/ 子目录
   */
  @trackPerformance('prompt')
  async execReport(
    prompt: string,
    outputFormat: OutputFormat,
    outputFileName: string,
    options?: ExecOptions
  ): Promise<CollectResult> {
    this.validatePrompt(prompt);
    this.validateOutputFormat(outputFormat, 'execReport');
    this.validateOutputFileName(outputFileName, 'execReport');
    this.validateSessionIdOption(options);

    const effectiveCwd = this.getEffectiveCwd(options?.cwd);
    const effectiveEnv = this.getEffectiveEnv(options?.env);
    const resumePath = _getResumePath();
    const debugMode = _isDebugMode();
    const taskType: TaskType = 'report';
    const taskIndex = this.getNextTaskIndex(taskType);
    // 本步产物：report/<文件名>（forEachParallel worker 内为 <agentDir>/report/<文件名>，由 AI 写入）
    this._currentOutputJsonPath = this.buildOutputJsonPath(taskIndex, taskType, outputFileName);

    // 处理变量替换
    const processedPrompt = this.processPrompt(prompt, options);

    // 注入文件访问限制提示词
    const promptWithAccess = this.injectFileAccessPrompt(processedPrompt, options);

    // 检查是否需要恢复（断点续传）
    // 即使调用者显式指定了 sessionId，也按历史进度走断点恢复：历史 sessionId 优先，
    // options.sessionId 仅在新任务（无历史记录）时用于创建会话
    if (resumePath && this.isTaskCompleted(taskIndex, taskType)) {
      const sessionId = this.getCompletedSessionId(taskIndex, taskType);
      // 重要：恢复 sessionId 到 currentSessionId，确保后续任务能复用
      if (sessionId) {
        this.currentSessionId = sessionId;
      }
      this.logger?.logTaskSkipped(taskIndex, taskType);
      const outputPath = this.getReportOutputPath(outputFileName);
      const data = loadJsonFile<Record<string, any>[]>(outputPath) || [];
      return {
        sessionId: sessionId || '',
        output: '',
        success: true,
        timestamp: Date.now(),
        duration: 0,
        data: this.filterDebugData(data, debugMode)
      };
    }

    // 检查是否有 in_progress 的任务需要重新执行
    // 历史 sessionId 优先：若 in_progress 记录已有派生 ID（fork 中断），用派生 ID 续传而非重新派生
    let effectiveOptions = options;
    if (resumePath && this.isTaskInProgress(taskIndex, taskType)) {
      const resumedSessionId = this.getTaskSessionId(taskIndex, taskType);
      if (resumedSessionId) {
        this.currentSessionId = resumedSessionId;
      }
      this.cleanupInProgressTask(taskIndex, taskType);
      // 命中历史：用历史 sessionId 覆盖，并按「是否用户主动 fork」决定续传还是重新 fork
      effectiveOptions = this.buildResumedExecOptions(options, resumedSessionId, effectiveCwd);
    }

    const sessionId = await this.getOrCreateSessionIdWithSummarize(effectiveOptions?.newSession, effectiveCwd, effectiveEnv, effectiveOptions?.sessionId);
    const taskLogDir = this.createTaskLogDir(taskIndex, taskType);
    this._currentTaskLogDir = taskLogDir;
    const outputPath = this.getReportOutputPath(outputFileName);
    // 解析 fork / useResume：指定 sessionId（含 fork）时强制 useResume，从 sessionId 派生新会话
    const { fork, useResume, allowSessionFallback } = this.resolveForkAndResume(effectiveOptions, taskIndex, taskType, sessionId);

    // 并行 worktree 场景：跨目录 session 处理（fork 软链 / 纯 sessionId 报错）
    this.handleParallelCrossCwdSession(fork, effectiveCwd, sessionId);

    // 构建完整提示词
    const extraPrompt = this.applyDebugModeHint(
      buildReportPrompt(outputFormat, outputPath, effectiveCwd),
      debugMode
    );

    const fullPrompt = buildFullPrompt(promptWithAccess, extraPrompt);

    this.logger?.logTaskStart(taskIndex, taskType, sessionId);

    if (taskLogDir) {
      this.logger?.writeTaskLog(taskLogDir, PROMPT_FILE, fullPrompt);
    }

    this.recordTaskStart(taskIndex, `${taskIndex}_report`, sessionId, taskType, outputFileName);

    const result = await this.executor.execute(fullPrompt, {
      cwd: effectiveCwd,
      env: effectiveEnv,
      sessionId: sessionId,
      useResume,
      fork,
      allowSessionFallback,
      taskLogDir,
      promptLogFile: PROMPT_FILE,
      logger: this.logger!,
      taskIndex,
      taskType,
      // fork 派生 ID 实时回写：解析到 init session_id 时立即更新 progress，中断后可按派生 ID 恢复
      onDerivedSessionId: (derivedId) => this.updateInProgressSessionId(taskIndex, taskType, derivedId)
    });

    this.writeTaskLogs(taskLogDir, result, taskIndex);

    // 重要：更新 currentSessionId 为实际使用的 sessionId
    if (result.success && result.sessionId !== sessionId) {
      this.currentSessionId = result.sessionId;
    }

    // 在读取 JSON 之前执行 postCheckPrompt
    let postCheckFiles: { promptFilePath: string; outputFilePath: string } | undefined;
    if (result.success && options?.postCheckPrompt) {
      postCheckFiles = await this.triggerPostCheck(options.postCheckPrompt, effectiveCwd, effectiveEnv, result.sessionId, taskLogDir, taskIndex);
    }

    // debug 模式：主步骤成功后追加一次自检复盘
    if (result.success) {
      await this.runSelfCheck({
        taskIndex, taskType, taskLogDir,
        cwd: effectiveCwd, env: effectiveEnv,
        allowRead: options?.allowRead, allowWrite: options?.allowWrite,
        // 这一步真正交付的数据（collect/report 的 JSON），审查者要能看到
        resultFilePath: outputPath,
        postCheckFiles
      });
    }

    let data: Record<string, any>[] = [];
    if (result.success) {
      data = await this.readJsonWithValidation<Record<string, any>[]>(
        outputPath,
        options,
        { cwd: effectiveCwd, env: effectiveEnv, taskLogDir, taskIndex, taskType },
        {
          validate: (content) => validateJsonArray(content, { format: outputFormat, validateFields: true }),
          expectedFormat: 'array'
        }
      ) || [];
    }

    this.logger?.logTaskComplete(taskIndex, taskType, result.success, result.duration, result.error);

    if (result.success) {
      this.recordTaskComplete(taskIndex, `${taskIndex}_report`, result.sessionId, taskType, outputFileName);
    }

    return {
      ...result,
      data: this.filterDebugData(data, debugMode)
    };
  }

  /**
   * 执行 Schema 任务
   * 按 JsonSchemaDef 定义输出结构化数据
   *
   * 与 execReport 不同：
   * - 顶层结构灵活：可以是 object（单对象）或 array（数组），由 schema.type 决定
   * - 支持任意嵌套：内部可嵌套 object 和 array
   * - 不提供去重功能
   * - 输出到 report/ 目录
   */
  @trackPerformance('prompt')
  async execPromptSchema(
    prompt: string,
    schema: JsonSchemaDef,
    outputFile: string,
    options?: ExecOptions
  ): Promise<SchemaResult> {
    this.validatePrompt(prompt);
    validateRecursiveSchema(schema);
    validateRefsAndDefs(schema);
    this.validateSchema(schema);
    this.validateOutputFileName(outputFile, 'execPromptSchema');
    this.validateSessionIdOption(options);

    const effectiveCwd = this.getEffectiveCwd(options?.cwd);
    const effectiveEnv = this.getEffectiveEnv(options?.env);
    const resumePath = _getResumePath();
    const taskType: TaskType = 'schema';
    const taskIndex = this.getNextTaskIndex(taskType);
    // 本步产物：report/<文件名>（forEachParallel worker 内为 <agentDir>/report/<文件名>，由 AI 写入）
    this._currentOutputJsonPath = this.buildOutputJsonPath(taskIndex, taskType, outputFile);

    // 处理变量替换
    const processedPrompt = this.processPrompt(prompt, options);

    // 注入文件访问限制提示词
    const promptWithAccess = this.injectFileAccessPrompt(processedPrompt, options);

    // 检查是否需要恢复（断点续传）
    // 即使调用者显式指定了 sessionId，也按历史进度走断点恢复：历史 sessionId 优先，
    // options.sessionId 仅在新任务（无历史记录）时用于创建会话
    if (resumePath && this.isTaskCompleted(taskIndex, taskType)) {
      const sessionId = this.getCompletedSessionId(taskIndex, taskType);
      if (sessionId) {
        this.currentSessionId = sessionId;
      }
      this.logger?.logTaskSkipped(taskIndex, taskType);
      const outputPath = this.getReportOutputPath(outputFile);
      const data = loadJsonFile<unknown>(outputPath);
      return {
        sessionId: sessionId || '',
        output: '',
        success: true,
        timestamp: Date.now(),
        duration: 0,
        data: data ?? null
      };
    }

    // 检查是否有 in_progress 的任务需要重新执行
    // 历史 sessionId 优先：若 in_progress 记录已有派生 ID（fork 中断），用派生 ID 续传而非重新派生
    let effectiveOptions = options;
    if (resumePath && this.isTaskInProgress(taskIndex, taskType)) {
      const resumedSessionId = this.getTaskSessionId(taskIndex, taskType);
      if (resumedSessionId) {
        this.currentSessionId = resumedSessionId;
      }
      this.cleanupInProgressTask(taskIndex, taskType);
      // 命中历史：用历史 sessionId 覆盖，并按「是否用户主动 fork」决定续传还是重新 fork
      effectiveOptions = this.buildResumedExecOptions(options, resumedSessionId, effectiveCwd);
    }

    const sessionId = await this.getOrCreateSessionIdWithSummarize(effectiveOptions?.newSession, effectiveCwd, effectiveEnv, effectiveOptions?.sessionId);
    const taskLogDir = this.createTaskLogDir(taskIndex, taskType);
    this._currentTaskLogDir = taskLogDir;
    const outputPath = this.getReportOutputPath(outputFile);
    // 解析 fork / useResume：指定 sessionId（含 fork）时强制 useResume，从 sessionId 派生新会话
    const { fork, useResume, allowSessionFallback } = this.resolveForkAndResume(effectiveOptions, taskIndex, taskType, sessionId);

    // 并行 worktree 场景：跨目录 session 处理（fork 软链 / 纯 sessionId 报错）
    this.handleParallelCrossCwdSession(fork, effectiveCwd, sessionId);

    // 构建完整提示词
    const extraPrompt = buildSchemaPrompt(schema, outputPath, effectiveCwd);
    const fullPrompt = buildFullPrompt(promptWithAccess, extraPrompt);

    this.logger?.logTaskStart(taskIndex, taskType, sessionId);

    if (taskLogDir) {
      this.logger?.writeTaskLog(taskLogDir, PROMPT_FILE, fullPrompt);
      this.logger?.writeTaskLog(taskLogDir, 'schema.json', JSON.stringify(schema, null, 2));
    }

    this.recordTaskStart(taskIndex, `${taskIndex}_schema`, sessionId, taskType, outputFile);

    const result = await this.executor.execute(fullPrompt, {
      cwd: effectiveCwd,
      env: effectiveEnv,
      sessionId: sessionId,
      useResume,
      fork,
      allowSessionFallback,
      taskLogDir,
      promptLogFile: PROMPT_FILE,
      logger: this.logger!,
      taskIndex,
      taskType,
      // fork 派生 ID 实时回写：解析到 init session_id 时立即更新 progress，中断后可按派生 ID 恢复
      onDerivedSessionId: (derivedId) => this.updateInProgressSessionId(taskIndex, taskType, derivedId)
    });

    this.writeTaskLogs(taskLogDir, result, taskIndex);

    // 重要：更新 currentSessionId 为实际使用的 sessionId
    if (result.success && result.sessionId !== sessionId) {
      this.currentSessionId = result.sessionId;
    }

    // 执行 postCheckPrompt（如果指定）
    let postCheckFiles: { promptFilePath: string; outputFilePath: string } | undefined;
    if (result.success && options?.postCheckPrompt) {
      postCheckFiles = await this.triggerPostCheck(options.postCheckPrompt, effectiveCwd, effectiveEnv, result.sessionId, taskLogDir, taskIndex);
    }

    // debug 模式：主步骤成功后追加一次自检复盘
    if (result.success) {
      await this.runSelfCheck({
        taskIndex, taskType, taskLogDir,
        cwd: effectiveCwd, env: effectiveEnv,
        allowRead: options?.allowRead, allowWrite: options?.allowWrite,
        // 这一步真正交付的数据（schema 输出 JSON），审查者要能看到
        resultFilePath: outputPath,
        postCheckFiles
      });
    }

    // 校验输出数据
    const data = await this.validateSchemaOutput(
      outputPath,
      schema,
      { cwd: effectiveCwd, env: effectiveEnv, taskLogDir, taskIndex, taskType },
      options?.validateOptions
    );

    if (data !== null) {
      this.recordTaskComplete(taskIndex, `${taskIndex}_schema`, result.sessionId, taskType, outputFile);
      this.logger?.logTaskComplete(taskIndex, taskType, true, result.duration);
      return {
        ...result,
        data
      };
    }

    // 校验失败
    this.logger?.logTaskComplete(taskIndex, taskType, false, result.duration, 'Schema validation failed');
    return {
      ...result,
      success: false,
      data: null,
      error: 'Schema validation failed'
    };
  }

  /**
   * 校验 Schema 输出数据
   * 使用 readJsonWithValidation 的通用校验循环，
   * 适配 validateJsonBySchema 和 buildSchemaFixPrompt
   */
  private async validateSchemaOutput(
    outputPath: string,
    schema: JsonSchemaDef,
    context: {
      cwd: string | undefined;
      env: string[] | undefined;
      taskLogDir: string;
      taskIndex: number;
      taskType: TaskType;
    },
    validateOptions?: ValidateOptions
  ): Promise<unknown | null> {
    return this.readJsonWithValidation<unknown>(
      outputPath,
      { validateOptions },
      context,
      {
        validate: (content) => validateJsonBySchema(content, schema),
        expectedFormat: schema.type === 'array' ? 'array' : 'object',
        buildFixPromptFn: (errors, filePath) => buildSchemaFixPrompt(errors, filePath, schema)
      }
    );
  }

  /**
   * 校验 Schema 参数
   * 递归校验 JsonSchemaDef 的合法性（含 prefixItems 元组与 const 固定值）
   * @param schema 待校验 schema
   */
  private validateSchema(schema: JsonSchemaDef): void {
    const PREFIX = '[StepWise.execPromptSchema]';
    if (!schema || !schema.type) {
      throw new Error(`${PREFIX} schema 必须包含 type 属性`);
    }

    const validTypes = ['string', 'number', 'boolean', 'object', 'array'];
    if (!validTypes.includes(schema.type)) {
      throw new Error(`${PREFIX} schema.type 必须是 ${validTypes.join(' | ')}`);
    }

    // prefixItems 仅在 array 上有效
    if (schema.prefixItems !== undefined && schema.type !== 'array') {
      throw new Error(`${PREFIX} prefixItems 仅在 type="array" 时有效，当前 type="${schema.type}"`);
    }

    // const 仅在基础类型上有效，且值类型必须匹配
    if (schema.const !== undefined) {
      if (schema.type === 'object' || schema.type === 'array') {
        throw new Error(`${PREFIX} const 仅在 type="string"|"number"|"boolean" 时有效，当前 type="${schema.type}"`);
      }
      const constType = typeof schema.const;
      if (constType !== schema.type) {
        throw new Error(`${PREFIX} const 值类型必须与 type 一致，type="${schema.type}" 但 const 为 ${constType}`);
      }
    }

    if (schema.type === 'object') {
      if (!schema.properties || Object.keys(schema.properties).length === 0) {
        throw new Error(`${PREFIX} type="object" 时必须定义 properties`);
      }
      // 嵌套递归节点：同步校验其递归定义合法性（R3 场景，validateRecursiveSchema 原本只校验顶层）
      if (schema.recursive) {
        try {
          validateRecursiveSchema(schema);
        } catch (error) {
          if (error instanceof Error) {
            throw new Error(`${PREFIX} ${error.message.replace(/^\[StepWise\.execPromptSchema\] /, '')}`);
          }
          throw error;
        }
      }
      // 递归校验 properties（排除递归字段，因为递归字段的 items 由框架自动填充）
      const recursiveFields = schema.recursive ? (schema.recursiveFields || []) : [];
      for (const [name, propDef] of Object.entries(schema.properties)) {
        // 递归字段跳过递归校验（validateRecursiveSchema 已单独校验其类型为 array 且无 items/prefixItems）
        if (recursiveFields.includes(name)) {
          continue;
        }
        // ref 字段仅允许 ref + description（validateRefsAndDefs 已校验），跳过常规结构校验
        if (propDef.ref !== undefined) {
          continue;
        }
        try {
          this.validateSchema(propDef);
        } catch (error) {
          if (error instanceof Error) {
            throw new Error(`${PREFIX} schema.properties.${name}: ${error.message.replace(/^\[StepWise\.execPromptSchema\] /, '')}`);
          }
          throw error;
        }
      }
    }

    if (schema.type === 'array') {
      // items 与 prefixItems 互斥，二选一
      if (schema.items && schema.prefixItems) {
        throw new Error(`${PREFIX} items 与 prefixItems 互斥，只能定义其一`);
      }
      if (!schema.items && !schema.prefixItems) {
        throw new Error(`${PREFIX} type="array" 时必须定义 items 或 prefixItems`);
      }
      if (schema.items) {
        // ref 字段跳过常规校验（validateRefsAndDefs 已覆盖存在性与白名单）
        if (schema.items.ref === undefined) {
          try {
            this.validateSchema(schema.items);
          } catch (error) {
            if (error instanceof Error) {
              throw new Error(`${PREFIX} schema.items: ${error.message.replace(/^\[StepWise\.execPromptSchema\] /, '')}`);
            }
            throw error;
          }
        }
      }
      if (schema.prefixItems) {
        if (schema.prefixItems.length === 0) {
          throw new Error(`${PREFIX} prefixItems 不能为空数组`);
        }
        for (let i = 0; i < schema.prefixItems.length; i++) {
          const component = schema.prefixItems[i];
          // R2：分量不可成为树节点（分量内的嵌套节点可以声明独立递归树，走 R3）
          if (component.recursive || (component.recursiveFields && component.recursiveFields.length > 0) || component.maxDepth !== undefined) {
            throw new Error(`${PREFIX} schema.prefixItems[${i}]: prefixItems 分量不能定义 recursive/recursiveFields/maxDepth（分量不可成为树节点，请在分量内用独立递归树代替）`);
          }
          try {
            this.validateSchema(component);
          } catch (error) {
            if (error instanceof Error) {
              throw new Error(`${PREFIX} schema.prefixItems[${i}]: ${error.message.replace(/^\[StepWise\.execPromptSchema\] /, '')}`);
            }
            throw error;
          }
        }
      }
    }
  }

  /**
   * 获取 Agent 目录
   */
  getAgentDir(): string {
    return this.agentDir;
  }

  /**
   * 获取任务目录
   */
  getTaskDir(): string {
    return this.taskDir;
  }

  /**
   * 获取报告文件的绝对路径
   * 
   * @param fileName 报告文件名（如 "api_report.json"）
   * @returns 报告文件的绝对路径（文件可能不存在）
   * 
   * @example
   * const reportPath = agent.getReportPath('api_report.json');
   * // 返回: /path/to/stepwise_exec_infos/TaskName_xxx/report/api_report.json
   */
  getReportPath(fileName: string): string {
    return path.join(this.taskDir, REPORT_DIR, fileName);
  }

  /**
   * 获取当前任务计数
   */
  getTaskCounter(): number {
    return this.taskCounter;
  }

  /**
   * 获取当前任务日志目录
   */
  getCurrentTaskLogDir(): string {
    return this._currentTaskLogDir;
  }

  /**
   * 获取当前步骤的 JSON 产物文件绝对路径
   *
   * 只支持产物为 JSON 文件的步骤：
   * - execCollectPrompt → <agentDir>/collect/<序号>_collect/collect_<序号>.json
   * - execCheckPrompt   → <agentDir>/collect/<序号>_check/check_result.json
   * - execReport        → <reportDir>/<文件名>（forEachParallel worker 内为 <agentDir>/report/<文件名>）
   * - execPromptSchema  → <reportDir>/<文件名>（同上）
   *
   * 产物不是 JSON 文件的步骤（execPrompt 的 output.txt、execShell 的 output.txt、
   * summarize 的 skill 文件）一律返回空字符串。
   *
   * 「当前步骤」= 最近一次发起的可执行步骤接口（含恢复模式下被跳过、未实际执行的步骤）。
   * 尚未执行过任何步骤时返回空字符串。
   *
   * 注意：返回的是路径推导值，文件不一定已存在（步骤失败时可能没有文件）。
   */
  getCurrentOutputJsonPath(): string {
    return this._currentOutputJsonPath;
  }

  /**
   * 用户主动调用的总结方法
   * 用于在最后一个任务完成后，总结当前 session
   */
  @trackPerformance('summarize')
  async summarize(options?: SummarizeOptions): Promise<SummarizeResult> {
    if (!this.currentSessionId) {
      throw new Error('错误: 没有活动的 session，无法总结');
    }

    const effectiveCwd = this.getEffectiveCwd(options?.cwd);
    const effectiveEnv = this.getEffectiveEnv(options?.env);
    const startTime = Date.now();
    const sessionId = this.currentSessionId;

    // 获取任务序号（总结不增加 taskIndex）
    const taskIndex = this.taskCounter + 1;
    // 总结的产物是一组 skill 文件（通过 result.skillFiles 获取），不是 JSON 文件 → 无 JSON 产物路径
    this._currentOutputJsonPath = '';
    const timestamp = this.formatTimestamp(new Date());
    const logDirName = `summarize_${timestamp}`;

    // 创建日志目录
    const logDir = this.logger?.createTaskLogDirByName(logDirName) || '';
    this._currentTaskLogDir = logDir;

    // 获取技能文件目录
    const skillsDir = this.getSkillsDir(effectiveCwd);

    // 构建总结提示词（支持自定义）
    const summarizePrompt = options?.customPrompt
      ? options.customPrompt
      : buildSummarizePrompt(skillsDir);

    this.logger?.logTaskStart(taskIndex, 'summarize', sessionId);

    if (logDir) {
      this.logger?.writeTaskLog(logDir, PROMPT_FILE, summarizePrompt);
    }

    let result: ExecutionResult;
    try {
      // 捕获执行结果以透传重试等待耗时（供性能统计分离实际执行时间）
      const execResult = await this.executor.execute(summarizePrompt, {
        cwd: effectiveCwd,
        env: effectiveEnv,
        sessionId: sessionId,
        useResume: true,
        // 在旧会话上继续：不用「会话缺失→新建」回退（会话丢失意味着真实上下文丢失）
        allowSessionFallback: false,
        taskLogDir: logDir,
        // 总结独占一个目录，目录里只有它一次执行 → 它就是该目录的「步骤本体」，
        // 沿用无前缀的命名（只有落在步骤目录内的总结才加 summarize_ 前缀）
        promptLogFile: PROMPT_FILE,
        logger: this.logger!,
        taskIndex,
        taskType: 'summarize'
      });

      result = {
        sessionId,
        output: '',
        success: true,
        timestamp: Date.now(),
        duration: Date.now() - startTime,
        retryWaitMs: execResult.retryWaitMs ?? 0
      };

      this.logger?.logTaskComplete(taskIndex, 'summarize', true, result.duration);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      result = {
        sessionId,
        output: '',
        success: false,
        error: errorMsg,
        timestamp: Date.now(),
        duration: Date.now() - startTime,
        // 所有重试失败抛出的 ExecutorError 携带累计重试等待耗时
        retryWaitMs: error instanceof ExecutorError ? error.retryWaitMs : 0
      };

      if (logDir) {
        this.logger?.writeTaskLog(logDir, 'error.txt', errorMsg);
      }

      this.logger?.logTaskComplete(taskIndex, 'summarize', false, result.duration, errorMsg);
    }

    // 查找生成的 Skill 文件
    const skillFiles = this.findGeneratedSkillFiles(effectiveCwd);

    return {
      ...result,
      skillFiles
    };
  }

  // ============ Shell 命令执行方法 ============

  /**
   * 执行 Shell 命令
   *
   * 功能说明：
   * - 执行 shell 命令并捕获输出
   * - 支持超时控制和重试机制
   * - 支持断点恢复（已执行的命令会跳过）
   * - 与 AI 任务统一管理进度（progress.json）
   *
   * @param command - 要执行的 shell 命令
   * @param options - 执行选项
   * @returns 执行结果
   *
   * @example
   * // 基本使用
   * const result = await agent.execShell('npm run build');
   * console.log('成功:', result.success);
   *
   * @example
   * // 带选项
   * const result = await agent.execShell('npm test', {
   *   timeout: 60000,  // 超时 60 秒
   *   cwd: './project',  // 指定工作目录
   *   retry: true        // 失败时重试
   * });
   */
  @trackPerformance('shell')
  async execShell(command: string, options?: ShellOptions): Promise<ShellResult> {
    // 验证命令不能为空
    if (!command || command.trim() === '') {
      throw new Error('[StepWise.execShell] Shell 命令不能为空');
    }

    const resumePath = _getResumePath();
    const taskType: TaskType = 'shell';
    const taskIndex = this.getNextTaskIndex(taskType);
    // 本步产物是 output.txt，不是 JSON 文件 → 无 JSON 产物路径
    this._currentOutputJsonPath = '';

    // 检查是否需要恢复（断点恢复）
    if (resumePath && this.isTaskCompleted(taskIndex, taskType)) {
      // 检查命令是否一致
      const savedCommand = this.getTaskStatus(taskIndex, taskType)?.command;
      if (savedCommand && savedCommand !== command) {
        // 命令不一致，打印警告但仍跳过执行（便于优化 shell 命令时不断点恢复）
        console.warn(`[StepWise] 警告: 任务 ${taskIndex}_shell 命令已修改`);
        console.warn(`  原命令: ${savedCommand}`);
        console.warn(`  新命令: ${command}`);
      }

      // 无论命令是否一致，都跳过执行
      this.logger?.logTaskSkipped(taskIndex, taskType);

      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
        success: true,
        duration: 0,
        taskIndex
      };
    }

    // 获取工作目录和环境变量
    const effectiveCwd = this.getEffectiveCwd(options?.cwd);
    const effectiveEnv = this.getEffectiveEnv(options?.env);

    // 创建任务日志目录
    const taskLogDir = this.createTaskLogDir(taskIndex, taskType);
    this._currentTaskLogDir = taskLogDir;

    // 设置 ShellExecutor 的日志目录
    if (taskLogDir) {
      this.shellExecutor.setLogDir(taskLogDir);
    }

    // 记录任务开始
    this.logger?.logTaskStart(taskIndex, taskType, '');
    this.recordTaskStart(taskIndex, `${taskIndex}_shell`, '', taskType);

    // 执行 Shell 命令
    const result = await this.shellExecutor.execute(command, {
      cwd: effectiveCwd,
      timeout: options?.timeout,
      env: effectiveEnv
    });

    // 更新结果中的 taskIndex
    result.taskIndex = taskIndex;

    // 保存输出到日志目录
    if (taskLogDir) {
      // 保存标准输出
      if (result.stdout) {
        this.logger?.writeTaskLog(taskLogDir, OUTPUT_FILE, result.stdout);
      }
      // 保存标准错误
      if (result.stderr) {
        this.logger?.writeTaskLog(taskLogDir, 'error.txt', result.stderr);
      }
    }

    // 记录任务完成
    this.logger?.logTaskComplete(taskIndex, taskType, result.success, result.duration);

    if (result.success) {
      // 成功时记录完成状态
      this.recordShellTaskComplete(taskIndex, `${taskIndex}_shell`, taskType, command);
      return result;
    }

    // 失败时抛出异常，与其他 exec 方法保持一致
    // error.txt 已记录 stderr，output.txt 已记录 stdout，不再生成冗余的 error_report.txt
    throw new Error(
      `Shell 命令执行失败: ${command}\n` +
      `退出码: ${result.exitCode}\n` +
      `stderr: ${result.stderr || '(空)'}\n` +
      `stdout: ${result.stdout || '(空)'}\n` +
      `工作目录: ${effectiveCwd || process.cwd()}`
    );
  }

  /**
   * 记录 Shell 任务完成状态
   *
   * @param taskIndex - 任务序号
   * @param taskName - 任务名称
   * @param taskType - 任务类型
   * @param command - 执行的 shell 命令
   */
  private recordShellTaskComplete(
    taskIndex: number,
    taskName: string,
    taskType: TaskType,
    command: string
  ): void {
    if (!this.progress) return;

    const existingIndex = this.progress.tasks.findIndex(
      (t) => t.taskIndex === taskIndex && t.taskType === taskType
    );

    const taskStatus: TaskStatus = {
      taskIndex,
      taskName,
      sessionId: '',  // Shell 任务没有 sessionId
      status: 'completed',
      timestamp: Date.now(),
      taskType,
      command  // 记录执行的命令
    };

    if (existingIndex >= 0) {
      this.progress.tasks[existingIndex] = taskStatus;
    } else {
      this.progress.tasks.push(taskStatus);
    }

    this.saveProgress();
  }
}
