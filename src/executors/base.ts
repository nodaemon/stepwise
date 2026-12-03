/**
 * 执行器抽象基类
 * 包含所有执行器共用的逻辑：重试机制、错误处理、速率限制检测
 */

import * as childProcess from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { ExecutionResult } from '../types';
import { MAX_RETRIES, DEFAULT_TIMEOUT_MS, DEFAULT_RETRY_WAIT_MS, PROBE_TIMEOUT_MS, MAX_PROBE_ATTEMPTS, PROCESS_TERMINATE_GRACE_MS, TRACE_FILE, PROMPT_FILE, STDIN_PROMPT_FILE, PROMPT_DELIVERY, PROBE_PROMPT } from '../constants';
import { Logger } from '../utils/logger';
import { parseEnvEntries } from '../utils/envHelper';
import { buildReproScript, writeReproScript, shellQuote, quoteIfNeeded } from '../utils/reproScript';
import { isPromptLogDisabled } from '../utils/logPolicy';
import { AgentExecutorOptions, AgentExecutor, ExecutorRawResult } from './types';
import { parseAndFormatNDJson, formatNDJsonLine } from './ndjsonFormatter';

/**
 * 生成当前时刻的时间戳前缀，形如 [2026-08-12 14:30:25.123]
 * 用于在 verbose_output.txt 中标记每个块（子进程实时输出该行的时刻）
 */
function nowTimestamp(): string {
  const d = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const ms = pad(d.getMilliseconds(), 3);
  return `[${date} ${time}.${ms}]`;
}

/**
 * SIGKILL 兜底闸门窗口（毫秒）
 *
 * 超时路径上，SIGKILL 发出后直接子进程必然被内核终止，
 * 但 close 事件还要求「stdio 管道已关闭」——孙进程持有管道写端时，
 * close 可能一直不触发，Promise 会永远挂住。
 * 闸门给 close 一个上限：到期仍未 close 就强制结算，
 * 此时 SIGKILL 早已生效，直接子进程确定已死。
 */
const SIGKILL_SETTLE_GATE_MS = 1000;

/**
 * 速率限制信息
 * 当检测到 API 限额达到上限时返回
 */
export interface RateLimitInfo {
  /** 重置时间 */
  resetTime: Date;
  /** 提示消息 */
  message: string;
}

/**
 * 执行器错误
 * 所有重试均失败时由 execute() 抛出，携带累计重试等待时间，
 * 供调用方（如 summarize 的 catch 块）在性能统计中分离等待耗时
 */
export class ExecutorError extends Error {
  /** 累计重试等待耗时（毫秒） */
  readonly retryWaitMs: number;

  constructor(message: string, retryWaitMs: number) {
    super(message);
    this.name = 'ExecutorError';
    this.retryWaitMs = retryWaitMs;
  }
}

/**
 * 执行器抽象基类
 * 提供 Claude、OpenCode、CodeAgent 执行器的公共功能
 */
export abstract class BaseExecutor implements AgentExecutor {
  /** 子类必须实现：返回执行器类型 */
  abstract readonly agentType: 'claude' | 'opencode' | 'codeagent' | 'pi' | 'mcode';

  /**
   * 子类必须实现：构建命令行参数（**不含提示词**）
   *
   * 提示词由基类统一经 stdin 管道下发给 CLI，基类负责写入子进程 stdin，
   * 并落盘到 <taskLogDir>/<promptLogFile> 供复现脚本引用。
   * 本方法只负责其余参数；CLI 读 stdin 所需的开关也写在这里
   * （如 mcode 需要 --input -，claude/pi 需要 -p 进入打印模式）。
   *
   * 严禁把提示词放进返回值：Linux 单个 argv 字符串上限 128 KiB，
   * 超长提示词会让 spawn 直接报 E2BIG。基类在 runCommand() 里有断言拦截。
   */
  protected abstract buildArgs(
    sessionId: string,
    isResume: boolean,
    debugFile?: string,
    fork?: boolean
  ): string[];

  /** 子类必须实现：返回 CLI 命令名称 */
  protected abstract getCommand(): string;

  /**
   * 构建探测命令参数
   * 429 探测恢复时使用：用无持久化 session 发送简单请求，
   * 确认 API 限额是否恢复，探测 session 不落盘，无需清理。
   *
   * 子类必须实现，返回对应执行器的无持久化参数。
   * 不适用探测的执行器（如 OpenCode）应抛错。
   */
  protected abstract buildProbeArgs(): string[];

  /**
   * 是否输出 NDJSON（stream-json）格式
   * - true（Claude、CodeAgent）：stdout 为逐行 JSON，空行无意义需跳过，
   *   每行按 type 格式化后写入 verbose_output.txt
   * - false（OpenCode 等纯文本执行器）：stdout 为纯文本，空行保留以维持可读性，
   *   非 JSON 行原样写入
   *
   * 子类可重写以声明输出格式。基类默认 false（纯文本）。
   */
  protected usesNDJsonOutput(): boolean {
    return false;
  }

  /**
   * fork 能力前置校验
   *
   * fork（从已有会话派生新会话）并非所有后端都支持：mcode 的会话 ID 由
   * mcode 自行分配（调用方无法指定），没有派生新会话的能力。
   *
   * StepWise 在写入 progress（标记任务 in_progress）之前调用本方法，
   * 使不支持 fork 的后端在污染进度状态之前就失败——否则任务会永久停留在
   * in_progress，且续跑时必然再次失败、无法自愈。
   *
   * 基类默认支持 fork（不做任何校验）。
   */
  assertForkSupported(): void {
    // 默认支持 fork，无需校验
  }

  /**
   * 判断执行结果是否真的成功
   *
   * 默认仅检查 exit code：exit code === 0 视为成功。
   *
   * 对于 NDJSON 输出且进程退出码不能准确反映运行结果的执行器（如 pi --mode json，
   * 该模式下 exit code 始终是 0，即使 assistant 报 error/aborted），
   * 可重写此方法检查 stdout 流中的错误事件（如最后一条 message_end 的 stopReason），
   * 将错误执行结果视为失败，从而触发基类的非零退出码路径（包括 rate limit 重试）。
   *
   * @param result 子进程原始执行结果（stdout / stderr / exitCode）
   * @returns true 视为成功，false 视为失败（会走错误路径）
   */
  protected isExecutionSuccessful(result: ExecutorRawResult): boolean {
    return result.exitCode === 0;
  }

  /**
   * 构建执行环境变量
   * 子类可以重写以添加额外的环境变量
   *
   * 解析规则统一走 parseEnvEntries()，与 ShellExecutor 和 command.sh 生成保持一致
   * @param extraEnv 额外的环境变量数组，格式为 "KEY=VALUE"
   */
  protected buildEnv(extraEnv?: string[]): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PAGER: 'cat'
    };

    // 解析并添加额外的环境变量（非法条目在此被静默丢弃）
    for (const { key, value } of parseEnvEntries(extraEnv).entries) {
      env[key] = value;
    }

    return env;
  }

/**
 * 执行完成后获取 sessionId（子类可重写）
 * OpenCode 等执行器可以重写此方法，通过 session list 获取 sessionId
 * 
 * @returns Promise<string | null> 解析出的 sessionId
 */
  protected async getSessionIdAfterExecution(): Promise<string | null> {
    return null;
  }

  /**
   * 执行提示词任务
   * 包含重试机制和错误处理
   */
  async execute(prompt: string, options: AgentExecutorOptions): Promise<ExecutionResult> {
    let sessionId = options.sessionId || this.generateUUID();
    const startTime = Date.now();

    // 累计重试等待耗时（429/503 限额等待 + 探测循环等待），
    // 用于从总耗时 duration 中分离出实际执行时间
    let totalWaitMs = 0;

    let lastError: string | undefined;
    let lastStdout: string = '';
    let lastStderr: string = '';
    let lastExitCode: number | null = null;
    let attempts = 0;

    /**
     * 是否允许「会话缺失 → 放弃 resume，改为指定 session id 新建」回退
     *
     * 调用方（StepWise）显式指定时以其为准；否则按默认规则判断：
     * - useResume !== true：本步骤新建会话。继续旧会话的步骤一律显式传 true
     *   （postCheck / summarize / 输出缺失重试 / 校验失败修复 / 跨进程续跑 /
     *    调用方显式指定 sessionId），这些场景下「会话不存在」意味着真实上下文
     *    丢失，静默新建会话会掩盖问题，故保持「缺会话即失败」的既有语义。
     * - fork !== true：fork 语义（sessionId + newSession）默认不使用回退。
     *   注意：续跑时框架会把 in_progress 任务的 sessionId 写回并合成一次 fork
     *   （StepWise 的 effectiveOptions），那种 fork 属于「本步骤自己的会话」，
     *   由调用方显式置 true 放行——这正是「首次执行没建成会话、续跑时
     *   resume 一直报 session id 不存在」这一故障的修复点。
     *
     * 在 execute() 入口一次性算出：此处 options 尚未被重试逻辑改写，
     * 拿到的是调用方对「本步骤是否新建会话」的原始意图。
     */
    const allowSessionFallback = options.allowSessionFallback !== undefined
      ? options.allowSessionFallback === true
      : (options.useResume !== true && options.fork !== true);

    /**
     * CLI 是否已明确报告「本次 sessionId 对应的会话不存在」
     *
     * 为 true 时，下一轮重试放弃 resume，改为指定同一个 session id 新建会话。
     * 一次性消费（用掉即清零）：新建那一轮若失败，会话是否已建出来并不确定；
     * 继续「新建」可能撞上 CLI 的 "Session ID ... is already in use."，
     * 回到 resume 则由 CLI 重新判定——会话在则续接，不在则再次触发回退（自愈）。
     */
    let sessionMissing = false;

    /** 会话缺失回退发生次数（写入错误报告，便于事后判断是否发生过回退） */
    let sessionFallbackCount = 0;

    /**
     * 本次 execute() 是否已经用同一个 sessionId 启动过子进程
     *
     * 与「重试预算计数」attempts 严格区分：
     * - attempts 是预算（普通错误消耗，429/503 不消耗），决定还能重试几次；
     * - sessionStarted 表达「这个会话已经存在了」，决定重试时该怎么调用 CLI。
     *
     * 判据不能用 attempts > 1：429/503 分支会执行 attempts-- 把计数退回去，
     * 用 attempts 判定会让 429 之后的第一次重试退回「新建会话」模式。
     * 对 Claude 而言，这等于用 --session-id 复用同一个 uuid，而该 uuid 的
     * 会话文件在首次执行时已落盘 → CLI 报 `Session ID ... is already in use.`，
     * 整轮重试机制随之失效。
     *
     * 语义：只要本会话已启动过一次，后续任何重试（含 429/503 分支）都必须
     * 续用同一会话，而不是新建。
     */
    let sessionStarted = false;

    // 重试循环逻辑：
    // 1. 普通错误：attempts++，最多重试 MAX_RETRIES 次
    // 2. 速率限制(429)：等待重置时间后继续，不计入重试次数
    while (attempts < MAX_RETRIES) {
      attempts++;

      try {
        // 本轮的调用方式：
        // - 首次执行：原样透传调用方意图（是否 resume 由调用方决定）
        // - 重试：默认续接同一会话，在之前失败的基础上继续
        // - 例外：CLI 已明确报告「本次 sessionId 对应的会话不存在」且允许回退
        //   → 放弃 resume，改为指定同一个 session id 新建会话
        //   （该报错说明失败时会话从未创建成功，续接必然再次失败）
        let attemptOptions: AgentExecutorOptions;
        if (!sessionStarted) {
          attemptOptions = options;
        } else if (sessionMissing && allowSessionFallback) {
          attemptOptions = { ...options, useResume: false, fork: false };
          // 一次性消费：用掉即清零。新建那一轮若失败，会话是否已建出来并不确定；
          // 连续多轮都走「新建」可能撞上 CLI 的 "Session ID ... is already in use."，
          // 回到 resume 则由 CLI 重新判定（会话在则续接，不在则再次触发回退）。
          sessionMissing = false;
          sessionFallbackCount++;
          console.warn(
            `[${this.agentType}] 会话 ${sessionId} 不存在（CLI 报告找不到该会话），` +
            `放弃 resume，改为指定该 session id 新建会话重试`
          );
        } else {
          attemptOptions = { ...options, useResume: true };
        }
        sessionStarted = true;

        const result = await this.runCommand(prompt, sessionId, attemptOptions);

        lastStdout = result.stdout;
        lastStderr = result.stderr;
        lastExitCode = result.exitCode;

        // 退出码为 0 表示成功，但子类（NDJSON 执行器）可重写 isExecutionSuccessful()
        // 基于 stdout 内容进一步判断（如检查 message_end 的 stopReason）
        if (this.isExecutionSuccessful(result)) {
          // 检查 stdout 是否为空
          if (!result.stdout || result.stdout.trim() === '') {
            console.log(`[${this.agentType}] 警告: 任务执行完成但没有任何输出，将触发重试`);

            // 记录重试日志
            if (attempts > 1) {
              options.logger?.logTaskRetry(
                options.taskIndex || 0,
                options.taskType || 'task',
                attempts,
                '任务执行完成但没有任何输出'
              );
            }

            // 空输出视为失败，继续重试循环
            lastError = `${this.getCommand()} exited with code 0 but produced no output`;
            lastStdout = result.stdout;
            lastStderr = result.stderr;
            lastExitCode = result.exitCode;
            continue;
          }

          const duration = Date.now() - startTime;

          // 解析 NDJSON 提取最终结果文本（用于 output.txt）
          // verbose_output.txt 已由 runCommand() 实时写入
          // 同时从 system/init 块提取 session_id：fork 模式下为派生的新 ID
          const parsed = parseAndFormatNDJson(result.stdout);
          const isNDJson = parsed.parsedSuccessfully && parsed.finalResultText;
          const outputText = isNDJson
            ? parsed.finalResultText
            : result.stdout;

          // 尝试获取 sessionId（OpenCode 通过 session list 获取）
          const parsedSessionId = await this.getSessionIdAfterExecution();
          if (parsedSessionId) {
            sessionId = parsedSessionId;
          } else if (parsed.sessionId) {
            // Claude/CodeAgent：从 NDJSON init 块提取（fork 后为新派生的 ID）
            sessionId = parsed.sessionId;
          }

          return {
            sessionId,
            output: outputText,
            success: true,
            timestamp: startTime,
            duration,
            retryWaitMs: totalWaitMs,
            // token 用量透传：NDJSON result 块提取（Claude/CodeAgent）；
            // 纯文本执行器（Pi/OpenCode）parsed.usage 为 null → 不设该字段
            ...(parsed.usage ? { tokenUsage: parsed.usage } : {})
          };
        }

        // 检查是否是速率限制错误（需要等待后重试）
        const rateLimitInfo = this.checkRateLimitError(result.stdout, result.stderr);
        if (rateLimitInfo) {
          console.log(`\n${rateLimitInfo.message}`);
          // 重要：不增加 attempts，等待后继续循环重试
          totalWaitMs += (await this.waitUntilReset(rateLimitInfo.resetTime)) || 0;

          // 429 探测恢复：等待重置时间后，先用无持久化 session 探测限额是否恢复
          // 探测成功才 resume 正式 session，避免 429 错误响应累积在上下文中
          const probeResult = await this.runProbeLoop(options);
          totalWaitMs += probeResult.waitMs || 0;

          attempts--; // 速率限制/503 不计入重试次数
          continue;
        }

        // 非零退出码，记录错误信息
        lastError = this.buildErrorMessage(result);

        // 会话缺失检测：CLI 明确报告找不到本次 sessionId 对应的会话时，
        // 下一轮重试放弃 resume，改为指定同一个 session id 新建会话
        // （说明失败时会话从未创建成功，继续 resume 必然再次失败）
        if (allowSessionFallback && this.isSessionMissing(result.stdout + result.stderr, sessionId)) {
          sessionMissing = true;
        }

        // 记录重试日志（排除第一次尝试，只记录重试）
        if (attempts > 1) {
          options.logger?.logTaskRetry(
            options.taskIndex || 0,
            options.taskType || 'task',
            attempts,
            sessionMissing
              ? `${lastError}\n[会话缺失] 下一轮重试将放弃 resume，改为指定 session id ${sessionId} 新建会话`
              : lastError
          );
        }
      } catch (error) {
        // 捕获异常，记录错误信息
        lastError = this.buildCatchErrorMessage(error);

        // 检查异常中是否包含速率限制错误
        const errorStr = String(error);

        // 会话缺失检测（兜底：CLI 的会话缺失报错通常走非零退出码路径，
        // 这里覆盖以异常形式出现的同名文案）
        if (allowSessionFallback && this.isSessionMissing(errorStr, sessionId)) {
          sessionMissing = true;
        }

        const rateLimitInfo = this.checkRateLimitError(errorStr, '');
        if (rateLimitInfo) {
          console.log(`\n${rateLimitInfo.message}`);
          totalWaitMs += (await this.waitUntilReset(rateLimitInfo.resetTime)) || 0;

          // 429 探测恢复（同 try 块逻辑）
          const probeResult = await this.runProbeLoop(options);
          totalWaitMs += probeResult.waitMs || 0;

          attempts--; // 速率限制/503 不计入重试次数
          continue;
        }

        // 记录重试日志（排除第一次尝试，只记录重试）
        if (attempts > 1) {
          options.logger?.logTaskRetry(
            options.taskIndex || 0,
            options.taskType || 'task',
            attempts,
            sessionMissing
              ? `${lastError}\n[会话缺失] 下一轮重试将放弃 resume，改为指定 session id ${sessionId} 新建会话`
              : lastError
          );
        }
      }
    }

    // 所有重试都失败，生成完整错误报告
    const duration = Date.now() - startTime;
    const fullErrorReport = this.buildFullErrorReport(
      lastError,
      lastStdout,
      lastStderr,
      lastExitCode,
      attempts,
      sessionFallbackCount,
      duration,
      totalWaitMs,
      sessionId,
      options
    );

    // 保存错误报告到日志文件
    if (options.taskLogDir) {
      const errorReportFile = path.join(
        options.taskLogDir,
        this.artifactName('error_report.txt', options.artifactPrefix)
      );
      fs.writeFileSync(errorReportFile, fullErrorReport, 'utf-8');
    }

    // 使用 throw new Error() 代替 process.exit(1)
    // 抛出 ExecutorError 携带累计重试等待时间，供调用方分离等待耗时
    throw new ExecutorError(fullErrorReport, totalWaitMs);
  }

  /**
   * 运行 CLI 命令
   * 执行实际的 spawn 调用
   */
  private async runCommand(
    prompt: string,
    sessionId: string,
    options: AgentExecutorOptions
  ): Promise<ExecutorRawResult> {
    const taskLogDir = options.taskLogDir;
    const cwd = options.cwd || process.cwd();
    const timeout = options.timeout || DEFAULT_TIMEOUT_MS;

    // 校验 timeout 必须为正数
    if (options.timeout !== undefined && options.timeout <= 0) {
      throw new Error(`[executor] timeout 必须为正数，当前值: ${options.timeout}`);
    }

    // 校验 cwd 是否存在
    if (!fs.existsSync(cwd)) {
      throw new Error(`[executor] 工作目录不存在: ${cwd}，请检查传入的 cwd 参数是否正确`);
    }

    // 提示词日志开关：影响提示词记录文件、命令行、执行信息三类产物，
    // 外加 CLI 的 debug 日志（见下方 debugFile）
    const promptLogDisabled = isPromptLogDisabled();

    // 构建 debug 日志文件路径
    //
    // debug.log 由 Claude CLI 自己写（框架只负责传 --debug-file 路径），
    // 内容含完整请求体——也就是提示词原文，故属抑制范围。
    //
    // 关闭提示词日志时**不传这个参数**：CLI 不启用 debug 模式，
    // 既不写步骤目录下的 debug.log（含各前缀变体），
    // 也不写它自己的 ~/.claude/debug/ 目录。
    // 框架内没有任何地方读这个文件，关掉不影响任何功能。
    const debugFile = (taskLogDir && !promptLogDisabled)
      ? path.join(taskLogDir, this.artifactName('debug.log', options.artifactPrefix))
      : undefined;

    // 构建命令参数（由子类实现，参数中不含提示词——见 buildArgs 的契约）
    const args = this.buildArgs(sessionId, options.useResume === true, debugFile, options.fork === true);

    // 守卫：提示词必须经 stdin 管道下发，不得进入命令行参数。
    // 一旦有人把提示词重新 push 进 args，这里立刻失败并给出明确指引，
    // 而不是等到超长提示词触发 spawn E2BIG 才暴露。
    if (prompt && args.includes(prompt)) {
      throw new Error(
        `[${this.agentType}] 提示词出现在命令行参数中。提示词必须经 stdin 管道下发` +
        `（Linux 单个 argv 上限 128 KiB，超长提示词会直接报 E2BIG），请检查 buildArgs() 是否误将 prompt 放入参数。`
      );
    }

    const command = this.getCommand();
    const fullCommand = this.buildCommandString(command, args);

    // 提示词落盘，两份文件各司其职：
    //
    // 1) 记录文件（长期留存）：本次实际下发的提示词。复现脚本 command.sh 引用它
    //    ——提示词不在命令行参数里，复现靠的就是这个文件。文件名由调用方按提示词
    //    类型指定（options.promptLogFile），同一任务目录内的不同提示词各记各的。
    //
    // 2) stdin 临时文件（固定名，进程退出即删）：运行时从它读出提示词喂给子进程。
    //    所有执行在底层走同一条通路：写固定名文件 → 从它读 → 喂 stdin → 退出即删。
    //
    // 提示词日志关闭时两份文件都不写：
    // - 记录文件置 null → 不产生 prompt*.txt，且复现命令自动退化为纯命令行
    //   （`cat <记录文件> | <cli>` → `<cli>`），不会引用一个不存在的文件；
    // - stdin 临时文件置 null → 提示词直接从内存进 stdin（下方 stdinContent 已支持）。
    const promptLogFile = (taskLogDir && !promptLogDisabled)
      ? path.join(taskLogDir, options.promptLogFile ?? PROMPT_FILE)
      : null;
    if (promptLogFile) {
      this.writePromptFile(promptLogFile, prompt);
    }

    const stdinFile = (taskLogDir && !promptLogDisabled)
      ? path.join(taskLogDir, this.artifactName(STDIN_PROMPT_FILE, options.artifactPrefix))
      : null;
    if (stdinFile) {
      this.writeStdinFile(stdinFile, prompt);
    }

    // 复现命令：提示词不在 argv 中，改用管道把记录文件喂给 CLI
    // （无任务日志目录时没有文件可引用，只能记录 CLI 调用本身）
    const reproCommand = promptLogFile
      ? `cat ${shellQuote(promptLogFile)} | ${fullCommand}`
      : fullCommand;

    return new Promise((resolve, reject) => {
      // 记录命令到汇总日志
      options.logger?.writeSummaryLog(`执行命令: ${reproCommand}`);

      // 保存执行信息到日志目录
      // 提示词日志关闭时跳过：这里写的是 command.sh（命令行）与
      // execution_info.json（argv / cwd / env），两者都在抑制范围内
      if (taskLogDir && !promptLogDisabled) {
        this.saveExecutionInfo(
          taskLogDir, reproCommand, sessionId, args, cwd, timeout,
          options.useResume, debugFile, options.env, promptLogFile,
          options.artifactPrefix
        );
      }

      // 执行命令
      // Windows 下需要 shell: true 来正确执行 .cmd 文件并捕获 stdout
      const child = childProcess.spawn(command, args, {
        cwd,
        env: this.buildEnv(options.env),
        shell: process.platform === 'win32'
      });

      // ── 结算状态 ──────────────────────────────────────────────
      // Promise 只结算一次：error 与 close 事件可能都到达
      // （spawn 失败时先 error 后 close），settled 闸门保证只结算一次。
      let settled = false;
      // 超时错误：超时后统一以它拒绝，不再走正常 resolve
      let timeoutError: Error | null = null;
      // 运行期错误（spawn 失败等）：close 之前先记下来
      let pendingError: Error | null = null;
      // 退出码：由 close 事件带回
      let exitCode: number | null = null;

      // SIGKILL 定时器引用，用于在 close/error 事件中清除
      let sigkillTimerId: NodeJS.Timeout | null = null;
      // SIGKILL 兜底闸门引用：孙进程持有管道时 close 不触发，
      // 闸门到期强制结算，避免 Promise 永远挂住
      let sigkillGateTimerId: NodeJS.Timeout | null = null;

      // 提取定时器清理逻辑，避免重复代码
      const clearAllTimers = () => {
        clearTimeout(timeoutId);
        if (sigkillTimerId) {
          clearTimeout(sigkillTimerId);
          sigkillTimerId = null;
        }
        if (sigkillGateTimerId) {
          clearTimeout(sigkillGateTimerId);
          sigkillGateTimerId = null;
        }
      };

      /**
       * 统一结算出口
       *
       * 结算时机：只在子进程真正退出之后发生——
       * - 正常退出：close 事件（进程已退出且 stdio 管道已关闭）
       * - 超时：SIGTERM → SIGKILL 之后，close 到达（或兜底闸门到期）
       *
       * 这样上层拿到结果时直接子进程一定已经退出，
       * 紧接着发起的重试不会和上一个还活着的进程抢同一个会话。
       */
      const settle = () => {
        if (settled) return;
        settled = true;
        clearAllTimers();
        finalizeStreams();
        if (timeoutError) {
          reject(timeoutError);
        } else if (pendingError) {
          reject(pendingError);
        } else {
          resolve({
            stdout,
            stderr,
            exitCode
          });
        }
      };

      // 设置超时
      const timeoutId = setTimeout(() => {
        timeoutError = new Error(
          `${command} process timed out after ${timeout}ms (${timeout / 1000}s)`
        );
        // 先尝试优雅终止
        child.kill('SIGTERM');
        // 宽限期后强制终止。
        // 关键：这里不能写成 if (!child.killed) —— child.killed 只表示
        // 「信号已发出」，SIGTERM 发出后它就是 true，那个分支永远不执行，
        // 忽略 SIGTERM 的子进程会一直残留。SIGKILL 不可捕获，
        // 是「超时后子进程一定退出」的最终保障。
        sigkillTimerId = setTimeout(() => {
          child.kill('SIGKILL');
          // 子进程派生的孙进程可能仍持有 stdout 管道：销毁它，
          // 否则框架自身的事件循环被挂住，框架反而退不出去
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
          // 兜底闸门：孙进程持有管道时 close 事件不会触发，
          // 给 close 一个上限，到期强制结算，避免 Promise 永远挂住。
          // 此时 SIGKILL 早已生效，直接子进程确定已退出。
          sigkillGateTimerId = setTimeout(() => {
            settle();
          }, SIGKILL_SETTLE_GATE_MS);
        }, PROCESS_TERMINATE_GRACE_MS);
        // 这里不立即 reject —— 结算推迟到子进程真正退出（close）之后，
        // 保证「步骤结束时子进程一定同步退出」。
      }, timeout);

      // 提示词经 stdin 管道下发
      // 管道传输不受命令行长度限制（Linux 单个 argv 上限为 128 KiB，提示词可能远超）
      // 内容取自 stdin 临时文件（所有执行统一的通路）；读失败则回退到内存中的提示词，
      // 保证临时文件写失败也不影响执行
      const stdinContent = stdinFile ? this.readStdinFile(stdinFile) ?? prompt : prompt;

      // 必须挂 error 监听：子进程提前退出（参数错误、鉴权失败）会让管道写入触发 EPIPE，
      // 未处理的 stream error 会变成未捕获异常掀翻整个进程
      child.stdin?.on('error', () => {
        // 子进程提前退出导致的 EPIPE，忽略（执行结果由 stdout/stderr 与退出码判定）
      });
      child.stdin?.end(stdinContent, 'utf-8');

      let stdout = '';
      let stderr = '';

      // 实时写入 verbose_output.txt
      let verboseStream: fs.WriteStream | null = null;
      let lineBuffer = '';
      // fork 派生 ID 回调去重：每个子进程只回调首次解析到的 init session_id
      let derivedSessionIdNotified = false;

      if (taskLogDir) {
        const verboseFile = path.join(
          taskLogDir,
          this.artifactName(TRACE_FILE, options.artifactPrefix)
        );
        verboseStream = fs.createWriteStream(verboseFile, { encoding: 'utf-8', flags: 'a' });
        // 如果文件已存在且有内容，添加分隔标记
        // 标记要如实反映本轮是「续接」还是「新建」：
        // 「会话缺失 → 改为指定 session id 新建」的回退轮走的是新建，标成 Resumed 会误导复盘
        if (fs.existsSync(verboseFile) && fs.statSync(verboseFile).size > 0) {
          verboseStream.write(
            options.useResume === true
              ? '\n\n========== Resumed Execution ==========\n'
              : '\n\n========== New Session Execution ==========\n'
          );
        }
      }

      // 将一块内容写入 verbose_output.txt，在块首行行首附加时间戳
      // 时间戳反映子进程实时输出该行的时刻；块内其余行保持原样
      const writeBlockWithTimestamp = (block: string) => {
        if (!verboseStream) return;
        const blockLines = block.split('\n');
        if (blockLines.length === 0) return;
        // 仅给首行加时间戳前缀，块内其余行不变
        blockLines[0] = `${nowTimestamp()} ${blockLines[0]}`;
        verboseStream.write(blockLines.join('\n') + '\n');
      };

      // 将一行内容写入 verbose_output.txt
      // - NDJSON 执行器（Claude、CodeAgent）：空行跳过，JSON 按 type 格式化
      // - 纯文本执行器（OpenCode）：空行保留以维持可读性，非 JSON 行原样写入
      const writeLineToVerbose = (line: string) => {
        if (line.trim() === '') {
          // 纯文本执行器保留空行；NDJSON 空行无意义，跳过
          if (verboseStream && !this.usesNDJsonOutput()) {
            verboseStream.write('\n');
          }
          return;
        }

        const result = formatNDJsonLine(line);

        // 派生 sessionId 通知与写盘解耦：
        // 提示词日志关闭时不建 verbose 流，但 NDJSON 解析必须照常进行——
        // 派生 ID 只存在于 init 块里，它决定 fork 中断后能否按派生 ID 恢复、
        // 以及 mcode 重试时能否续接同一会话。跳过解析 = 丢掉这两项能力。
        notifyDerivedSessionId(result);

        if (!verboseStream) return;

        if (result.formatted) {
          writeBlockWithTimestamp(result.formatted);
        } else if (!result.isJsonParsed) {
          // 非 JSON 行（OpenCode 等纯文本输出）：原样写入
          writeBlockWithTimestamp(line);
        }
        // else: JSON 解析成功但类型被显式忽略（keep_alive 等），跳过
      };

      /**
       * 通知派生 sessionId（fork 模式 / mcode 自行分配 ID）
       *
       * 解析到 system/init 块（Claude/CodeAgent）或 exec.started 事件（mcode）时，
       * 若其中的 session_id 不同于传入的 sessionId（即已派生出新 ID），立即回调通知
       * StepWise 把派生 ID 写入 progress —— 使 fork 执行中断后能按派生 ID 恢复，
       * 也使 mcode 重试时续接同一个会话而不是每次新建。
       *
       * 与 verbose_output.txt 的写盘彻底解耦：关闭提示词日志时同样生效。
       */
      const notifyDerivedSessionId = (result: { sessionId: string | null }): void => {
        if (!derivedSessionIdNotified && result.sessionId && result.sessionId !== sessionId && options.onDerivedSessionId) {
          derivedSessionIdNotified = true;
          options.onDerivedSessionId(result.sessionId);
        }
      };

      child.stdout?.on('data', (data) => {
        const chunk = data.toString();
        stdout += chunk;

        // 逐行处理：即使不写 verbose_output.txt 也必须做 NDJSON 解析
        // （派生 sessionId 的提取依赖它），只是不落盘
        lineBuffer += chunk;
        const lines = lineBuffer.split('\n');
        // 最后一行可能不完整，保留在 buffer
        lineBuffer = lines.pop() || '';
        for (const line of lines) {
          writeLineToVerbose(line);
        }
      });

      // stderr 也写入 verbose_output.txt（带前缀标记来源）
      let stderrLineBuffer = '';
      child.stderr?.on('data', (data) => {
        const chunk = data.toString();
        stderr += chunk;

        if (verboseStream) {
          stderrLineBuffer += chunk;
          const lines = stderrLineBuffer.split('\n');
          stderrLineBuffer = lines.pop() || '';
          for (const line of lines) {
            if (line.trim() === '') {
              // 保留 stderr 中的空行结构（仅纯文本执行器）
              if (!this.usesNDJsonOutput()) {
                verboseStream.write('\n');
              }
              continue;
            }
            // stderr 行标记为 [stderr]，便于区分来源（同样附加时间戳）
            writeBlockWithTimestamp(`[stderr] ${line}`);
          }
        }
      });

      // 刷新 stdout 和 stderr 的剩余 buffer
      const flushLineBuffers = () => {
        // stdout 残留行：即使不写 verbose_output.txt 也要解析——
        // 派生 sessionId 可能就在最后一行里
        if (lineBuffer.trim()) {
          const result = formatNDJsonLine(lineBuffer);
          notifyDerivedSessionId(result);
          if (verboseStream) {
            if (result.formatted) {
              writeBlockWithTimestamp(result.formatted);
            } else if (!result.isJsonParsed) {
              writeBlockWithTimestamp(lineBuffer);
            }
          }
        }
        // 刷新 stderr lineBuffer
        if (verboseStream && stderrLineBuffer.trim()) {
          writeBlockWithTimestamp(`[stderr] ${stderrLineBuffer}`);
        }
      };

      /**
       * 收尾：刷新残留行、关闭 verbose 流、删除 stdin 临时文件
       *
       * 只执行一次：verboseStream 置 null 作为防重入闸门
       * （close 与 error 两个事件可能都到达）
       */
      const finalizeStreams = () => {
        if (verboseStream) {
          flushLineBuffers();
          verboseStream.end();
          verboseStream = null; // 防止重复关闭
        }
        // stdin 临时文件用完即删，目录里不留残留
        // （长期留存的是提示词记录文件，command.sh 引用的是它）
        if (stdinFile) {
          this.removeStdinFile(stdinFile);
        }
      };

      child.on('error', (error) => {
        // 记录运行期错误。多数情况是 spawn 失败（命令不存在 / 无权限），
        // 此时 child.pid 为 undefined —— 根本没有子进程在跑，
        // 可以直接结算，不必等 close。
        // 若子进程确实已经启动，'error' 可能是 kill 失败这类运行期错误，
        // 进程可能还活着：此时不结算，等它真正退出（close）再说，
        // 保证「框架返回时子进程一定已退出」。
        pendingError = error;
        if (child.pid === undefined) {
          settle();
        }
      });

      child.on('close', (code) => {
        // close = 进程已退出 且 stdio 管道已关闭 —— 这是唯一可以安全结算的时刻
        exitCode = code;
        settle();
      });
    });
  }

  /**
   * 写入提示词记录文件
   *
   * 写的是「本次实际下发的提示词」，文件名由调用方按提示词类型指定
   * （options.promptLogFile）：同一任务目录内的任务本体、postCheck、
   * 输出校验重试、会话末尾 summarize 各记各的，互不覆盖。
   *
   * 该文件长期留存，是复现脚本（command.sh）引用的目标——
   * 提示词不在命令行参数里，复现靠 `cat <记录文件> | <cli>`。
   *
   * 落盘失败只告警不抛错：管道传输不依赖该文件。
   */
  private writePromptFile(promptFile: string, prompt: string): void {
    try {
      // 目录兜底：任务日志目录由 StepWise 创建，此处再确认一次，
      // 避免目录缺失时整个执行因写文件失败而中断
      fs.mkdirSync(path.dirname(promptFile), { recursive: true });
      fs.writeFileSync(promptFile, prompt, 'utf-8');
    } catch (error) {
      console.warn(
        `[${this.agentType}] 提示词记录文件写入失败（不影响执行，提示词经管道下发）: ${error}`
      );
    }
  }

  /**
   * 写入 stdin 临时文件
   *
   * 固定名（STDIN_PROMPT_FILE），所有执行统一使用；
   * 子进程退出后由 removeStdinFile() 删除，目录里不留残留。
   */
  private writeStdinFile(stdinFile: string, prompt: string): void {
    try {
      fs.mkdirSync(path.dirname(stdinFile), { recursive: true });
      fs.writeFileSync(stdinFile, prompt, 'utf-8');
    } catch (error) {
      console.warn(
        `[${this.agentType}] stdin 临时文件写入失败（回退到内存直传，不影响执行）: ${error}`
      );
    }
  }

  /**
   * 读取 stdin 临时文件内容
   * @returns 文件内容；读取失败返回 null（调用方回退到内存中的提示词）
   */
  private readStdinFile(stdinFile: string): string | null {
    try {
      return fs.readFileSync(stdinFile, 'utf-8');
    } catch {
      return null;
    }
  }

  /**
   * 删除 stdin 临时文件
   * 删除失败不影响执行结果，静默忽略。
   */
  private removeStdinFile(stdinFile: string): void {
    try {
      fs.rmSync(stdinFile, { force: true });
    } catch {
      // 临时文件删不掉不影响执行（最多在目录里留一个残留文件）
    }
  }

  /**
   * 保存执行信息到日志文件
   */
  private saveExecutionInfo(
    taskLogDir: string,
    fullCommand: string,
    sessionId: string,
    args: string[],
    cwd: string,
    timeout: number,
    useResume?: boolean,
    debugFile?: string,
    env?: string[],
    promptLogFile?: string | null,
    artifactPrefix?: string
  ): void {
    // 保存执行信息 JSON
    const execInfoFile = path.join(
      taskLogDir,
      this.artifactName('execution_info.json', artifactPrefix)
    );
    const execInfo = {
      command: fullCommand,
      sessionId,
      args,
      cwd,
      timeout,
      timestamp: new Date().toLocaleString('zh-CN', { hour12: false }),
      useResume: useResume === true,
      debugFile,
      // 使用 null 区分"未设置"和"显式设置为空数组"
      env: env ?? null,
      // 提示词投递通道：提示词不在 args 中，经 stdin 管道下发
      promptDelivery: PROMPT_DELIVERY,
      // 提示词记录文件（长期留存，复现脚本通过它把提示词喂给 CLI）
      promptLogFile: promptLogFile ?? null
    };
    fs.writeFileSync(execInfoFile, JSON.stringify(execInfo, null, 2), 'utf-8');

    // 单独保存可直接执行的复现脚本，包含 cwd 和 env 信息
    const commandFile = path.join(taskLogDir, this.artifactName('command.sh', artifactPrefix));
    const commandContent = this.buildCommandFileContent(fullCommand, cwd, env, timeout);
    writeReproScript(commandFile, commandContent);
  }

  /**
   * 生成带前缀的产物文件名
   *
   * 前缀用于区分同一步骤目录内的多次执行（步骤本体 / postCheck / 自检复盘），
   * 避免后一次执行覆盖前一次的产物。
   *
   * 隐藏文件（以 `.` 开头）保持隐藏语义：前缀插到点号之后，
   * `.stdin_prompt` + 前缀 `self_check_` → `.self_check.stdin_prompt`。
   *
   * @param name 原始文件名
   * @param prefix 前缀（可选）
   * @returns 实际落盘的文件名
   */
  protected artifactName(name: string, prefix?: string): string {
    if (!prefix) return name;
    if (name.startsWith('.')) {
      return `.${prefix}${name.slice(1)}`;
    }
    return `${prefix}${name}`;
  }

  /**
   * 构建 command.sh 内容（cwd + env + 命令），既是可直接执行的脚本，
   * 也是可直接逐行复制执行的命令，每项信息只出现一次
   *
   * presetEnv 传入 { PAGER: 'cat' }，与 buildEnv() 保持一致：
   * 框架固定注入的变量先输出，用户传入的 env 后输出并覆盖它
   *
   * 本方法是子类的扩展点（可覆写以定制脚本内容），勿在调用处内联为
   * buildReproScript()，否则会丢失 PAGER 预设并破坏覆写能力
   *
   * timeout 为可选参数，仅写入头部注释；新增可选参数对既有子类覆写向后兼容
   */
  protected buildCommandFileContent(fullCommand: string, cwd: string, env?: string[], timeout?: number): string {
    return buildReproScript({
      command: fullCommand,
      cwd,
      env,
      presetEnv: { PAGER: 'cat' },
      timeout
    });
  }

  // ============ 工具方法 ============

  /**
   * 生成 UUID
   * 用于生成唯一的 session ID
   */
  protected generateUUID(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      const v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  /**
   * 探测 API 限额是否已恢复
   *
   * 使用无持久化 session 发送简单请求（如 "reply ok"），
   * 如果请求成功（非 429），说明限额已恢复。
   * 探测 session 不落盘，无需清理。
   *
   * @param options 执行选项（需要 cwd 和 env）
   * @returns true 表示限额已恢复，false 表示仍未恢复
   */
  protected async probeRateLimit(options: AgentExecutorOptions): Promise<boolean> {
    const cwd = options.cwd || process.cwd();
    const command = this.getCommand();
    const env = this.buildEnv(options.env);

    try {
      // buildProbeArgs() 可能抛错（如 OpenCode 不支持探测），
      // 放在 try 内捕获，避免异常传播到 execute() 的 catch 块
      // 导致 checkRateLimitError 匹配异常消息中的 "429" 而形成循环
      // 不支持探测的执行器：直接抛出 PROBE_NOT_SUPPORTED 标记，
      // 由 runProbeLoop 捕获后立即退出，避免 10 次 × 5 分钟的无用等待
      const probeArgs = this.buildProbeArgs();

      const result = childProcess.spawnSync(command, probeArgs, {
        cwd,
        env,
        timeout: PROBE_TIMEOUT_MS,
        shell: process.platform === 'win32',
        encoding: 'utf-8',
        // 探测提示词同样经 stdin 下发，不进入命令行参数
        input: PROBE_PROMPT
      });

      // 超时（signal 非空）
      if (result.signal) {
        console.log(`[${this.agentType}] 探测命令超时（${PROBE_TIMEOUT_MS / 1000}s），限额可能未恢复`);
        return false;
      }

      // 非零退出码：可能是 429 或其他错误
      if (result.status !== 0) {
        console.log(`[${this.agentType}] 探测命令退出码 ${result.status}，限额可能未恢复`);
        return false;
      }

      // 退出码 0 但输出可能包含 429（Pi 的 --mode json 退出码始终为 0）
      const stdout = result.stdout || '';
      const stderr = result.stderr || '';
      if (this.checkRateLimitError(stdout, stderr)) {
        console.log(`[${this.agentType}] 探测命令输出包含 429，限额未恢复`);
        return false;
      }

      console.log(`[${this.agentType}] 探测成功，API 限额已恢复`);
      return true;
    } catch (error) {
      // buildProbeArgs() 抛出的"不支持探测"错误，向上传播让 runProbeLoop 立即退出
      if (error instanceof Error && error.message.includes('探测不适用')) {
        throw error;
      }
      console.log(`[${this.agentType}] 探测命令执行异常: ${error}，视为限额未恢复`);
      return false;
    }
  }

  /**
   * 执行探测循环
   *
   * 429 检测到后，在 waitUntilReset 之后调用。
   * 最多探测 MAX_PROBE_ATTEMPTS 次，每次超时 PROBE_TIMEOUT_MS。
   *
   * @param options 执行选项
   * @returns recovered: true 表示限额已恢复，false 表示探测耗尽仍未恢复；
   *          waitMs: 探测循环内累计的等待耗时（毫秒），用于性能统计分离重试等待
   */
  private async runProbeLoop(options: AgentExecutorOptions): Promise<{ recovered: boolean; waitMs: number }> {
    let probeCount = 0;
    let rateLimitRecovered = false;
    let probeWaitMs = 0;
    while (probeCount < MAX_PROBE_ATTEMPTS) {
      probeCount++;
      console.log(`[${this.agentType}] 429 探测 ${probeCount}/${MAX_PROBE_ATTEMPTS}...`);
      try {
        rateLimitRecovered = await this.probeRateLimit(options);
      } catch (error) {
        // probeRateLimit 抛出"探测不适用"错误：立即退出，不浪费等待时间
        if (error instanceof Error && error.message.includes('探测不适用')) {
          console.log(`[${this.agentType}] 探测不适用于当前执行器，跳过探测循环`);
          return { recovered: false, waitMs: probeWaitMs };
        }
        // 其他意外异常：记录后退出探测循环
        console.log(`[${this.agentType}] 探测循环异常退出: ${error}`);
        return { recovered: false, waitMs: probeWaitMs };
      }
      if (rateLimitRecovered) {
        break;
      }
      // 仅在还有下一次探测时等待，最后一次失败后无需等待
      if (probeCount < MAX_PROBE_ATTEMPTS) {
        console.log(`[${this.agentType}] 探测失败，限额未恢复，等待 ${DEFAULT_RETRY_WAIT_MS / 1000}s 后重试...`);
        probeWaitMs += (await this.waitUntilReset(new Date(Date.now() + DEFAULT_RETRY_WAIT_MS))) || 0;
      }
    }

    if (!rateLimitRecovered) {
      console.log(`[${this.agentType}] 探测 ${MAX_PROBE_ATTEMPTS} 次均失败，回到主重试循环`);
    }

    return { recovered: rateLimitRecovered, waitMs: probeWaitMs };
  }

  /**
   * 检查是否是速率限制错误
   * 子类可以重写以适配不同智能体的错误格式
   * @returns 如果检测到限额错误，返回重置时间和消息；否则返回 null
   */
  protected checkRateLimitError(stdout: string, stderr: string): RateLimitInfo | null {
    const combinedOutput = stdout + stderr;

    // 检查是否包含 429 错误或 rate_limit_error
    if (/429|rate_limit_error|usage limit exceeded/i.test(combinedOutput)) {
      // 尝试匹配具体的重置时间
      for (const pattern of this.getRateLimitPatterns()) {
        const match = combinedOutput.match(pattern);
        if (match && match[1]) {
          const hours = !match[1].includes('-') ? match[1] : '5';
          const resetTimeStr = match[2] || match[1];
          return this.buildRateLimitInfo(hours, resetTimeStr.trim());
        }
      }

      // 没有匹配到具体时间，使用默认等待时间（10分钟）
      return this.buildDefaultRateLimitInfo();
    }

    // 检查是否是 503 错误 "No available providers"
    if (/503|no available providers/i.test(combinedOutput)) {
      return this.build503ErrorRateLimitInfo();
    }

    return null;
  }

  /**
   * 获取「会话不存在」报错的正则表达式列表
   *
   * 用于识别 CLI 明确报告「找不到该 session id 对应的会话」的文案。
   * 捕获组 1 为报错中出现的 session id，用于与本次 sessionId 比对（防误判）。
   *
   * 覆盖的后端（文案取自各 CLI 实测产物）：
   * - Claude / CodeAgent：`No conversation found with session ID: <id>`
   *   （claude-code 2.1.232，Qzt() 写 stderr，退出码 1）
   * - OpenCode：`Session not found: <id>`（Session.NotFoundError）
   * - mcode：`Session not found: <id>`（@minimax-ai/code 0.7.6）
   *
   * Pi 不在此列：pi 只有 `--session-id`（不存在即自动创建），没有独立的 resume
   * 参数，也不存在"会话不存在"的失败路径。
   *
   * 子类可以重写以适配自身 CLI 的文案。
   */
  protected getSessionMissingPatterns(): RegExp[] {
    return [
      // Claude / CodeAgent
      /No conversation found with session ID:\s*(\S+)/i,
      // OpenCode / mcode
      /Session not found:\s*(\S+)/i,
    ];
  }

  /**
   * 「会话不存在」报错中可能出现的 session id 候选
   *
   * 默认只有框架侧的 sessionId。某些后端实际传给 CLI 的会话 id 与框架侧不同：
   * mcode 恢复时传的是事件流里捕获到的真实 `mvs_*` ID，与框架侧的 uuid 不是
   * 同一个——若只比对框架侧 id，mcode 的「会话不存在」永远匹配不上，回退形同虚设。
   * 子类可覆写以补充自身实际使用的 id。
   */
  protected getSessionMissingIdCandidates(sessionId: string): string[] {
    return [sessionId];
  }

  /**
   * 判断一次失败是否为「本次 sessionId 对应的会话不存在」
   *
   * 这是「放弃 resume、改为指定 session id 新建会话」回退的唯一触发依据。
   * 必须严格：Claude 对称地还有 `Error: Session ID <id> is already in use.`
   * ——用 `--session-id` 去打开已存在的会话会被 CLI 拒绝，误判会把重试机制打死。
   *
   * 双重把关：
   * 1. 必须命中明确的「会话不存在」文案（不靠退出码、错误关键词等模糊信号）
   * 2. 报错里带出的 session id 必须与本次实际使用的 id 一致
   *    （报错指向别的会话时不回退）
   *
   * @param output 子进程的 stdout + stderr 拼接
   * @param sessionId 本次执行使用的 session id
   */
  protected isSessionMissing(output: string, sessionId: string): boolean {
    if (!output) return false;

    const candidates = this.getSessionMissingIdCandidates(sessionId)
      .filter(id => !!id)
      .map(id => id.toLowerCase());

    for (const pattern of this.getSessionMissingPatterns()) {
      const match = output.match(pattern);
      if (!match) continue;

      // 捕获组为空：文案不带 id，无从比对，采信
      const reported = (match[1] ?? '').replace(/[.,;:'")\]}]+$/, '').trim();
      if (!reported) return true;

      // id 不在候选集内：报错说的是别的会话，不回退
      if (candidates.includes(reported.toLowerCase())) return true;
    }

    return false;
  }

  /**
   * 获取速率限制正则表达式列表
   * 子类可以重写以适配不同智能体的错误格式
   */
  protected getRateLimitPatterns(): RegExp[] {
    return [
      // 中文格式：已达到5小时的使用上限。您的限额将在 2026-03-07 04:09:41 重置
      /已达到\s*(\d+)\s*小时\s*的?使用上限[。\.]?\s*您的?限额将在\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s*重置/i,
      // 英文格式1：You have reached your 5 hour usage limit
      /(?:you\s+)?have\s+reached\s+(?:your\s+)?(\d+)\s*hours?\s*(?:usage|rate)?\s*limit.*?(?:will\s+)?reset\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/is,
      // 英文格式2：usage limit exceeded, resets at 2026-03-07 04:09:41
      /(?:usage|rate)\s*limit\s*(?:exceeded|reached).*?resets?\s*(?:at\s+)?(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/is,
      // 429 错误格式（无重置时间）
      /429.*?(?:rate_limit_error|usage\s*limit\s*exceeded)/is,
    ];
  }

  /**
   * 构建速率限制信息（有具体时间）
   */
  private buildRateLimitInfo(hours: string, resetTimeStr: string): RateLimitInfo {
    const resetTime = new Date(resetTimeStr);
    const message = `已达到 ${hours} 小时的使用上限。您的限额将在 ${resetTimeStr} 重置。`;
    return { resetTime, message };
  }

  /**
   * 构建默认的速率限制信息（无具体时间，等待 5 分钟）
   */
  private buildDefaultRateLimitInfo(): RateLimitInfo {
    const resetTime = new Date(Date.now() + DEFAULT_RETRY_WAIT_MS);
    const message = `已达到 API 使用限额（429 错误）。未获取到具体重置时间，将等待 5 分钟后重试。`;
    return { resetTime, message };
  }

  /**
   * 构建 503 错误的速率限制信息（等待 5 分钟）
   * 503 错误表示 API 服务暂时不可用（No available providers）
   */
  private build503ErrorRateLimitInfo(): RateLimitInfo {
    const resetTime = new Date(Date.now() + DEFAULT_RETRY_WAIT_MS);
    const message = `API 服务暂时不可用（503/No available providers）。将等待 5 分钟后重试。`;
    return { resetTime, message };
  }

  /**
   * 等待直到指定时间
   * @returns 实际等待的毫秒数（已达到重置时间时为 0），用于性能统计分离重试等待
   */
  private async waitUntilReset(resetTime: Date): Promise<number> {
    const now = new Date();
    const waitMs = resetTime.getTime() - now.getTime();

    if (waitMs <= 0) {
      console.log('已达到重置时间，正在继续...');
      return 0;
    }

    const waitSeconds = Math.ceil(waitMs / 1000);
    const waitMinutes = Math.floor(waitSeconds / 60);
    const remainingSeconds = waitSeconds % 60;

    console.log(`需要等待 ${waitMinutes} 分 ${remainingSeconds} 秒...`);
    console.log(`预计在 ${resetTime.toLocaleString()} 继续执行`);

    // 每分钟打印一次等待进度
    let waitedMs = 0;
    const intervalId = setInterval(() => {
      waitedMs += 60000;
      const remaining = waitMs - waitedMs;
      if (remaining > 0) {
        const remainingMinutes = Math.floor(remaining / 60000);
        console.log(`仍在等待... 剩余约 ${remainingMinutes} 分钟`);
      }
    }, 60000);

    // 等待
    await new Promise(resolve => setTimeout(resolve, waitMs));

    clearInterval(intervalId);
    console.log('已达到重置时间，正在继续...');
    return waitMs;
  }

  /**
   * 构建错误消息（非零退出码情况）
   */
  private buildErrorMessage(result: ExecutorRawResult): string {
    const parts: string[] = [];
    parts.push(`${this.getCommand()} exited with code ${result.exitCode}`);

    if (result.stderr) {
      parts.push(`stderr: ${result.stderr}`);
    }

    if (result.stdout) {
      parts.push(`stdout: ${result.stdout}`);
    }

    return parts.join('\n');
  }

  /**
   * 构建异常错误消息
   */
  private buildCatchErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      const parts: string[] = [];
      parts.push(`Exception: ${error.message}`);

      if (error.stack) {
        parts.push(`Stack trace:\n${error.stack}`);
      }

      if ((error as any).cause) {
        parts.push(`Caused by: ${String((error as any).cause)}`);
      }

      return parts.join('\n');
    }
    return `Unknown error: ${String(error)}`;
  }

  /**
   * 构建完整错误报告
   */
  private buildFullErrorReport(
    lastError: string | undefined,
    lastStdout: string,
    lastStderr: string,
    lastExitCode: number | null,
    attempts: number,
    sessionFallbackCount: number,
    duration: number,
    retryWaitMs: number,
    sessionId: string,
    options: AgentExecutorOptions
  ): string {
    const lines: string[] = [];
    const separator = '='.repeat(80);

    lines.push(separator);
    lines.push('任务执行失败报告');
    lines.push(separator);
    lines.push('');

    lines.push('【基本信息】');
    lines.push(`时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`);
    lines.push(`任务序号: ${options.taskIndex || 0}`);
    lines.push(`任务类型: ${options.taskType || 'task'}`);
    lines.push(`会话ID: ${sessionId}`);
    lines.push(`重试次数: ${attempts}`);
    lines.push(
      `会话缺失回退次数: ${sessionFallbackCount}` +
      (sessionFallbackCount > 0
        ? '（CLI 报告会话不存在，已放弃 resume 并改为指定 session id 新建）'
        : '')
    );
    const netMs = Math.max(0, duration - retryWaitMs);
    lines.push(`总耗时: ${(duration / 1000).toFixed(2)}s (任务耗时 ${(netMs / 1000).toFixed(2)}s, 重试等待耗时 ${(retryWaitMs / 1000).toFixed(2)}s)`);
    lines.push('');

    lines.push('【退出状态】');
    lines.push(`退出码: ${lastExitCode}`);
    lines.push('');

    lines.push('【错误信息】');
    lines.push(lastError || '(无)');
    lines.push('');

    lines.push('【stderr 输出】');
    lines.push(lastStderr || '(空)');
    lines.push('');

    lines.push('【stdout 输出】');
    lines.push(lastStdout || '(空)');
    lines.push('');

    lines.push('【工作目录】');
    lines.push(options.cwd || process.cwd());
    lines.push('');

    lines.push(separator);
    lines.push('所有重试均失败，进程退出');
    lines.push(separator);

    return lines.join('\n');
  }

  /**
   * 构建完整的命令字符串（用于日志记录）
   * 对包含特殊字符的参数进行引号处理
   *
   * 转义规则复用 utils/reproScript 的 quoteIfNeeded()，
   * 与复现脚本里管道前缀（shellQuote）保持同一套规则。
   */
  protected buildCommandString(command: string, args: string[]): string {
    const escapedArgs = args.map(quoteIfNeeded);
    return `${command} ${escapedArgs.join(' ')}`;
  }
}