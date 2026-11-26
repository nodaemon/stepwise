/**
 * StepWise 层「会话缺失回退许可」的判定测试
 *
 * 背景（线上故障）：
 * 一个 newSession 步骤首次执行失败（例如 codeagent 未登录，连会话都没创建出来）。
 * 之后登录成功再续跑，框架按 resume 执行 → 会话从未存在 → 一直报
 * `No conversation found with session ID: <id>` → 三次重试全废、直接退出。
 *
 * 修复的关键：回退许可不能只看「当前这一轮是不是 resume」，而要看
 * **这个步骤是否拥有自己的会话**：
 * - 本步骤自己新建的会话（新建会话型步骤 / 续跑时本任务记录里就是这个 id）
 *   → 会话从未建出来，回退到「指定同一 id 新建」不丢任何上下文 → 允许
 * - 延续上一步会话的步骤 / 调用方指定的外部会话（fork 源）
 *   → 会话丢失意味着真实上下文丢失 → 保持「缺会话即失败」→ 不允许
 *
 * 本用例只断言 StepWise 下发给执行器的标志，executor 侧的行为由
 * tests/executorSessionFallback.test.ts 覆盖。
 */

import * as fs from 'fs';
import * as path from 'path';
import { StepWise, setTaskName, setResumePath, _resetState } from '../src';
import * as executorModule from '../src/utils/executor';

// Mock executor 模块：记录每次执行传入的 options
// setForkUnsupported(true) 可模拟 mcode 等不支持 fork 的后端：一旦被要求 fork 就抛错
jest.mock('../src/utils/executor', () => {
  const calls: any[] = [];
  let forkUnsupported = false;

  const makeMockExecute = () => async (prompt: string, options: any) => {
    calls.push(options ? { ...options } : null);
    return {
      sessionId: options?.sessionId || 'mock-session-id',
      output: 'mock output',
      success: true,
      timestamp: Date.now(),
      duration: 100
    };
  };

  const makeMockExecutor = () => ({
    execute: makeMockExecute(),
    assertForkSupported: () => {
      if (forkUnsupported) {
        throw new Error('[mock] fork 模式不受支持');
      }
    }
  });

  return {
    ClaudeExecutor: jest.fn().mockImplementation(makeMockExecutor),
    CodeAgentExecutor: jest.fn().mockImplementation(makeMockExecutor),
    createExecutor: jest.fn().mockImplementation(makeMockExecutor),
    getCalls: () => calls,
    resetCalls: () => { calls.length = 0; },
    setForkUnsupported: (value: boolean) => { forkUnsupported = value; }
  };
});

/** 取最后一次执行下发的 options */
function lastOptions(): any {
  const calls = (executorModule as any).getCalls();
  return calls.length > 0 ? calls[calls.length - 1] : null;
}

/** 构造一条任务记录 */
function taskRecord(
  taskIndex: number,
  taskType: string,
  sessionId: string,
  status: string
): any {
  return {
    taskIndex,
    taskName: `${taskIndex}_${taskType}`,
    sessionId,
    status,
    timestamp: Date.now(),
    taskType
  };
}

/**
 * 创建模拟的历史任务目录（progress.json）
 * @param tasks 历史任务记录列表
 */
function createHistory(baseDir: string, taskName: string, agentName: string, tasks: any[]): string {
  const timestamp = '20260307_120000_123';
  const taskDir = path.join(baseDir, 'stepwise_exec_infos', `${taskName}_${timestamp}`);
  const agentDir = path.join(taskDir, `${agentName}_20260307_120001_4566`);
  const dataDir = path.join(agentDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const progress = {
    taskName: agentName,
    taskDir: agentDir,
    taskCounter: tasks.length,
    tasks,
    lastUpdated: Date.now()
  };
  fs.writeFileSync(path.join(dataDir, 'progress.json'), JSON.stringify(progress, null, 2));

  return taskDir;
}

describe('StepWise 会话缺失回退许可', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    _resetState();
    (executorModule as any).resetCalls();
    (executorModule as any).setForkUnsupported(false);

    tempDir = path.join(__dirname, '.temp_session_fallback_test');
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

  describe('允许回退：本步骤拥有自己的会话', () => {
    it('续跑时本任务的记录持有该 sessionId（首次执行没建成会话）→ 允许回退', async () => {
      const taskDir = createHistory(tempDir, 'TestTask', 'Agent1', [
        taskRecord(1, 'task', 'S1', 'in_progress')
      ]);

      setTaskName('TestTask');
      setResumePath(path.basename(taskDir));

      const agent = new StepWise('Agent1');
      await agent.execPrompt('继续跑');

      const opts = lastOptions();
      expect(opts).not.toBeNull();
      // 续跑按 resume 执行
      expect(opts.useResume).toBe(true);
      // 但这个会话本来就是本步骤自己建的 → 允许回退到「指定同一 id 新建」
      expect(opts.allowSessionFallback).toBe(true);
    });

    it('全新执行的首个步骤（新建会话型）→ 允许回退', async () => {
      setTaskName('TestTask');
      const agent = new StepWise('Agent1');
      await agent.execPrompt('第一步');

      const opts = lastOptions();
      expect(opts).not.toBeNull();
      expect(opts.useResume).toBe(false);
      expect(opts.allowSessionFallback).toBe(true);
    });

    /**
     * newSession 步骤续跑时，恢复出来的 sessionId 是**本步骤自己的会话**
     * （首次执行没建成会话），它与 newSession 组合成 fork 是误判：
     * 源会话根本不存在、无从派生，且不支持 fork 的后端（mcode）会直接抛错，
     * 走不到「会话缺失 → 改为指定 session id 新建」的自愈。
     */
    it('续跑 newSession 步骤时不应合成 fork（否则 mcode 类后端直接抛错）', async () => {
      const taskDir = createHistory(tempDir, 'TestTask', 'Agent1', [
        taskRecord(1, 'task', 'S1', 'in_progress')
      ]);

      setTaskName('TestTask');
      setResumePath(path.basename(taskDir));

      const agent = new StepWise('Agent1');
      // 模拟 mcode 等不支持 fork 的后端：一旦被要求 fork 就抛错
      (executorModule as any).setForkUnsupported(true);
      // mock executor 的 assertForkSupported 一旦被要求 fork 就抛错
      await agent.execPrompt('继续跑', { newSession: true });

      const opts = lastOptions();
      expect(opts).not.toBeNull();
      expect(opts.fork).toBe(false);
      expect(opts.useResume).toBe(true);
      expect(opts.allowSessionFallback).toBe(true);
    });

    it('用户主动 fork（显式 sessionId + newSession）续跑时仍保持 fork 语义', async () => {
      const taskDir = createHistory(tempDir, 'TestTask', 'Agent1', [
        taskRecord(1, 'task', 'S_SRC', 'in_progress')
      ]);

      setTaskName('TestTask');
      setResumePath(path.basename(taskDir));

      const agent = new StepWise('Agent1');
      await agent.execPrompt('继续派生', { sessionId: 'S_SRC', newSession: true });

      const opts = lastOptions();
      expect(opts).not.toBeNull();
      expect(opts.fork).toBe(true);
      expect(opts.sessionId).toBe('S_SRC');
    });
  });

  describe('不允许回退：在旧会话上继续 / 调用方指定的会话', () => {
    it('续跑时本步骤延续上一步的会话（更早的任务持有同一 id）→ 不允许回退', async () => {
      const taskDir = createHistory(tempDir, 'TestTask', 'Agent1', [
        taskRecord(1, 'task', 'S1', 'completed'),
        taskRecord(2, 'task', 'S1', 'in_progress')
      ]);

      setTaskName('TestTask');
      setResumePath(path.basename(taskDir));

      const agent = new StepWise('Agent1');
      // 第一个调用命中已完成的任务 → 跳过；第二个才轮到 in_progress 的任务 2
      await agent.execPrompt('第一步');
      await agent.execPrompt('第二步');

      const opts = lastOptions();
      expect(opts).not.toBeNull();
      expect(opts.sessionId).toBe('S1');
      expect(opts.useResume).toBe(true);
      // 会话是延续来的 → 丢了就是丢了，不静默新建
      expect(opts.allowSessionFallback).toBe(false);
    });

    it('全新执行的第二个步骤（延续第一个的会话）→ 不允许回退', async () => {
      setTaskName('TestTask');
      const agent = new StepWise('Agent1');
      await agent.execPrompt('第一步');
      await agent.execPrompt('第二步');

      const opts = lastOptions();
      expect(opts).not.toBeNull();
      expect(opts.useResume).toBe(true);
      expect(opts.allowSessionFallback).toBe(false);
    });

    it('调用方显式指定外部 sessionId（fork 源）→ 不允许回退', async () => {
      setTaskName('TestTask');
      const agent = new StepWise('Agent1');
      await agent.execPrompt('派生', { sessionId: 'external-1', newSession: true });

      const opts = lastOptions();
      expect(opts).not.toBeNull();
      expect(opts.sessionId).toBe('external-1');
      expect(opts.useResume).toBe(true);
      // 外部会话不是本步骤的 → 会话丢了意味着真实上下文丢失
      expect(opts.allowSessionFallback).toBe(false);
    });
  });
});
