/**
 * OpenCode --auto 参数防回归测试
 *
 * 背景：
 * - `opencode run` 支持 `--auto`（auto-approve permissions that are not explicitly denied）
 * - `opencode session list` **不支持** `--auto`：传入后退出码为 1 且只打印帮助，
 *   导致 session id 获取失败 → OpenCode 会话连续性断裂
 *
 * 因此：
 * 1. run 命令（buildArgs）必须始终携带 --auto
 * 2. session list 命令必须**不带** --auto（防止将来"统一风格"时误加）
 */

jest.mock('child_process', () => {
  const mockSpawn = jest.fn();
  const mockSpawnSync = jest.fn();

  return {
    spawn: mockSpawn,
    spawnSync: mockSpawnSync
  };
});

// 导入被 mock 的模块（必须在 jest.mock 之后）
import * as childProcess from 'child_process';
import { OpenCodeExecutor } from '../src/executors/opencode';

const mockSpawn = childProcess.spawn as unknown as jest.Mock;

/** session list 的典型输出（表头 + 一行 ses_ id） */
const SESSION_LIST_OUTPUT = [
  'Session ID                      Title                    Updated',
  'ses_abc123def456                fix the build            18:25',
  'ses_old999                      older session            17:02'
].join('\n');

interface SpawnCall {
  command: string;
  args: string[];
}

/**
 * 构造一个假的子进程，捕获 stdout/stderr 的 data 回调与 close 回调。
 * close 事件必须延后触发（setImmediate），因为执行器是在 spawn 返回之后
 * 才注册这些回调的。
 */
function createFakeChild(): any {
  const child: any = {
    stdout: {
      on: jest.fn((event: string, cb: (data: any) => void) => {
        if (event === 'data') child.__stdoutData = cb;
      })
    },
    stderr: {
      on: jest.fn((event: string, cb: (data: any) => void) => {
        if (event === 'data') child.__stderrData = cb;
      })
    },
    stdin: {
      end: jest.fn()
    },
    on: jest.fn((event: string, cb: (...args: any[]) => void) => {
      child[`__${event}`] = cb;
    })
  };

  return child;
}

describe('OpenCode：--auto 参数', () => {
  let spawnCalls: SpawnCall[];

  beforeEach(() => {
    spawnCalls = [];
    mockSpawn.mockReset();

    mockSpawn.mockImplementation((command: string, args: string[]) => {
      spawnCalls.push({ command, args });
      const child = createFakeChild();

      // 等执行器注册完回调后再模拟退出
      setImmediate(() => {
        child.__stdoutData?.(Buffer.from(SESSION_LIST_OUTPUT));
        child.__close?.(0);
      });

      return child;
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('run 命令：始终携带 --auto', () => {
    it('新会话：run --thinking --auto，不带 --session', () => {
      const args: string[] = (new OpenCodeExecutor() as any).buildArgs('ses_abc123', false);

      expect(args[0]).toBe('run');
      expect(args).toContain('--thinking');
      expect(args).toContain('--auto');
      expect(args).not.toContain('--session');
      expect(args).not.toContain('--fork');
    });

    it('恢复会话：run --thinking --auto --session <id>', () => {
      const args: string[] = (new OpenCodeExecutor() as any).buildArgs('ses_abc123', true);

      expect(args[0]).toBe('run');
      expect(args).toContain('--thinking');
      expect(args).toContain('--auto');
      expect(args).toContain('--session');
      expect(args[args.indexOf('--session') + 1]).toBe('ses_abc123');
    });

    it('fork 会话：run --thinking --auto --session <id> --fork', () => {
      const args: string[] = (new OpenCodeExecutor() as any).buildArgs(
        'ses_abc123',
        true,
        undefined,
        true
      );

      expect(args[0]).toBe('run');
      expect(args).toContain('--thinking');
      expect(args).toContain('--auto');
      expect(args).toContain('--session');
      expect(args).toContain('--fork');
    });

    it('--auto 紧跟在 run / --thinking 之后（固定前缀）', () => {
      const args: string[] = (new OpenCodeExecutor() as any).buildArgs('ses_abc123', false);

      expect(args.indexOf('--auto')).toBeGreaterThan(args.indexOf('--thinking'));
      expect(args.indexOf('--auto')).toBeLessThan(args.indexOf('--session') === -1 ? args.length : args.indexOf('--session'));
    });
  });

  describe('session list 命令：不得携带 --auto', () => {
    it('spawn 的参数严格为 [session, list]', async () => {
      const executor = new OpenCodeExecutor();
      await (executor as any).getSessionIdAfterExecution();

      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0].args).toEqual(['session', 'list']);
    });

    it('session list 不含 --auto（CLI 不支持，传了会 exit 1 且无列表输出）', async () => {
      const executor = new OpenCodeExecutor();
      await (executor as any).getSessionIdAfterExecution();

      expect(spawnCalls[0].args).not.toContain('--auto');
    });

    it('命令名在非 Windows 下为 opencode', async () => {
      const executor = new OpenCodeExecutor();
      await (executor as any).getSessionIdAfterExecution();

      const expected = process.platform === 'win32' ? 'opencode.cmd' : 'opencode';
      expect(spawnCalls[0].command).toBe(expected);
    });

    it('session list 仍能正常解析出 session id（会话连续性不受影响）', async () => {
      const executor = new OpenCodeExecutor();
      const sessionId = await (executor as any).getSessionIdAfterExecution();

      expect(sessionId).toBe('ses_abc123def456');
      expect(executor.getCachedSessionId()).toBe('ses_abc123def456');
    });
  });
});
