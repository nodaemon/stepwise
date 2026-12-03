/**
 * disablePromptLog() 对 debug.log 的抑制测试
 *
 * 背景：debug.log 由 Claude CLI 自己写——框架只把路径通过 `--debug-file` 传过去，
 * CLI 收到就往该路径写调试日志（含完整请求体，也就是提示词原文）。
 * 框架内没有任何地方读这个文件。
 *
 * 因此抑制方式不是「写完再删」，而是**不传这个参数**：
 * 关闭提示词日志 → 框架不向 CLI 传 --debug-file → CLI 不启用 debug 模式 →
 * debug.log（含各前缀变体）根本不会产生，CLI 自己的 ~/.claude/debug/ 也不会写。
 *
 * 本测试覆盖：
 *   1. 关闭时，base 执行器传给 buildArgs 的 debugFile 为 undefined
 *   2. 关闭时，产物目录里没有任何 debug.log（含各前缀变体）
 *   3. 开启时，debugFile 正常传入，debug.log 照常产生
 *   4. ClaudeExecutor 在 debugFile 为 undefined 时不拼 --debug-file 参数
 */
import * as fs from 'fs';
import * as path from 'path';
import { StepWise, initTask, enableDebugMode, disablePromptLog, _resetState } from '../src';
import { BaseExecutor } from '../src/executors/base';
import { ClaudeExecutor } from '../src/executors/claude';

/**
 * 模拟 Claude CLI 行为的桩执行器
 *
 * 真实 CLI 收到 --debug-file <path> 就会往该路径写调试日志。
 * 这里如实复刻该行为：拿到 debugFile 就往那儿写一份含提示词的文件，
 * 于是「框架是否传了这个路径」可直接等价于「磁盘上是否出现 debug.log」。
 */
class DebugLogEchoExecutor extends BaseExecutor {
  readonly agentType = 'claude' as const;

  /** 记录本次执行收到的 debugFile 参数（undefined 表示框架没传） */
  seenDebugFile?: string;

  protected getCommand(): string { return process.execPath; }

  protected buildArgs(
    sessionId: string,
    isResume: boolean,
    debugFile?: string,
    fork?: boolean
  ): string[] {
    this.seenDebugFile = debugFile;

    // 模拟 CLI：收到 --debug-file 就写调试日志（内容含提示词原文）
    if (debugFile) {
      fs.mkdirSync(path.dirname(debugFile), { recursive: true });
      fs.writeFileSync(debugFile, 'DEBUG LOG: 提示词原文 SECRET-PROMPT-MARKER\n', 'utf-8');
    }

    return ['-e', 'process.stdin.pipe(process.stdout) // echo'];
  }

  protected buildProbeArgs(): string[] { return ['-e', 'process.stdin.pipe(process.stdout) // echo']; }
}

/** 递归列出目录下的所有文件（相对路径） */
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

/** 提示词特征串：用于断言提示词确实没有落到 debug.log 里 */
const PROMPT_MARKER = 'DEBUG-LOG-SUPPRESS-MARKER-3f9a';

describe('disablePromptLog：debug.log 一并抑制', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    _resetState();
    tempDir = path.join(__dirname, '.temp_prompt_log_debug_file_test');
    originalCwd = process.cwd();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    fs.mkdirSync(tempDir, { recursive: true });
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    _resetState();
  });

  it('关闭时，框架不再向执行器传 debugFile 路径', async () => {
    disablePromptLog(true);
    initTask('DebugFileOffTask');
    const agent = new StepWise('DebugFileOffAgent');
    const executor = new DebugLogEchoExecutor();
    (agent as any).executor = executor;

    await agent.execPrompt('普通提示词');

    expect(executor.seenDebugFile).toBeUndefined();
  }, 30000);

  it('关闭时，产物目录里不出现任何 debug.log（含各前缀变体）', async () => {
    disablePromptLog(true);
    enableDebugMode(true);   // 触发 self_check_ 前缀变体
    initTask('DebugFileTreeTask');
    const agent = new StepWise('DebugFileTreeAgent');
    (agent as any).executor = new DebugLogEchoExecutor();

    await agent.execPrompt('普通提示词', { postCheckPrompt: '后检查提示词' });

    const files = listFiles(agent.getTaskDir());
    expect(files.filter(f => /debug\.log$/.test(f))).toEqual([]);
  }, 30000);

  it('关闭时，debug 日志的内容特征串在整个任务目录零命中', async () => {
    disablePromptLog(true);
    initTask('DebugFileContentTask');
    const agent = new StepWise('DebugFileContentAgent');
    (agent as any).executor = new DebugLogEchoExecutor();

    await agent.execPrompt(`${PROMPT_MARKER} 请回显`);

    const files = listFiles(agent.getTaskDir());
    const contents = files
      .filter(f => fs.statSync(path.join(agent.getTaskDir(), f)).isFile())
      .map(f => fs.readFileSync(path.join(agent.getTaskDir(), f), 'utf-8'))
      .join('\n');

    // 「DEBUG LOG:」只可能出现在桩执行器写的 debug 日志里，关闭后不得有任何文件含它
    //
    // 注意：提示词特征串本身仍会出现在 output.txt / verbose_output.txt 里——
    // 那是 agent 自己回显的 stdout（桩执行器把 stdin 原样转发），
    // 属于「agent 的输出」，不是框架记录的提示词文件。
    expect(contents).not.toContain('DEBUG LOG:');
  }, 30000);

  it('开启时，debugFile 正常传入，debug.log 照常产生', async () => {
    initTask('DebugFileOnTask');
    const agent = new StepWise('DebugFileOnAgent');
    const executor = new DebugLogEchoExecutor();
    (agent as any).executor = executor;

    await agent.execPrompt('普通提示词');

    const taskLogDir = path.join(agent.getAgentDir(), 'logs', '1_task');
    expect(executor.seenDebugFile).toBe(path.join(taskLogDir, 'debug.log'));
    expect(fs.existsSync(path.join(taskLogDir, 'debug.log'))).toBe(true);
  }, 30000);

  it('ClaudeExecutor：debugFile 为 undefined 时不拼 --debug-file 参数', () => {
    const executor = new ClaudeExecutor();

    // 关闭提示词日志时，框架传的 debugFile 为 undefined
    const argsWithout = (executor as any).buildArgs('11111111-2222-4333-8444-555555555555', false, undefined);
    expect(argsWithout).not.toContain('--debug-file');

    // 开启时照常携带该参数（回归保护：默认值行为不变）
    const argsWith = (executor as any).buildArgs(
      '11111111-2222-4333-8444-555555555555', false, '/tmp/debug.log'
    );
    expect(argsWith).toContain('--debug-file');
    expect(argsWith[argsWith.indexOf('--debug-file') + 1]).toBe('/tmp/debug.log');
  });

  it('可逆：disablePromptLog(false) 后 debug.log 恢复产生', async () => {
    disablePromptLog(true);
    disablePromptLog(false);
    initTask('DebugFileReopenTask');
    const agent = new StepWise('DebugFileReopenAgent');
    const executor = new DebugLogEchoExecutor();
    (agent as any).executor = executor;

    await agent.execPrompt('普通提示词');

    const taskLogDir = path.join(agent.getAgentDir(), 'logs', '1_task');
    expect(fs.existsSync(path.join(taskLogDir, 'debug.log'))).toBe(true);
  }, 30000);
});
