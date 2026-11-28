/**
 * StepWise getCurrentOutputJsonPath() 接口测试
 *
 * 覆盖点：
 * 1. JSON 产物型接口（execCollectPrompt / execCheckPrompt / execReport / execPromptSchema）
 *    返回该步交付的 JSON 文件绝对路径，且文件真实落盘；
 * 2. 非 JSON 产物型接口（execPrompt / execShell / summarize）返回空字符串；
 * 3. 非 JSON 步骤会把上一个 JSON 步骤的路径清空（不残留）；
 * 4. forEachParallel worker 内返回 worker 自己的 report 目录（真实落盘位置）；
 * 5. 恢复模式（断点续跑）下被跳过的步骤仍返回该步的 JSON 产物路径。
 *
 * mock executor 会从提示词里解析出产物路径并真的把 JSON 写进去——
 * 真实 AI 步就是按这个路径落盘的，mock 必须复刻这一点，
 * 否则框架读回校验会走「文件缺失重试」分支，测的就不是同一件事了。
 */
import * as fs from 'fs';
import * as path from 'path';
import { StepWise, initTask, setResumePath, _resetState } from '../src';
import { ExecutionResult, OutputFormat } from '../src/types';

// Mock executor 模块
jest.mock('../src/utils/executor', () => {
  // 需要的 fs/path 必须在工厂函数内部 require（jest 会提升 jest.mock 调用）
  const fsMod = require('fs');
  const pathMod = require('path');

  // 下一次执行要写出的产物内容；null 表示不写文件
  let nextArtifact: unknown = null;

  // 从提示词中解析产物路径（框架把目标路径写进了提示词）
  const extractOutputPath = (prompt: string): string | null => {
    const m = /写入到\s+(.+?)\s+文件中/.exec(prompt);
    return m ? m[1].trim() : null;
  };

  const makeMockExecute = () => async (prompt: string, options: any): Promise<ExecutionResult> => {
    const outputPath = extractOutputPath(prompt);
    if (outputPath && nextArtifact !== null) {
      fsMod.mkdirSync(pathMod.dirname(outputPath), { recursive: true });
      fsMod.writeFileSync(outputPath, JSON.stringify(nextArtifact, null, 2), 'utf-8');
    }
    return {
      sessionId: options?.sessionId || 'mock-session-id',
      output: 'mock output',
      success: true,
      timestamp: Date.now(),
      duration: 100
    };
  };

  return {
    ClaudeExecutor: jest.fn().mockImplementation(() => ({
      execute: makeMockExecute()
    })),
    CodeAgentExecutor: jest.fn().mockImplementation(() => ({
      execute: makeMockExecute()
    })),
    createExecutor: jest.fn().mockImplementation(() => ({
      execute: makeMockExecute()
    })),
    // 测试用 helper：设置/清空下一次执行要写出的产物
    setNextArtifact: (value: unknown) => { nextArtifact = value; },
    resetNextArtifact: () => { nextArtifact = null; }
  };
});

const executorModule: any = require('../src/utils/executor');

/** collect / report 的输出格式 */
const ARRAY_FORMAT: OutputFormat = { name: { type: 'string', description: 'Name' } };

describe('StepWise getCurrentOutputJsonPath 接口测试', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    _resetState();
    executorModule.resetNextArtifact();

    tempDir = path.join(__dirname, '.temp_output_json_path_test');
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
    executorModule.resetNextArtifact();
  });

  describe('JSON 产物型接口', () => {
    it('execCollectPrompt 应返回 collect JSON 的绝对路径，且文件已落盘', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      executorModule.setNextArtifact([{ name: 'item1' }]);
      await agent.execCollectPrompt('收集数据', ARRAY_FORMAT);

      const jsonPath = agent.getCurrentOutputJsonPath();
      const expected = path.join(agent.getAgentDir(), 'collect', '1_collect', 'collect_1.json');

      expect(jsonPath).toBe(expected);
      expect(fs.existsSync(jsonPath)).toBe(true);
      expect(Array.isArray(JSON.parse(fs.readFileSync(jsonPath, 'utf-8')))).toBe(true);
    });

    it('execCheckPrompt 应返回 check_result.json 的绝对路径，且文件已落盘', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      executorModule.setNextArtifact({ result: true });
      await agent.execCheckPrompt('检查条件');

      const jsonPath = agent.getCurrentOutputJsonPath();
      const expected = path.join(agent.getAgentDir(), 'collect', '1_check', 'check_result.json');

      expect(jsonPath).toBe(expected);
      expect(fs.existsSync(jsonPath)).toBe(true);
      expect(typeof JSON.parse(fs.readFileSync(jsonPath, 'utf-8')).result).toBe('boolean');
    });

    it('execReport 应返回 Task 级 report 目录下的文件绝对路径，且文件已落盘', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      executorModule.setNextArtifact([{ name: 'row1' }]);
      await agent.execReport('生成报告', ARRAY_FORMAT, 'api_report.json');

      const jsonPath = agent.getCurrentOutputJsonPath();
      const expected = path.join(agent.getTaskDir(), 'report', 'api_report.json');

      expect(jsonPath).toBe(expected);
      expect(fs.existsSync(jsonPath)).toBe(true);
    });

    it('execPromptSchema 应返回 report 目录下数据文件的绝对路径，且文件已落盘', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      executorModule.setNextArtifact({ ok: true });
      await agent.execPromptSchema(
        '生成结构化数据',
        { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        'schema_out.json'
      );

      const jsonPath = agent.getCurrentOutputJsonPath();
      const expected = path.join(agent.getTaskDir(), 'report', 'schema_out.json');

      expect(jsonPath).toBe(expected);
      expect(fs.existsSync(jsonPath)).toBe(true);
    });
  });

  describe('非 JSON 产物型接口', () => {
    it('尚未执行任何步骤时应返回空字符串', () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      expect(agent.getCurrentOutputJsonPath()).toBe('');
    });

    it('execPrompt 应返回空字符串（产物是 output.txt）', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      await agent.execPrompt('普通任务');

      expect(agent.getCurrentOutputJsonPath()).toBe('');
    });

    it('execShell 应返回空字符串（产物是 output.txt）', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      await agent.execShell('echo hello');

      expect(agent.getCurrentOutputJsonPath()).toBe('');
    });

    it('summarize 应返回空字符串（产物是 skill 文件）', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      await agent.execPrompt('普通任务');
      const result = await agent.summarize();

      expect(agent.getCurrentOutputJsonPath()).toBe('');
      expect(Array.isArray(result.skillFiles)).toBe(true);
    });
  });

  describe('清空语义', () => {
    it('非 JSON 步骤应清空上一个 JSON 步骤留下的路径', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      executorModule.setNextArtifact([{ name: 'item1' }]);
      await agent.execCollectPrompt('收集数据', ARRAY_FORMAT);
      expect(agent.getCurrentOutputJsonPath()).not.toBe('');

      // 紧接着跑一个非 JSON 步骤 → 路径必须被清空，不能残留 collect 的路径
      await agent.execPrompt('普通任务');
      expect(agent.getCurrentOutputJsonPath()).toBe('');

      executorModule.setNextArtifact([{ name: 'item2' }]);
      await agent.execCollectPrompt('收集数据2', ARRAY_FORMAT);
      expect(agent.getCurrentOutputJsonPath()).not.toBe('');

      await agent.execShell('echo hello');
      expect(agent.getCurrentOutputJsonPath()).toBe('');
    });
  });

  describe('forEachParallel worker 模式', () => {
    it('worker 内应返回 worker 自己的 report 目录（真实落盘位置）', async () => {
      initTask('TestTask');
      // 构造函数第 4 个参数是 workerId
      const worker = new StepWise('0', undefined, undefined, 'WorkerA');

      executorModule.setNextArtifact([{ name: 'row1' }]);
      await worker.execReport('生成报告', ARRAY_FORMAT, 'w_report.json');

      const jsonPath = worker.getCurrentOutputJsonPath();
      const expected = path.join(worker.getAgentDir(), 'report', 'w_report.json');

      expect(jsonPath).toBe(expected);
      expect(fs.existsSync(jsonPath)).toBe(true);
      // 与 getReportPath() 的任务级路径不同：那个指向尚未合并的任务级 report/
      expect(jsonPath).not.toBe(worker.getReportPath('w_report.json'));
      expect(fs.existsSync(worker.getReportPath('w_report.json'))).toBe(false);
    });
  });

  describe('恢复模式', () => {
    it('被跳过的 collect 步骤仍应返回该步的 JSON 产物路径', async () => {
      // 第一轮：正常执行，产出 collect JSON
      initTask('ResumeTask');
      const first = new StepWise('Agent1');

      executorModule.setNextArtifact([{ name: 'item1' }]);
      await first.execCollectPrompt('收集数据', ARRAY_FORMAT);

      const taskDirName = path.basename(first.getTaskDir());
      const expected = path.join(first.getAgentDir(), 'collect', '1_collect', 'collect_1.json');
      expect(fs.existsSync(expected)).toBe(true);

      // 第二轮：恢复模式，该步骤已完成 → 被跳过
      _resetState();
      executorModule.resetNextArtifact();
      setResumePath(taskDirName);
      initTask('ResumeTask', taskDirName);

      const second = new StepWise('Agent1');
      await second.execCollectPrompt('收集数据', ARRAY_FORMAT);

      expect(second.getCurrentOutputJsonPath()).toBe(expected);
      // 上一次运行留下的 JSON 文件仍在
      expect(fs.existsSync(expected)).toBe(true);
    });
  });

  describe('与 getCurrentTaskLogDir 的关系', () => {
    it('两个接口语义正交，互不影响', async () => {
      initTask('TestTask');
      const agent = new StepWise('Agent1');

      executorModule.setNextArtifact([{ name: 'item1' }]);
      await agent.execCollectPrompt('收集数据', ARRAY_FORMAT);

      // 日志目录指向步骤日志，JSON 产物路径指向 collect 目录，两者不同
      expect(agent.getCurrentTaskLogDir()).toContain(path.join('logs', '1_collect'));
      expect(agent.getCurrentOutputJsonPath()).toContain(path.join('collect', '1_collect'));
      expect(agent.getCurrentOutputJsonPath()).not.toBe(agent.getCurrentTaskLogDir());
    });
  });
});
