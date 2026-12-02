/**
 * 关闭提示词日志后，会话 ID 提取能力不得退化 —— 回归测试
 *
 * 背景：派生 sessionId 的提取（Claude/CodeAgent 的 system/init 块、
 * mcode 的 exec.started 事件）原先寄生在 verbose_output.txt 的写盘路径里：
 * writeLineToVerbose() / flushLineBuffers() 都以 `if (!verboseStream) return` 开头，
 * 而关闭提示词日志后 verboseStream 为 null → 派生 ID 永远提取不到。
 *
 * 后果（关闭提示词日志时）：
 * - fork 执行中途被中断 → progress.json 里存的是原始 sessionId，
 *   恢复时用原会话续传，fork 派生出来的进度丢失；
 * - mcode 重试 → 拿不到真实 mvs_* ID，每次重试都新建会话，失败前的上下文丢失。
 *
 * 修复：把「派生 ID 通知」从「写 verbose_output.txt」里拆出来，
 * NDJSON 解析照常进行，只是不落盘。
 */
import * as fs from 'fs';
import * as path from 'path';
import { StepWise, initTask, disablePromptLog, _resetState } from '../src';
import { BaseExecutor } from '../src/executors/base';
import { McodeExecutor } from '../src/executors/mcode';

/** 派生出来的会话 ID（与传入的 sessionId 不同即视为 fork 派生） */
const DERIVED_SESSION_ID = 'derived-session-id-0000-1111-2222-3333';

/** 合法的 mcode 会话 ID 格式（mvs_ + 32 位 hex） */
const MCODE_SESSION_ID = 'mvs_1bb5c3c79d9f4735a4026694fcaa57ed';

/**
 * 输出 NDJSON init 块的桩执行器
 *
 * 真实 Claude 的 system/init 块格式：
 *   {"type":"system","subtype":"init","session_id":"<id>", ...}
 * 派生 ID 只存在于这个块里 —— 与 verbose_output.txt 的写盘无关。
 */
class InitBlockExecutor extends BaseExecutor {
  readonly agentType = 'claude' as const;
  protected usesNDJsonOutput(): boolean { return true; }
  protected getCommand(): string { return process.execPath; }
  protected buildArgs(): string[] {
    const script = `console.log(JSON.stringify({type:'system',subtype:'init',session_id:'${DERIVED_SESSION_ID}'}));`
      + `console.log(JSON.stringify({type:'result',subtype:'success',result:'done'}));`;
    return ['-e', script];
  }
  protected buildProbeArgs(): string[] { return this.buildArgs(); }
}

/**
 * 输出 init 块后以非零码退出的桩执行器
 *
 * 复现「fork 执行失败/被中断」：execute() 永远不会正常返回，
 * 因此结果里的 parsed.sessionId 这条兜底路径用不上 ——
 * 只有执行过程中的实时回写钩子能救场。这正是该钩子必须与写盘解耦的原因。
 */
class FailingInitBlockExecutor extends BaseExecutor {
  readonly agentType = 'claude' as const;
  protected usesNDJsonOutput(): boolean { return true; }
  protected getCommand(): string { return process.execPath; }
  protected buildArgs(): string[] {
    // 用 exitCode 而非 process.exit(1)：后者会截断尚未 flush 的管道 stdout
    const script = `console.log(JSON.stringify({type:'system',subtype:'init',session_id:'${DERIVED_SESSION_ID}'}));`
      + `process.exitCode = 1;`;
    return ['-e', script];
  }
  protected buildProbeArgs(): string[] { return this.buildArgs(); }
}

/**
 * 模拟 mcode 的执行器
 *
 * 复用 McodeExecutor.buildArgs() 的真实拼装逻辑（记录每次尝试的参数），
 * 只把可执行程序换成 node，并输出 mcode 风格的 exec.started 事件——
 * 真实 sessionId 就在这个事件的信封里。
 */
class FakeMcodeExecutor extends McodeExecutor {
  /** 每次尝试的实际参数（用于断言重试是否带上 --session） */
  readonly seenArgs: string[][] = [];
  private attempt = 0;

  protected getCommand(): string { return process.execPath; }

  protected buildArgs(sessionId: string, isResume: boolean, debugFile?: string, fork?: boolean): string[] {
    // 真实拼装（含 --session 逻辑），记录下来供断言
    const args = super.buildArgs(sessionId, isResume, debugFile, fork);
    this.seenArgs.push([...args]);

    this.attempt++;
    const exitCode = this.attempt === 1 ? 1 : 0;   // 第一次失败，触发重试
    const script = `console.log(JSON.stringify({type:'exec.started',sessionId:'${MCODE_SESSION_ID}',runId:'r1'}));`
      + `console.log(JSON.stringify({type:'exec.completed'}));`
      + `process.exit(${exitCode});`;
    return ['-e', script];
  }
}

/** 读 progress.json */
function readProgress(agentDir: string): any {
  return JSON.parse(fs.readFileSync(path.join(agentDir, 'data', 'progress.json'), 'utf-8'));
}

describe('关闭提示词日志：派生 sessionId 提取能力不退化', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    _resetState();
    tempDir = path.join(__dirname, '.temp_derived_session_id_test');
    originalCwd = process.cwd();
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    _resetState();
  });

  it('开启开关后，派生 sessionId 仍会实时回写 progress.json', async () => {
    disablePromptLog(true);
    initTask('DerivedIdTask');
    const agent = new StepWise('DerivedIdAgent');
    (agent as any).executor = new InitBlockExecutor();

    // fork 语义：指定 sessionId + newSession → 底层派生新会话
    await agent.execPrompt('派生出新会话', {
      sessionId: 'original-session-id-0000',
      newSession: true
    });

    const progress = readProgress(agent.getAgentDir());
    expect(progress.tasks[0].sessionId).toBe(DERIVED_SESSION_ID);
  });

  it('关闭开关时同样生效（保证两种模式行为一致）', async () => {
    initTask('DerivedIdTaskOn');
    const agent = new StepWise('DerivedIdAgentOn');
    (agent as any).executor = new InitBlockExecutor();

    await agent.execPrompt('派生出新会话', {
      sessionId: 'original-session-id-0000',
      newSession: true
    });

    const progress = readProgress(agent.getAgentDir());
    expect(progress.tasks[0].sessionId).toBe(DERIVED_SESSION_ID);
  });

  it('开启开关时，执行结果里的 sessionId 仍是派生 ID', async () => {
    disablePromptLog(true);
    initTask('DerivedIdTaskResult');
    const agent = new StepWise('DerivedIdAgentResult');
    (agent as any).executor = new InitBlockExecutor();

    const result = await agent.execPrompt('派生出新会话', {
      sessionId: 'original-session-id-0000',
      newSession: true
    });

    expect(result.sessionId).toBe(DERIVED_SESSION_ID);
  });

  it('开启开关时，fork 执行失败/被中断后，派生 sessionId 仍已写入 progress（恢复依据）', async () => {
    disablePromptLog(true);
    initTask('InterruptedForkTask');
    const agent = new StepWise('InterruptedForkAgent');
    (agent as any).executor = new FailingInitBlockExecutor();

    // 执行最终失败 → execute() 不会正常返回，
    // 「结果里的 parsed.sessionId」这条兜底路径用不上
    await expect(agent.execPrompt('派生出新会话', {
      sessionId: 'original-session-id-0000',
      newSession: true
    })).rejects.toThrow();

    const progress = readProgress(agent.getAgentDir());
    // 任务仍是 in_progress（未完成），但 sessionId 必须已是派生 ID ——
    // 否则恢复时会用原会话续传，fork 派生出来的进度丢失
    expect(progress.tasks[0].status).toBe('in_progress');
    expect(progress.tasks[0].sessionId).toBe(DERIVED_SESSION_ID);
  }, 30000);

  it('开启开关时，mcode 重试仍续接同一真实会话（--session 带真实 mvs_ ID）', async () => {
    disablePromptLog(true);
    const executor = new FakeMcodeExecutor();

    await executor.execute('提示词', {
      cwd: tempDir,
      sessionId: 'mvs_00000000000000000000000000000000',
      useResume: false
    } as any);

    // 至少尝试了两次（第一次失败 → 重试）
    expect(executor.seenArgs.length).toBeGreaterThanOrEqual(2);

    // 第二次尝试必须带上首次捕获到的真实会话 ID —— 否则每次重试都新建会话、
    // 失败前的上下文全部丢失
    const retryArgs = executor.seenArgs[1];
    expect(retryArgs).toContain('--session');
    expect(retryArgs[retryArgs.indexOf('--session') + 1]).toBe(MCODE_SESSION_ID);
  });

  it('关闭开关时，mcode 重试同样续接同一真实会话', async () => {
    const executor = new FakeMcodeExecutor();

    await executor.execute('提示词', {
      cwd: tempDir,
      sessionId: 'mvs_00000000000000000000000000000000',
      useResume: false
    } as any);

    expect(executor.seenArgs.length).toBeGreaterThanOrEqual(2);
    const retryArgs = executor.seenArgs[1];
    expect(retryArgs[retryArgs.indexOf('--session') + 1]).toBe(MCODE_SESSION_ID);
  });
});
