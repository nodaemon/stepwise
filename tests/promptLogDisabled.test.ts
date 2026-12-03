/**
 * disablePromptLog() 接口测试 —— 只关闭「提示词 / 命令行 / 执行信息」三类产物
 *
 * 抑制范围（关闭后不再写入磁盘）：
 *   A 提示词：prompt.txt / post_check_prompt.txt / file_missing_prompt.txt /
 *              validation_fix_prompt.txt / summarize_prompt.txt / self_check_prompt.txt
 *   B 命令行：command.sh 及各前缀变体
 *   C 执行信息：execution_info.json 及各前缀变体
 *   ＋ .stdin_prompt（stdin 临时文件）
 *   ＋ execute.log（汇总日志）
 *   ＋ debug.log（由 CLI 依据 --debug-file 写出，关闭后框架不再传该参数；
 *      详见 tests/promptLogDebugFile.test.ts）
 *
 * 不在抑制范围（照常写入）：
 *   verbose_output.txt / output.txt / post_check_output.txt / self_check.md /
 *   usage.json / error.txt / error_report.txt /
 *   performance.json / performance.txt / schema.json /
 *   collect 与 report 产物 / data/progress.json /
 *   shell 步骤自己的 command.sh 与 execution_info.json
 */
import * as fs from 'fs';
import * as path from 'path';
import { StepWise, initTask, enableDebugMode, disablePromptLog, _resetState } from '../src';
import { BaseExecutor } from '../src/executors/base';
import { ExecutionResult, OutputFormat } from '../src/types';

/**
 * 回显 stdin 的桩执行器
 *
 * 命令为 `node -e '<脚本>'`，脚本把 stdin 原样转发到 stdout——
 * 因此 stdout 出现的内容只能来自 stdin，可用于验证提示词确实经管道送达。
 */
class EchoExecutor extends BaseExecutor {
  readonly agentType = 'claude' as const;
  protected getCommand(): string { return process.execPath; }
  protected buildArgs(): string[] { return ['-e', 'process.stdin.pipe(process.stdout) // echo']; }
  protected buildProbeArgs(): string[] { return ['-e', 'process.stdin.pipe(process.stdout) // echo']; }
}

/**
 * 输出 NDJSON 并写出「不符合 schema」的产物的桩执行器
 *
 * 让 execPromptSchema 真的走「校验失败 → 修复重试」通路，
 * 从而覆盖 validation_fix_* 这一族执行器侧产物。
 */
class BadArtifactExecutor extends EchoExecutor {
  protected buildArgs(): string[] {
    const script = `
      let buf = '';
      process.stdin.on('data', d => buf += d);
      process.stdin.on('end', () => {
        process.stdout.write(buf);
        const m = /写入到\\s+(.+?)\\s+文件中/.exec(buf);
        if (m) {
          const fs = require('fs');
          const path = require('path');
          const p = m[1].trim();
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, JSON.stringify({ wrong: 'shape' }), 'utf-8');
        }
      });
    `;
    return ['-e', script];
  }
}

// Mock executor 模块：复刻「AI 按提示词里给的路径把 JSON 产物写出来」这一行为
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
    setNextArtifact: (value: unknown) => { nextArtifact = value; },
    resetNextArtifact: () => { nextArtifact = null; }
  };
});

const executorModule: any = require('../src/utils/executor');

/** collect / report 的输出格式 */
const ARRAY_FORMAT: OutputFormat = { name: { type: 'string', description: 'Name' } };

/** 提示词特征串：用于断言提示词确实送达了 agent */
const PROMPT_MARKER = 'PROMPT-LOG-DISABLED-MARKER-7c1e';

/**
 * 递归列出目录下的所有文件（相对路径）
 */
function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else {
        out.push(rel);
      }
    }
  };
  walk(root, '');
  return out;
}

/** A 类提示词文件名（关闭后都不应出现） */
const PROMPT_FILE_NAMES = [
  'prompt.txt',
  'post_check_prompt.txt',
  'file_missing_prompt.txt',
  'validation_fix_prompt.txt',
  'summarize_prompt.txt',
  'self_check_prompt.txt'
];

describe('disablePromptLog：只关闭提示词 / 命令行 / 执行信息三类产物', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    _resetState();
    executorModule.resetNextArtifact();

    tempDir = path.join(__dirname, '.temp_prompt_log_disabled_test');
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

  // ─────────────────────────────────────────────
  // A. 默认行为不变（向后兼容）
  // ─────────────────────────────────────────────
  describe('A. 默认行为不变', () => {
    it('未调用 disablePromptLog 时，提示词 / 命令行 / 执行信息照旧落盘', async () => {
      initTask('DefaultTask');
      const agent = new StepWise('DefaultAgent');
      (agent as any).executor = new EchoExecutor();

      await agent.execPrompt('普通提示词');

      const taskLogDir = path.join(agent.getAgentDir(), 'logs', '1_task');
      expect(fs.existsSync(path.join(taskLogDir, 'prompt.txt'))).toBe(true);
      expect(fs.existsSync(path.join(taskLogDir, 'command.sh'))).toBe(true);
      expect(fs.existsSync(path.join(taskLogDir, 'execution_info.json'))).toBe(true);
    });
  });

  // ─────────────────────────────────────────────
  // B. A/B/C 三类 + .stdin_prompt 不再写入
  // ─────────────────────────────────────────────
  describe('B. A/B/C 三类产物不再写入', () => {
    it('跑遍全量步骤类型后，A/B/C 三类与 .stdin_prompt 零命中', async () => {
      disablePromptLog(true);
      enableDebugMode(true);   // 触发 self_check_*
      initTask('SweepTask');
      const agent = new StepWise('SweepAgent');

      // 1) 普通任务 + 后检查 → prompt.txt / post_check_*
      (agent as any).executor = new EchoExecutor();
      await agent.execPrompt('普通提示词', { postCheckPrompt: '后检查提示词' });

      // 2) 收集步骤（EchoExecutor 不写产物 → 触发「输出缺失重试」→ file_missing_*）
      await agent.execCollectPrompt('收集数据', ARRAY_FORMAT).catch(() => {});

      // 3) Schema 步骤（写出不合规产物 → 触发「校验失败修复重试」→ validation_fix_*）
      (agent as any).executor = new BadArtifactExecutor();
      await agent.execPromptSchema(
        '输出结构化数据',
        { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        'schema_output.json'
      ).catch(() => {});

      // 4) Shell 步骤
      (agent as any).executor = new EchoExecutor();
      await agent.execShell('echo sweep');

      // 5) 会话末尾总结 → summarize_*
      await agent.summarize().catch(() => {});

      const files = listFiles(agent.getTaskDir());

      // A 类：各类提示词记录文件
      for (const name of PROMPT_FILE_NAMES) {
        expect(files.filter(f => f.endsWith('/' + name))).toEqual([]);
      }

      // B 类：命令行（AI 步骤的各前缀变体；shell 步骤的不在抑制范围）
      expect(files.filter(f => /command\.sh$/.test(f) && !/_shell\//.test(f))).toEqual([]);

      // C 类：执行信息（AI 步骤的各前缀变体；shell 步骤的不在抑制范围）
      expect(files.filter(f => /execution_info\.json$/.test(f) && !/_shell\//.test(f))).toEqual([]);

      // stdin 临时文件
      expect(files.filter(f => /\.stdin_prompt$/.test(f))).toEqual([]);

      // 汇总日志 execute.log
      expect(files.filter(f => /execute\.log$/.test(f))).toEqual([]);
    });

    it('提示词确实经 stdin 送达 agent（关闭落盘不影响投递）', async () => {
      disablePromptLog(true);
      initTask('StdinTask');
      const agent = new StepWise('StdinAgent');
      (agent as any).executor = new EchoExecutor();

      const result = await agent.execPrompt(`${PROMPT_MARKER} 请回显`);

      expect(result.success).toBe(true);
      expect(result.output).toContain(PROMPT_MARKER);
      expect(fs.existsSync(path.join(agent.getAgentDir(), 'logs', '1_task', '.stdin_prompt'))).toBe(false);
    });
  });

  // ─────────────────────────────────────────────
  // C. 其余产物照常写入（不在抑制范围）
  // ─────────────────────────────────────────────
  describe('C. 其余产物照常写入', () => {
    it('执行轨迹 / 输出不受影响', async () => {
      disablePromptLog(true);
      initTask('KeepTask');
      const agent = new StepWise('KeepAgent');
      (agent as any).executor = new EchoExecutor();

      await agent.execPrompt('普通提示词');

      const taskLogDir = path.join(agent.getAgentDir(), 'logs', '1_task');
      // D 类：执行轨迹与输出
      expect(fs.existsSync(path.join(taskLogDir, 'verbose_output.txt'))).toBe(true);
      expect(fs.existsSync(path.join(taskLogDir, 'output.txt'))).toBe(true);
    });

    it('汇总日志 execute.log 不再写入（其内容含执行命令行）', async () => {
      disablePromptLog(true);
      initTask('NoExecLogTask');
      const agent = new StepWise('NoExecLogAgent');
      (agent as any).executor = new EchoExecutor();

      await agent.execPrompt('普通提示词');

      // execute.log 不存在
      expect(fs.existsSync(path.join(agent.getAgentDir(), 'logs', 'execute.log'))).toBe(false);

      // 整个任务目录里不得再出现框架写入的命令行
      // （注意：verbose_output.txt 记录的是 agent 自己的 stdout——若 agent 在回答里
      //   引用了提示词内容，那部分仍会留在文件里，那是 agent 的输出而非框架的记录）
      const files = listFiles(agent.getTaskDir());
      const contents = files
        .filter(f => fs.statSync(path.join(agent.getTaskDir(), f)).isFile())
        .map(f => fs.readFileSync(path.join(agent.getTaskDir(), f), 'utf-8'))
        .join('\n');

      expect(contents).not.toContain('process.stdin.pipe');
      expect(contents).not.toContain('执行命令:');
    });

    it('开启日志时 execute.log 照常写入且含执行命令', async () => {
      initTask('ExecLogOnTask');
      const agent = new StepWise('ExecLogOnAgent');
      (agent as any).executor = new EchoExecutor();

      await agent.execPrompt('普通提示词');

      const execLogPath = path.join(agent.getAgentDir(), 'logs', 'execute.log');
      expect(fs.existsSync(execLogPath)).toBe(true);
      expect(fs.readFileSync(execLogPath, 'utf-8')).toContain('执行命令:');
    });

    it('shell 步骤自己的 command.sh 与 execution_info.json 不受影响', async () => {
      disablePromptLog(true);
      initTask('ShellKeepTask');
      const agent = new StepWise('ShellKeepAgent');

      const result = await agent.execShell('echo keep-shell');
      expect(result.success).toBe(true);

      const shellDir = path.join(agent.getAgentDir(), 'logs', '1_shell');
      expect(fs.existsSync(path.join(shellDir, 'command.sh'))).toBe(true);
      expect(fs.existsSync(path.join(shellDir, 'execution_info.json'))).toBe(true);
      expect(fs.existsSync(path.join(shellDir, 'output.txt'))).toBe(true);
    });

    it('progress.json 照常落盘，shell 命令原文也照常记录', async () => {
      disablePromptLog(true);
      initTask('ProgressKeepTask');
      const agent = new StepWise('ProgressKeepAgent');

      await agent.execShell('echo keep-progress-command');

      const progress = JSON.parse(
        fs.readFileSync(path.join(agent.getAgentDir(), 'data', 'progress.json'), 'utf-8')
      );
      expect(progress.tasks[0].status).toBe('completed');
      expect(progress.tasks[0].command).toBe('echo keep-progress-command');
    });

    it('schema.json 与 collect / report 产物照常产生', async () => {
      disablePromptLog(true);
      initTask('ProductTask');
      const agent = new StepWise('ProductAgent');

      executorModule.setNextArtifact({ ok: true });
      await agent.execPromptSchema(
        '输出结构化数据',
        { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        'schema_output.json'
      );

      const schemaDir = path.join(agent.getAgentDir(), 'logs', '1_schema');
      expect(fs.existsSync(path.join(schemaDir, 'schema.json'))).toBe(true);

      executorModule.setNextArtifact([{ name: 'item1' }]);
      await agent.execCollectPrompt('收集数据', ARRAY_FORMAT);

      const jsonPath = agent.getCurrentOutputJsonPath();
      expect(fs.existsSync(jsonPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(jsonPath, 'utf-8'))).toHaveLength(1);
    });
  });

  // ─────────────────────────────────────────────
  // D. 边界与可逆性
  // ─────────────────────────────────────────────
  describe('D. 边界与可逆性', () => {
    it('disablePromptLog(false) 可重新开启记录', async () => {
      disablePromptLog(true);
      disablePromptLog(false);
      initTask('ReopenTask');
      const agent = new StepWise('ReopenAgent');
      (agent as any).executor = new EchoExecutor();

      await agent.execPrompt('普通提示词');

      const taskLogDir = path.join(agent.getAgentDir(), 'logs', '1_task');
      expect(fs.existsSync(path.join(taskLogDir, 'prompt.txt'))).toBe(true);
      expect(fs.existsSync(path.join(taskLogDir, 'command.sh'))).toBe(true);
      expect(fs.existsSync(path.join(taskLogDir, 'execution_info.json'))).toBe(true);
    });

    it('_resetState() 后开关复位为「记录」', async () => {
      disablePromptLog(true);
      _resetState();

      initTask('ResetTask');
      const agent = new StepWise('ResetAgent');
      (agent as any).executor = new EchoExecutor();

      await agent.execPrompt('普通提示词');

      expect(fs.existsSync(path.join(agent.getAgentDir(), 'logs', '1_task', 'prompt.txt'))).toBe(true);
    });
  });
});
