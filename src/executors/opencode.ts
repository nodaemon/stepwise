/**
 * OpenCode 执行器
 * 封装 opencode 命令的执行逻辑
 */

import * as childProcess from 'child_process';
import { BaseExecutor } from './base';

/**
 * 检测当前是否为 Windows 系统
 */
function isWindows(): boolean {
  return process.platform === 'win32';
}

/**
 * OpenCode 执行器
 *
 * 命令格式（提示词经 stdin 管道下发，不出现在命令行参数中）：
 * - 新会话: opencode run --thinking --auto  < prompt
 * - 恢复会话: opencode run --thinking --auto --session <session-id>  < prompt
 * - fork 会话: opencode run --thinking --auto --session <session-id> --fork < prompt
 *
 * Session ID 获取策略：
 * 1. 首次执行时不传 --session，让 OpenCode 创建新会话
 * 2. 执行成功后调用 `opencode session list` 获取最新的 sessionId
 *
 * 权限说明：
 * run 命令固定携带 `--auto`（自动批准未被显式 deny 的权限），
 * 无人值守执行不会再卡在交互式权限确认上。
 * 用户在 opencode.json 中的显式 deny 仍然生效。
 * 参见 https://opencode.ai/docs/zh-cn/permissions
 *
 * 注意：`--auto` 仅是 `run` 子命令的选项，`session list` 不接受该参数
 * （传入会退出码 1 并只打印帮助），故 session list 保持原样。
 */
export class OpenCodeExecutor extends BaseExecutor {
  /** 执行器类型标识 */
  readonly agentType = 'opencode';

  /** 缓存的 sessionId（在 Node 进程内存中保存） */
  private cachedSessionId: string | null = null;

  /**
   * 返回 CLI 命令名称
   * Windows 下需要使用 opencode.cmd
   */
  protected getCommand(): string {
    return isWindows() ? 'opencode.cmd' : 'opencode';
  }

  /**
   * 判断是否是 OpenCode 格式的 session ID
   * OpenCode 的 session ID 格式: ses_xxx
   */
  private isOpenCodeSessionId(sessionId: string): boolean {
    return sessionId.startsWith('ses_');
  }

  /**
   * 构建命令行参数（**不含提示词**）
   *
   * 提示词统一由基类经 stdin 管道下发：opencode 在没有位置消息时
   * 会自动从 stdin 读取消息内容。
   *
   * @param fork 是否 fork 模式（从 sessionId 派生新会话，原会话保留）
   */
  protected buildArgs(
    sessionId: string,
    isResume: boolean,
    debugFile?: string,
    fork?: boolean
  ): string[] {
    const args: string[] = [];

    args.push('run');
    args.push('--thinking');
    // 自动批准未被显式 deny 的权限（opencode 1.18.18 实测支持）
    // 避免无人值守执行卡在交互式权限确认上
    args.push('--auto');

    // 仅在恢复模式下、且 sessionId 是 OpenCode 格式（ses_ 前缀）时才传入 --session
    //
    // 非恢复模式 = 新建会话：不传 --session，OpenCode 自行新建会话。
    // 这正是「会话缺失回退」所依赖的路径——CLI 报告会话不存在时，基类把本轮
    // 切到非恢复模式，让 OpenCode 新建会话，而不是继续去找那个不存在的会话。
    // （新建后的真实 id 由 getSessionIdAfterExecution() 通过 session list 取回）
    if (isResume && this.isOpenCodeSessionId(sessionId)) {
      args.push('--session', sessionId);
      // fork 模式：在 continue 时派生新会话（原会话保留，新会话独立）
      // --fork 必须配合 --session（或 --continue）使用
      if (fork) {
        args.push('--fork');
      }
    } else if (fork) {
      // 无法附加 --fork：非恢复模式不带 --session，或 sessionId 非 ses_ 格式
      console.warn(
        `[OpenCode] sessionId "${sessionId}" 无法附加 --fork` +
        `（需处于恢复模式且为 ses_ 格式），fork 模式被忽略`
      );
    }

    // 提示词不在此处携带：opencode 会从 stdin 读取消息

    return args;
  }

  /**
   * 构建探测命令参数
   * OpenCode 使用全局 DB session，无 429 检测，探测不适用
   */
  protected buildProbeArgs(): string[] {
    throw new Error('429 探测不适用于 OpenCode');
  }

/**
   * 通过 `opencode session list` 获取最新的 sessionId
   * 
   * @returns 最新的 sessionId，如果获取失败返回 null
   */
  private async fetchLatestSessionId(): Promise<string | null> {
    return new Promise((resolve) => {
      const command = this.getCommand();
      // 刻意不加 --auto：该参数仅属于 `run` 子命令，
      // 传入 session list 会导致退出码 1 且无列表输出 → session id 获取失败
      const args = ['session', 'list'];

      const child = childProcess.spawn(command, args, {
        env: super.buildEnv(),
        shell: isWindows()
      });

      let stdout = '';
      let stderr = '';

      child.stdout?.on('data', (data) => {
        stdout += data.toString();
      });

      child.stderr?.on('data', (data) => {
        stderr += data.toString();
      });

      child.on('error', (error) => {
        console.error(`[OpenCode] 获取 session list 失败: ${error.message}`);
        resolve(null);
      });

      child.on('close', (code) => {
        if (code !== 0) {
          console.error(`[OpenCode] session list 退出码: ${code}`);
          resolve(null);
          return;
        }

        // 解析 session list 输出
        // 格式：Session ID                      Title                    Updated
        //       ses_xxx                         xxx                      18:25
        const sessionId = this.parseSessionListOutput(stdout);
        resolve(sessionId);
      });

      child.stdin?.end();
    });
  }

  /**
   * 解析 `opencode session list` 的输出
   * 提取最新的（第一个）sessionId
   * 
   * @param output session list 命令的输出
   * @returns 最新的 sessionId，如果解析失败返回 null
   */
  private parseSessionListOutput(output: string): string | null {
    if (!output || output.trim() === '') {
      return null;
    }

    const lines = output.split('\n');
    for (const line of lines) {
      const trimmedLine = line.trim();
      if (!trimmedLine) continue;

      // 跳过表头行
      if (trimmedLine.startsWith('Session ID') || trimmedLine.startsWith('─')) {
        continue;
      }

      // 提取第一个字段（Session ID）
      // 格式：ses_xxx 后面跟着空格
      const match = trimmedLine.match(/^(ses_[a-zA-Z0-9]+)/);
      if (match && match[1]) {
        return match[1];
      }
    }

    return null;
  }

  /**
   * 获取 sessionId（供外部调用）
   * 返回缓存的 sessionId
   */
  getCachedSessionId(): string | null {
    return this.cachedSessionId;
  }

  /**
   * 设置缓存的 sessionId（供外部调用）
   */
  setCachedSessionId(sessionId: string): void {
    this.cachedSessionId = sessionId;
  }

/**
   * 执行完成后获取 sessionId
   * 通过 session list 获取最新的 sessionId
   */
  protected async getSessionIdAfterExecution(): Promise<string | null> {
    const sessionId = await this.fetchLatestSessionId();

    if (sessionId) {
      this.cachedSessionId = sessionId;
    }

    return sessionId;
  }
}