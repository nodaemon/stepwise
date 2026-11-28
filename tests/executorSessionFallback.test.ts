/**
 * 「会话不存在 → 放弃 resume，改为指定 session id 新建」回退的测试
 *
 * 背景（线上问题）：
 * 任务失败后的 3 次重试全部走 resume，全部报 `No conversation found with session ID: <id>`，
 * 随后直接退出——重试预算被同一个错误白白耗尽。
 *
 * 根因：重试时「是否 resume」的判据只有 `sessionStarted`，全仓没有任何一处检查
 * 失败输出里「会话不存在」的文案，因此三次重试必然全是 `--resume`。
 *
 * 修复：CLI 明确报告找不到本次 sessionId 时，下一轮重试放弃 resume，
 * 改为指定同一个 session id 新建会话（失败时说明会话从未创建成功）。
 *
 * 本用例覆盖：
 * - 回退触发（新建会话型步骤）
 * - 回退不触发（在旧会话上继续的步骤 / fork / id 不一致 / 非会话缺失错误）
 * - 429 不消耗预算时回退仍能落到新建轮
 * - 各后端 buildArgs 在两种模式下的参数形态
 * - 错误报告中的回退计数
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BaseExecutor } from '../src/executors/base';
import { AgentExecutorOptions } from '../src/executors/types';
import { ClaudeExecutor } from '../src/executors/claude';
import { CodeAgentExecutor } from '../src/executors/codeagent';
import { McodeExecutor } from '../src/executors/mcode';
import { OpenCodeExecutor } from '../src/executors/opencode';

/** 本次执行使用的 session id（显式指定，便于让报错里的 id 与之比对） */
const SESSION_ID = '11111111-2222-4333-8444-555555555555';

/** Claude / CodeAgent 的会话缺失文案（stderr，退出码 1） */
const CLAUDE_SESSION_MISSING = `No conversation found with session ID: ${SESSION_ID}`;

/** OpenCode / mcode 的会话缺失文案 */
const GENERIC_SESSION_MISSING = `Session not found: ${SESSION_ID}`;

/** 429 响应：命中基类的 checkRateLimitError 正则 */
const RATE_LIMIT_OUTPUT = 'API Error: 429 rate_limit_error';

/**
 * 记录每次 runCommand 的入参，便于断言「这一轮是 resume 还是新建」
 */
interface RunCall {
  useResume: boolean | undefined;
  fork: boolean | undefined;
}

class TestExecutor extends BaseExecutor {
  readonly agentType = 'claude' as const;
  protected getCommand(): string { return 'echo'; }
  protected buildArgs(): string[] { return []; }
  protected buildProbeArgs(): string[] { return ['--no-session-persistence', '-p']; }
}

/** mock runCommand 的返回结构（与 ExecutorRawResult 一致） */
interface ExecutorRawResultMock {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

describe('会话缺失回退：放弃 resume，改为指定 session id 新建', () => {
  let tempDir: string | undefined;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  /**
   * 装一个记录调用的假 runCommand
   * @param results 依次返回的结果；用完最后一个后重复返回最后一个
   */
  function mockRunCommand(executor: TestExecutor, results: ExecutorRawResultMock[]): RunCall[] {
    const calls: RunCall[] = [];
    let index = 0;
    jest.spyOn(executor as any, 'runCommand').mockImplementation(
      async (...args: unknown[]) => {
        const opts = args[2] as AgentExecutorOptions;
        calls.push({ useResume: opts.useResume, fork: opts.fork });
        const result = results[Math.min(index, results.length - 1)];
        index++;
        return result;
      }
    );
    return calls;
  }

  /** 屏蔽 429 分支的等待与探测循环，测试只关心会话模式 */
  function stubRateLimitWaiting(executor: TestExecutor): void {
    jest.spyOn(executor as any, 'waitUntilReset').mockResolvedValue(0);
    jest.spyOn(executor as any, 'runProbeLoop').mockResolvedValue({ recovered: true, waitMs: 0 });
  }

  /** 新建会话型步骤的入参：useResume 未置 true */
  function newSessionStepOptions(extra: Partial<AgentExecutorOptions> = {}): AgentExecutorOptions {
    return { cwd: process.cwd(), sessionId: SESSION_ID, ...extra };
  }

  it('第 2 次重试报「会话不存在」时，第 3 次重试应改为新建会话', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '普通错误', stderr: '', exitCode: 1 },
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute('test prompt', newSessionStepOptions());

    expect(result.success).toBe(true);
    expect(calls.length).toBe(3);
    // 首次执行：新建会话（原样透传调用方意图）
    expect(calls[0].useResume).toBeUndefined();
    // 第 2 次：常规重试，续接同一会话 → CLI 报告会话不存在
    expect(calls[1].useResume).toBe(true);
    // 第 3 次：放弃 resume，改为指定同一个 session id 新建 ← 本次修复的核心
    expect(calls[2].useResume).toBe(false);
  });

  it('回退时应给出显著告警，说明放弃了 resume', async () => {
    const executor = new TestExecutor();
    mockRunCommand(executor, [
      { stdout: '普通错误', stderr: '', exitCode: 1 },
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    await executor.execute('test prompt', newSessionStepOptions());

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('放弃 resume')
    );
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(SESSION_ID)
    );
  });

  it('OpenCode / mcode 的会话缺失文案同样触发回退', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '普通错误', stderr: '', exitCode: 1 },
      { stdout: GENERIC_SESSION_MISSING, stderr: '', exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute('test prompt', newSessionStepOptions());

    expect(result.success).toBe(true);
    expect(calls[2].useResume).toBe(false);
  });

  /**
   * mcode 的真实形态：恢复时传给 CLI 的是事件流里捕获到的真实 mvs_* ID，
   * 与框架侧的 uuid 不是同一个——报错里带的也是那个 mvs_* ID。
   *
   * 若只比对框架侧 id，mcode 的「Session not found: mvs_xxx」永远匹配不上，
   * 回退对 mcode 形同虚设（这正是评审发现并修复的缺陷）。
   */
  it('mcode：报错里带的是真实 mvs_* 会话 ID 时也触发回退', async () => {
    const MVS_ID = 'mvs_1bb5c3c79d9f4735a4026694fcaa57ed';
    const executor = new McodeExecutor();
    const calls: RunCall[] = [];
    let index = 0;

    jest.spyOn(executor as any, 'runCommand').mockImplementation(
      async (...args: unknown[]) => {
        const opts = args[2] as AgentExecutorOptions;
        calls.push({ useResume: opts.useResume, fork: opts.fork });
        // 第一次执行：模拟 mcode 发出 exec.started（捕获真实会话 ID）
        if (index === 0) {
          opts.onDerivedSessionId?.(MVS_ID);
        }
        const results = [
          { stdout: '普通错误', stderr: '', exitCode: 1 },
          { stdout: `Session not found: ${MVS_ID}`, stderr: '', exitCode: 1 },
          { stdout: 'ok', stderr: '', exitCode: 0 }
        ];
        const result = results[Math.min(index, results.length - 1)];
        index++;
        return result;
      }
    );

    const result = await executor.execute('test prompt', {
      cwd: process.cwd(),
      sessionId: SESSION_ID,
      useResume: false
    });

    expect(result.success).toBe(true);
    expect(calls.length).toBe(3);
    expect(calls[0].useResume).toBe(false);
    expect(calls[1].useResume).toBe(true);
    // 第 3 轮：放弃 resume，改为新建会话（mcode 不传 --session，由 mcode 分配新 ID）
    expect(calls[2].useResume).toBe(false);
  });

  /**
   * 续跑场景：调用方显式放行（allowSessionFallback=true）时，
   * 即使首轮就是 resume 执行，报「会话不存在」也应回退到新建会话。
   *
   * 这对应线上故障：newSession 步骤首次执行失败（未登录 → 会话没建成），
   * 之后登录成功再续跑，框架按 resume 执行 → 一直报 session id 不存在。
   */
  it('续跑场景：调用方显式放行时，首轮 resume 报「会话不存在」也应回退', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute('test prompt', {
      cwd: process.cwd(),
      sessionId: SESSION_ID,
      useResume: true,
      allowSessionFallback: true
    });

    expect(result.success).toBe(true);
    expect(calls.map(c => c.useResume)).toEqual([true, false]);
  });

  it('调用方显式禁止时，即使首轮 resume 报「会话不存在」也不回退', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute('test prompt', {
      cwd: process.cwd(),
      sessionId: SESSION_ID,
      useResume: true,
      allowSessionFallback: false
    });

    expect(result.success).toBe(true);
    expect(calls.map(c => c.useResume)).toEqual([true, true]);
  });

  it('非「会话不存在」的错误不触发回退（重试全程 resume）', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '普通错误', stderr: '', exitCode: 1 },
      { stdout: '还是普通错误', stderr: '', exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute('test prompt', newSessionStepOptions());

    expect(result.success).toBe(true);
    expect(calls.map(c => c.useResume)).toEqual([undefined, true, true]);
  });

  it('在旧会话上继续的步骤（useResume=true）不回退', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute(
      'test prompt',
      newSessionStepOptions({ useResume: true })
    );

    expect(result.success).toBe(true);
    // 全程 resume：会话不存在对"继续旧会话"的步骤意味着真实上下文丢失，
    // 保持既有语义（缺会话即失败），不静默新建会话
    expect(calls.map(c => c.useResume)).toEqual([true, true, true]);
  });

  it('fork 模式不回退', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute(
      'test prompt',
      newSessionStepOptions({ useResume: true, fork: true })
    );

    expect(result.success).toBe(true);
    expect(calls.map(c => c.useResume)).toEqual([true, true, true]);
  });

  it('报错里的 session id 与本次不一致时不回退（防误判）', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: '普通错误', stderr: '', exitCode: 1 },
      { stdout: '', stderr: 'No conversation found with session ID: some-other-session', exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);

    const result = await executor.execute('test prompt', newSessionStepOptions());

    expect(result.success).toBe(true);
    expect(calls.map(c => c.useResume)).toEqual([undefined, true, true]);
  });

  it('429 不消耗重试预算时，回退仍能落到新建轮', async () => {
    const executor = new TestExecutor();
    const calls = mockRunCommand(executor, [
      { stdout: RATE_LIMIT_OUTPUT, stderr: '', exitCode: 1 },
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: 'ok', stderr: '', exitCode: 0 }
    ]);
    stubRateLimitWaiting(executor);

    const result = await executor.execute('test prompt', newSessionStepOptions());

    expect(result.success).toBe(true);
    expect(calls.map(c => c.useResume)).toEqual([undefined, true, false]);
  });

  it('全部重试失败时，错误报告应记录会话缺失回退次数', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stepwise-session-fallback-'));
    const executor = new TestExecutor();
    mockRunCommand(executor, [
      { stdout: '普通错误', stderr: '', exitCode: 1 },
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 },
      { stdout: '', stderr: CLAUDE_SESSION_MISSING, exitCode: 1 }
    ]);

    let caught: unknown;
    try {
      await executor.execute('test prompt', newSessionStepOptions({ taskLogDir: tempDir }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeDefined();
    const reportFile = path.join(tempDir, 'error_report.txt');
    expect(fs.existsSync(reportFile)).toBe(true);
    const report = fs.readFileSync(reportFile, 'utf-8');
    expect(report).toContain('会话缺失回退次数: 1');
  });
});

describe('各后端 buildArgs：回退轮（新建）与恢复轮（resume）的参数形态', () => {
  it('Claude：非恢复模式用 --session-id <id> 新建，不带 --resume', () => {
    const args: string[] = (new ClaudeExecutor() as any).buildArgs(SESSION_ID, false);
    expect(args).toContain('--session-id');
    expect(args[args.indexOf('--session-id') + 1]).toBe(SESSION_ID);
    expect(args).not.toContain('--resume');
  });

  it('Claude：恢复模式用 --resume <id>', () => {
    const args: string[] = (new ClaudeExecutor() as any).buildArgs(SESSION_ID, true);
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe(SESSION_ID);
    expect(args).not.toContain('--session-id');
  });

  it('CodeAgent：非恢复模式用 --session-id <id> 新建', () => {
    const args: string[] = (new CodeAgentExecutor() as any).buildArgs(SESSION_ID, false);
    expect(args).toContain('--session-id');
    expect(args[args.indexOf('--session-id') + 1]).toBe(SESSION_ID);
    expect(args).not.toContain('--resume');
  });

  it('OpenCode：非恢复模式不传 --session（新建会话，id 由 opencode 分配）', () => {
    const args: string[] = (new OpenCodeExecutor() as any).buildArgs('ses_abc123', false);
    expect(args).not.toContain('--session');
    expect(args[0]).toBe('run');
    // run 固定携带 --auto
    expect(args).toContain('--auto');
  });

  it('OpenCode：恢复模式仍传 --session <id>（既有行为不回归）', () => {
    const args: string[] = (new OpenCodeExecutor() as any).buildArgs('ses_abc123', true);
    expect(args).toContain('--session');
    expect(args[args.indexOf('--session') + 1]).toBe('ses_abc123');
    // run 固定携带 --auto
    expect(args).toContain('--auto');
  });

  it('OpenCode：fork 模式在恢复模式下仍带 --session 与 --fork', () => {
    const args: string[] = (new OpenCodeExecutor() as any).buildArgs('ses_abc123', true, undefined, true);
    expect(args).toContain('--session');
    expect(args).toContain('--fork');
    // run 固定携带 --auto
    expect(args).toContain('--auto');
  });

  it('mcode：非恢复模式不传 --session（新建会话，id 由 mcode 分配）', () => {
    const args: string[] = (new McodeExecutor() as any).buildArgs('mvs_1bb5c3c79d9f4735a4026694fcaa57ed', false);
    expect(args).not.toContain('--session');
  });
});
