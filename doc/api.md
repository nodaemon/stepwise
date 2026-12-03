# API Reference

This document provides detailed API reference for StepWise.

---

## Table of Contents

- [Global Functions](#global-functions)
  - [initTask](#inittasktaskname-string-resumepath-string-void)
  - [setTaskName](#settasknametaskname-string-void)
  - [setResumePath](#setresumepathpath-string-void)
  - [enableDebugMode](#enabledebugmodeenabled-boolean-void)
  - [setSkipSummarize](#setskipsummarizeskip-boolean-void)
  - [disablePromptLog](#disablepromptlogdisabled-boolean-void)
  - [saveCollectData](#savecollectdatadata-recordstring-any-filename-string-void)
  - [loadCollectData](#loadcollectdatafilename-string-recordstring-any)
  - [setAgentType](#setagenttypetype-agenttype-void)
  - [setAllowRead](#setallowreadpaths-string-void)
  - [setAllowWrite](#setallowwritepaths-string-void)
  - [getTaskDir](#gettaskdir-string)
  - [getReportPath](#getreportpathfilename-string-string)
- [StepWise Class](#stepwise-class)
  - [Constructor](#constructor)
  - [Task Execution Methods](#task-execution-methods)
  - [Summary Methods](#summary-methods)
  - [Helper Methods](#helper-methods)
- [Parallel Processing](#parallel-processing)
  - [forEachParallel](#foreachparallelt-items-t-workerconfigs-workerconfig-handler-promisevoid-options-foreachparalleloptions-promisevoid)
  - [WorkerConfig](#workerconfig)
  - [WorkerContext](#workercontextt)
- [Type Definitions](#type-definitions)

---

## Global Functions

Global functions for configuration and data management.

### initTask(taskName: string, resumePath?: string): void

Initializes a task, combining taskName with an optional resumePath, eliminating the call-order dependency between `setTaskName` and `setResumePath`.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| taskName | string | Task name, recommend using English and underscores |
| resumePath | string (optional) | Resume path (task directory name). When set, runs in resume mode reusing the existing task directory |

**Behavior**

- When resumePath is set: reuses the existing task directory (resume mode — skips completed steps, re-runs interrupted ones)
- When resumePath is omitted: generates a fresh timestamped directory
- Must be called before creating any StepWise instance
- TaskName is registered globally and cannot be duplicated with StepWise names

**Example**

```typescript
import { initTask } from 'stepwise';

// New task
initTask('AnalyzeCodebase');
// Creates directory: stepwise_exec_infos/AnalyzeCodebase_20260307_103000_123/

// Resume from a historical directory (replaces setResumePath + setTaskName)
initTask('AnalyzeCodebase', 'AnalyzeCodebase_20260307_103000_123');
```

---

### setTaskName(taskName: string): void

> **Deprecated**: prefer {@link initTask}.

Sets the task name used to generate the task directory.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| taskName | string | Task name, recommend using English and underscores |

**Behavior**

- Must be called before creating any StepWise instance
- TaskName is registered globally and cannot be duplicated with StepWise names
- Empty taskName will cause an error and exit

**Example**

```typescript
import { setTaskName } from 'stepwise';

setTaskName('AnalyzeCodebase');
// Creates directory: stepwise_exec_infos/AnalyzeCodebase_20260307_103000_123/
```

---

### setResumePath(path: string): void

> **Deprecated**: prefer {@link initTask} (pass resumePath as the 2nd argument).

Sets the recovery path to resume execution from a specified task directory.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| path | string | Task directory name (without full path) |

**Behavior**

- Must be called **before** `setTaskName()` (`setTaskName` reads resumePath to decide whether to generate a new directory); `initTask` handles this ordering internally — prefer `initTask`
- After setting, completed tasks will be skipped
- Interrupted tasks will be re-executed
- If Agent directory not found, will error and exit

**Example**

```typescript
import { setResumePath } from 'stepwise';

// Resume from historical directory
setResumePath('AnalyzeCodebase_20260307_103000_123');
```

---

### enableDebugMode(enabled?: boolean): void

Enables or disables debug mode.

**Parameters**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| enabled | boolean | true | Whether to enable debug mode |

**Debug Mode Behavior**

- Collection prompts add "only collect 1 item" instruction
- Return only the first data item
- Appends a **self-check review** after every successful AI task step (see below)
- Used for quick workflow validation

**Self-Check Review**

With debug mode enabled, every successful `execPrompt` / `execCollectPrompt` /
`execCheckPrompt` / `execReport` / `execPromptSchema` step triggers a review. The
framework opens a **brand-new session** and hands that step's **inputs** to an
independent third-party reviewer, which inspects four dimensions: whether the goal and
approach are clear, whether something needs to be added, whether anything is redundant,
and whether there are logic errors.

There are three review objects, each judged by the same four dimensions:

- the step's prompt (`prompt.txt`)
- the post-check prompt (`post_check_prompt.txt`) and its verdict
  (`post_check_output.txt`) — present when the step set `postCheckPrompt`
- the Skill file the prompt explicitly requires loading (`SKILL.md`) — located by
  matching the name mentioned in the prompt and by `SKILL.md` paths seen in the trace

Alongside the review objects, the reviewer gets these **factual inputs**:

- the step's final output (`output.txt` — the agent's closing message)
- the step's **actual deliverable** (the JSON produced by collect / report / schema
  steps) — for data-producing steps that is where the real data lives; `output.txt`
  alone hides all of it
- the post-check verdict (when `postCheckPrompt` is set)

**The model's own behaviour is out of scope**: malformed tool calls, failed-and-retried
commands, repeated thinking, re-reading the same file, backtracking — those are the
model's behaviour, not a defect of the prompt or the Skill, and never reach the report.
The execution trace `verbose_output.txt` is therefore not a review input either.

Because it runs in a fresh session, the reviewer has no memory of the original
execution and can only judge from those files. The prompt also requires every
conclusion to **quote source text verbatim** — anything it cannot quote is dropped,
which prevents fabrication. Dimensions with no findings are omitted entirely.

**Artifacts**

```
stepwise_exec_infos/<Task>_<ts>/<Agent>_<ts>/
├── logs/
│   ├── 1_collect/                   ← the reviewed step
│   │   ├── prompt.txt               ← evidence
│   │   ├── output.txt               ← evidence
│   │   ├── post_check_prompt.txt    ← the post-check prompt (when configured)
│   │   ├── post_check_output.txt    ← the post-check verdict
│   │   ├── self_check_prompt.txt    ← the reviewer's prompt
│   │   ├── self_check.md            ← the review report (sibling of output.txt)
│   │   ├── self_check_verbose_output.txt
│   │   ├── self_check_command.sh / self_check_execution_info.json
│   │   └── command.sh / execution_info.json / usage.json
```

The report file is always named `self_check.md` and lives **in the step's own
directory** (there is no separate `1_self_check/` directory any more). The reviewer's
own artifacts always carry a `self_check_` prefix, so they never overwrite the step's
`command.sh` / `execution_info.json` / `debug.log` / `verbose_output.txt`.

**Every execution in a step folder gets its own re-runnable script**: the step body
owns the unprefixed `command.sh`, while the post-check, the output-missing retry, the
validation-failed repair and the end-of-session summary carry their own prefixes
(`post_check_command.sh` / `file_missing_command.sh` / `validation_fix_command.sh` /
`summarize_command.sh`) matching their prompt log (`post_check_prompt.txt` ↔
`post_check_command.sh`), so they never overwrite each other.

**`self_check.md` is always created**: with no findings its body is a single line,
`本次执行未发现需要改进的问题。`; if the reviewer never wrote the file, or the review
itself failed, the framework writes a file that states plainly that the review did not
complete — it never claims "no problems found" on the reviewer's behalf.

**Notes**

- A failed self-check never interrupts the main flow; it is only recorded in `execute.log`
- The self-check consumes no task index and never writes `progress.json`, so checkpoint recovery is unaffected
- Its cost is tracked separately as the `selfCheck` type in `performance.txt`
- On checkpoint re-runs the report is overwritten with the latest result, while the reviewer's trace appends to the previous `self_check_verbose_output.txt`
- In debug mode `postCheckPrompt` **really runs** (as it does in production): a failing
  post-check does not abort the step, it is only recorded in `execute.log`, and its
  verdict still lands in `post_check_output.txt`

**Example**

```typescript
import { enableDebugMode } from 'stepwise';

enableDebugMode(true);  // Enable
enableDebugMode(false); // Disable
enableDebugMode();      // Enable (default)
```

---

### setSkipSummarize(skip?: boolean): void

Sets whether to skip summarize (reflection and skill generation).

**Parameters**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| skip | boolean | true | Whether to skip summarize |

**Behavior**

- After setting, no automatic summarize will be executed when sessions end
- Suitable for scenarios where skill files are not needed
- Can be called at any time during task execution

**Example**

```typescript
import { setSkipSummarize } from 'stepwise';

setSkipSummarize(true);  // Skip summarize
setSkipSummarize(false); // Don't skip (default behavior)
setSkipSummarize();      // Skip (default)
```

---

### disablePromptLog(disabled?: boolean): void

Disables writing **prompts, command lines, execution info and the summary log** to
the local disk.

StepWise normally records the exact prompt it sent, the command line it ran, the
resulting execution metadata and a step-by-step summary log — so the workflow can
be debugged and re-run later. When the workflow itself is the product being
shipped, those artifacts are a blueprint of how it was built. This switch turns
off exactly those; every other artifact is written as before.

**Parameters**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| disabled | boolean | true | Whether to disable prompt logging |

**Suppressed artifacts**

| Category | Files |
|---|---|
| Prompts | `prompt.txt`, `post_check_prompt.txt`, `file_missing_prompt.txt`, `validation_fix_prompt.txt`, `summarize_prompt.txt`, `self_check_prompt.txt` |
| Command lines | `command.sh` and every prefixed variant (`post_check_command.sh`, `file_missing_command.sh`, `validation_fix_command.sh`, `summarize_*/command.sh`, `self_check_command.sh`) |
| Execution info | `execution_info.json` and every prefixed variant |
| Summary log | `execute.log` — it carries the executed command line, step start/end and retry records |
| stdin temp file | `.stdin_prompt` — the prompt is delivered to the agent straight from memory instead |
| Debug log | `debug.log` and every prefixed variant — written by the Claude CLI from `--debug-file`, and it carries the full request body (i.e. the prompt itself). With the switch on, the framework stops passing that flag, so the CLI writes neither this file nor its own `~/.claude/debug/` directory |

**Artifacts that are still written — unchanged behaviour**

| Category | Files |
|---|---|
| Traces & output | `verbose_output.txt` (+ prefixed variants), `output.txt`, `post_check_output.txt`, `self_check.md`, `usage.json`, `error.txt`, `error_report.txt` |
| Performance | `performance.json`, `performance.txt` |
| Workflow products | `schema.json`, `collect/**/collect_*.json`, `collect/**/check_result.json`, `report/*.json` |
| Checkpoint state | `data/progress.json` (including the raw shell command) |
| Shell steps | A shell step's own `command.sh` and `execution_info.json` |

**Behavior**

- Execution itself is unchanged: the prompt is still delivered to the agent over
  stdin, the return values are the same, and JSON validation / retry / repair still work.
- **Not retroactive** — files written before the switch was turned on stay on disk.
- `verbose_output.txt` records the agent's **own output** (its reasoning, tool
  calls, results). If the agent quotes the prompt back in its answer, that part is
  still in the file — it is the agent's output, not the framework's prompt record.
- The CLI's own session store (`~/.claude/projects/…`, `~/.mcode/…`) is **not**
  covered — suppressing it would require `--no-session-persistence`, which would
  break checkpoint recovery.
- `debug.log` is suppressed by *not passing* `--debug-file`, not by deleting it
  afterwards: the file is never created, and nothing in the framework reads it,
  so no behaviour changes.

**Example**

```typescript
import { initTask, StepWise, disablePromptLog } from 'stepwise';

disablePromptLog();      // Stop recording prompts / command lines / execution info / summary log / debug log
disablePromptLog(true);  // Same
disablePromptLog(false); // Turn recording back on

initTask('my_task');
const agent = new StepWise('my_agent');
await agent.execPrompt('…');
```

---

### saveCollectData(data: Record<string, any>[], fileName?: string): void

Saves collected data to disk.

**Parameters**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| data | Record<string, any>[] | - | Data array to save |
| fileName | string | 'collect_data.json' | File name or path. Absolute paths are used as-is; relative paths/plain file names are resolved against the current working directory (cwd). |

**Example**

```typescript
import { saveCollectData } from 'stepwise';

// Relative path: resolved against cwd
saveCollectData(result.data, 'my_data.json');

// Absolute path: used as-is
saveCollectData(result.data, '/abs/path/my_data.json');
```

---

### loadCollectData(fileName?: string): Record<string, any>[]

Loads collected data from disk.

**Parameters**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| fileName | string | 'collect_data.json' | File name or path. Absolute paths are used as-is; relative paths/plain file names are resolved against the current working directory (cwd). |

**Returns**

| Type | Description |
|------|-------------|
| Record<string, any>[] | Data array, returns empty array if not exists |

**Example**

```typescript
import { loadCollectData } from 'stepwise';

// Relative path: resolved against cwd
const data = loadCollectData('my_data.json');

// Absolute path: used as-is
const data = loadCollectData('/abs/path/my_data.json');
```

---

### setAgentType(type: AgentType): void

Sets the agent type, determining which agent will execute tasks.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| type | AgentType | Agent type: `'claude'`, `'opencode'`, `'codeagent'`, `'pi'`, or `'mcode'` |

**Behavior**

- Should be called before `setTaskName()`
- All agents within a task use the same agent type
- Defaults to `'claude'` (Claude Code agent)
- `'codeagent'` uses the same command-line arguments and output format as `'claude'`, plus the CodeAgent-only `--skip-safe-check` flag (Claude does not accept it); only the executable name (`codeagent`) differs. CodeAgent's config directory defaults to `~/.cac`; override with the `CODEAGENT3_CONFIG_DIR` environment variable
- `'pi'` uses the Pi agent (`@earendil-works/pi-coding-agent`); plain-text output, no permission flags needed, session auto-detected via `--session-id`. Pi's config directory defaults to `~/.pi/agent`; override with the `PI_CODING_AGENT_DIR` environment variable
- `'mcode'` uses the mcode agent (Minimax Code, `@minimax-ai/code`) via `mcode exec --output-format stream-json`. Run `mcode login` first. **Session IDs are assigned by mcode itself** (`mvs_<hex>`); the framework writes the real ID back to `progress.json`, so checkpoint recovery and crash recovery keep working. **fork is not supported** — `sessionId` + `newSession:true` throws — and a session cannot be reused across directories (worktrees)

**Example**

```typescript
import { setTaskName, setAgentType } from 'stepwise';

// Use OpenCode agent
setAgentType('opencode');
setTaskName('MyTask');

// Or use the CodeAgent agent (same args as claude plus --skip-safe-check, different executable)
setAgentType('codeagent');
setTaskName('MyTask');

// Use the mcode agent (Minimax Code)
setAgentType('mcode');
setTaskName('MyTask');

// Or use the default Claude Code agent
setAgentType('claude'); // Optional, claude is the default
setTaskName('MyTask');
```

---

### setAllowRead(paths: string[]): void

Sets global allowed readable directories. All StepWise instances and all steps are restricted to reading only from these directories.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| paths | string[] | Allowed readable directory paths. Supports relative paths and `~` expansion. |

**Example**

```typescript
import { setTaskName, setAllowRead } from 'stepwise';

setTaskName('MyTask');

// Only allow reading from project source and docs
setAllowRead(['/project/src', '/project/docs', '~/shared/config']);
```

---

### setAllowWrite(paths: string[]): void

Sets global allowed writable directories. All StepWise instances and all steps are restricted to writing only to these directories.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| paths | string[] | Allowed writable directory paths. Supports relative paths and `~` expansion. |

**Example**

```typescript
import { setTaskName, setAllowWrite } from 'stepwise';

setTaskName('MyTask');

// Only allow writing to workspace
setAllowWrite(['/workspace']);
```

---

### getTaskDir(): string

Gets the task directory path (Task level).

**Returns**

| Type | Description |
|------|-------------|
| string | Absolute path of task directory |

**Example**

```typescript
import { getTaskDir } from 'stepwise';

const taskDir = getTaskDir();
console.log('Task directory:', taskDir);
// Output: /path/to/stepwise_exec_infos/MyTask_20260324_120000_123
```

---

### getReportPath(fileName: string): string

Gets the absolute path of a task-level report file.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| fileName | string | Report file name (e.g., `"api_report.json"`) |

**Returns**

| Type | Description |
|------|-------------|
| string | Absolute path of the report file (file may not exist) |

**Behavior**

- Used to get the Task-level report directory path after `forEachParallel` parallel execution, containing merged reports from all agents
- Functionally identical to StepWise instance's `getReportPath` method, but can be used without creating an instance

**Example**

```typescript
import { getReportPath } from 'stepwise';

// Get report file path
const reportPath = getReportPath('api_report.json');
console.log('Report path:', reportPath);
// Output: /path/to/stepwise_exec_infos/MyTask_xxx/report/api_report.json

// Read report content
if (fs.existsSync(reportPath)) {
  const content = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
  console.log('Report data:', content);
}
```

---

## StepWise Class

The main class providing core task orchestration functionality.

### Constructor

```typescript
new StepWise(name: string, defaultCwd?: string, defaultEnv?: string[], workerId?: string)
```

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| name | string | Unique agent name |
| defaultCwd | string | Default working directory (optional), uses process.cwd() if not specified |
| defaultEnv | string[] | Default environment variable array (optional), format: `["KEY=VALUE"]` |
| workerId | string | Worker identifier (optional), used for forEachParallel parallel processing |

**Behavior**

- TaskName must be set before creating StepWise
- Name cannot be duplicated with TaskName or other StepWise names
- Prints startup information on first creation

**Example**

```typescript
import { StepWise, setTaskName } from 'stepwise';

setTaskName('MyTask');

// Basic usage
const agent = new StepWise('MainAgent');

// Specify default working directory
const agent2 = new StepWise('SubAgent', '/path/to/project');

// Specify default working directory and environment variables
const agent3 = new StepWise(
  'DataAgent',
  '/path/to/project',
  ['NODE_ENV=production', 'DEBUG=true']
);

// Full parameters (typically used internally by forEachParallel)
const agent4 = new StepWise(
  'WorkerAgent',
  '/path/to/workspace',
  ['API_KEY=xxx'],
  'worker_1'
);
```

---

### Task Execution Methods

#### execPrompt(prompt: string, options?: ExecOptions): Promise\<ExecutionResult\>

Executes a normal task.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| prompt | string | Prompt content, supports `$variableName` substitution |
| options | ExecOptions | Execution options (optional) |

**ExecOptions**

```typescript
interface ExecOptions {
  cwd?: string;              // Working directory, defaults to current process directory
  newSession?: boolean;      // Whether to use a new session, defaults to false
  sessionId?: string;        // Specify an existing session ID to reuse (forces resume mode); with newSession:true this means fork
  data?: Record<string, any>; // Data for variable substitution
  postCheckPrompt?: string;  // Check prompt to execute after main task completes
  env?: string[];            // Additional environment variables, format: "KEY=VALUE"
  validateOptions?: ValidateOptions; // JSON output validation options
  allowRead?: string[];      // Allowed readable directories, supports relative paths and ~ expansion
  allowWrite?: string[];     // Allowed writable directories, supports relative paths and ~ expansion
}
```

**Variable Substitution**

Use `$variableName` format in prompts, which will be replaced with corresponding values from `options.data`:

```typescript
const prompt = 'Analyze the complexity of this function: $name in $file';
const options = { data: { name: 'getUser', file: 'src/user.ts' } };
// Actual executed prompt:
// Analyze the complexity of this function: getUser in src/user.ts
```

**Output Location**

The output is saved to `output.txt` in the step's log directory (not a JSON file):

```typescript
path.join(agent.getCurrentTaskLogDir(), 'output.txt')
```

`getCurrentOutputJsonPath()` returns an empty string for this method (the artifact is not JSON).

**ExecutionResult**

```typescript
interface ExecutionResult {
  sessionId: string;    // Session ID
  output: string;       // Execution output
  success: boolean;     // Whether successful
  error?: string;       // Error message
  timestamp: number;    // Execution timestamp
  duration: number;     // Execution duration (milliseconds)
  tokenUsage?: TokenUsage; // Token consumption & AI durations (Claude/CodeAgent/mcode only; undefined for Pi/OpenCode)
}
```

**TokenUsage**

```typescript
interface TokenUsage {
  inputTokens: number;         // Input token count
  outputTokens: number;        // Output token count
  cacheCreationTokens: number; // Cache creation token count
  cacheReadTokens: number;     // Cache read token count
  costUsd: number;             // Total cost (USD)
  durationMs: number;          // Total duration, from Claude result.duration_ms (milliseconds)
  durationApiMs: number;       // Pure API duration, from Claude result.duration_api_ms (milliseconds)
}
```

`tokenUsage` is only reported by NDJSON-based executors (Claude/CodeAgent/mcode); it is `undefined` for Pi/OpenCode. When present, it is also exported per step to `logs/<N_task>/usage.json` (structure: `{ taskIndex, sessionId, duration, tokenUsage }`).

**Prompt Delivery**

The prompt is delivered to the agent CLI through **stdin**, never as a command-line argument:

```sh
cat '<abs>/logs/<N_task>/prompt.txt' | claude --dangerously-skip-permissions --verbose --output-format stream-json --session-id <uuid> -p
```

Linux caps a single argv string at 128 KiB (`MAX_ARG_STRLEN`), so a longer prompt passed as an argument makes `spawn` fail with `E2BIG` ("Argument list too long"). A pipe has no such limit.

Prompts are recorded **per prompt type** in the task log directory, so nothing overwrites anything else: the task prompt goes to `prompt.txt`, the post-check to `post_check_prompt.txt`, the end-of-session summary to `summarize_prompt.txt`, and output-validation retries to `file_missing_prompt.txt` / `validation_fix_prompt.txt`. Every execution writes its own re-runnable script under a matching prefix — `command.sh` for the step body, `post_check_command.sh`, `file_missing_command.sh`, `validation_fix_command.sh`, `summarize_command.sh` — so `command.sh` always replays the step itself. At runtime each execution uses its own stdin temporary file (`.stdin_prompt`, or `.<prefix>stdin_prompt` for prefixed executions); it is deleted once the child process exits, leaving no residue behind.

`execution_info.json` records `promptDelivery: "stdin"` and the `promptLogFile` path rather than embedding the prompt in `args`.

**Example**

```typescript
const result = await agent.execPrompt('Analyze project structure');

if (result.success) {
  console.log('Success:', result.output);
}
```

---

#### execCollectPrompt(prompt: string, outputFormat: OutputFormat, options?: ExecOptions): Promise\<CollectResult\>

Executes a collection task, collecting data and saving as JSON file.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| prompt | string | Prompt content, supports variable substitution |
| outputFormat | OutputFormat | Output format definition |
| options | ExecOptions | Execution options (optional) |

**OutputFormat**

```typescript
interface PropertyDef {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description?: string;  // Field description
  required?: boolean;    // Whether required, defaults to true
}

// OutputFormat is a direct mapping of field name to PropertyDef
type OutputFormat = Record<string, PropertyDef>;
```

**Automatic Deduplication**

The first field with `required: true` (or the first field if `required` is not specified) is automatically used for deduplication.

**Output Location**

Output file is automatically generated as `collect_{taskIndex}.json` in the Agent's collect directory.

The absolute path of that file can be obtained via `agent.getCurrentOutputJsonPath()`.

**CollectResult**

```typescript
interface CollectResult extends ExecutionResult {
  data: Record<string, any>[]; // Collected data
}
```

**Example**

```typescript
// First required field is auto-used for deduplication
const result = await agent.execCollectPrompt(
  'Collect all TypeScript interface definitions in the project',
  {
    name: { type: 'string', description: 'Interface name' },
    file: { type: 'string', description: 'File location' },
    properties: { type: 'array', description: 'Property list' },
    description: { type: 'string', description: 'Interface description', required: false }
  }
);

// 'name' is automatically used as the deduplication key (first required field)

console.log(`Collected ${result.data.length} items`);
```

---

#### execCheckPrompt(prompt: string, options?: ExecOptions): Promise\<CheckResult\>

Executes a check task, returning a boolean result (true/false).

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| prompt | string | Check question/prompt, supports variable substitution |
| options | ExecOptions | Execution options (optional) |

**Output Location**

Output file is automatically saved as `check_result.json` in the Agent's check directory.

The absolute path of that file can be obtained via `agent.getCurrentOutputJsonPath()`.

**CheckResult**

```typescript
interface CheckResult extends ExecutionResult {
  result: boolean; // Check result: true or false
}
```

**Example**

```typescript
const result = await agent.execCheckPrompt(
  'Check if the project has proper unit tests'
);

if (result.success && result.result) {
  console.log('Check passed');
}
```

---

#### execReport(prompt: string, outputFormat: OutputFormat, outputFileName: string, options?: ExecOptions): Promise\<CollectResult\>

Executes a report task to generate summary reports.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| prompt | string | Prompt content, supports variable substitution |
| outputFormat | OutputFormat | Output format definition |
| outputFileName | string | Output file name |
| options | ExecOptions | Execution options (optional) |

**Output Location**

Output is saved to TaskName directory's `report/` subdirectory (shared by all agents).

The absolute path of that file can be obtained via `agent.getCurrentOutputJsonPath()`. Note that inside a `forEachParallel` worker the file is actually written to the worker's own `report/` subdirectory, and this method returns that actual on-disk location (different from the task-level path returned by `getReportPath()`).

**Example**

```typescript
await agent.execReport(
  'Generate project API analysis report based on collected data',
  {
    title: { type: 'string', description: 'Report title' },
    summary: { type: 'string', description: 'Summary' },
    recommendations: { type: 'array', description: 'Recommendations' }
  },
  'api_report.json'
);
```

---

#### execPromptSchema(prompt: string, schema: JsonSchemaDef, outputFile: string, options?: ExecOptions): Promise\<SchemaResult\>

Executes a schema-driven task: the AI outputs JSON conforming to a user-defined JSON Schema, supporting arbitrary nesting and recursive tree structures.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| prompt | string | Prompt content, supports variable substitution |
| schema | JsonSchemaDef | Schema definition (see `JsonSchemaDef` type). Top-level `type` can be `object`, `array`, `string`, `number`, or `boolean` |
| outputFile | string | Output file name (saved to the task's `report/` directory, shared by all agents) |
| options | ExecOptions | Execution options (optional) |

**Schema (JsonSchemaDef)**

```typescript
interface JsonSchemaDef {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description?: string;
  /** type === 'object': field definitions, each a JsonSchemaDef (arbitrary nesting) */
  properties?: Record<string, JsonSchemaDef>;
  /** type === 'object': required field names; defaults to all fields required */
  required?: string[];
  /** type === 'array': element structure, itself a JsonSchemaDef (mutually exclusive with prefixItems) */
  items?: JsonSchemaDef;
  /** type === 'array': tuple definition (mutually exclusive with items). Declares each
      element's type by position; components can be any type. Array length must strictly
      equal prefixItems.length. Components cannot be recursive (use an independent
      recursive tree inside a component instead) */
  prefixItems?: JsonSchemaDef[];
  /** Fixed-value constraint (type === 'string' | 'number' | 'boolean' only):
      the output value must strictly equal const */
  const?: string | number | boolean;
  /** type === 'object' only: marks a recursive tree structure */
  recursive?: boolean;
  /** recursive === true only: names of self-referencing array fields (must be array-typed, only type/description allowed) */
  recursiveFields?: string[];
  /** recursive === true only: max recursion depth, default 3, range 1~10 */
  maxDepth?: number;
  /** Top level only: reusable substructure definitions, mapped to standard JSON Schema $defs;
      components may ref each other (self-reference allowed), circular refs rejected at build time */
  defs?: Record<string, JsonSchemaDef>;
  /** JSON Pointer reference (e.g. '#/$defs/Dependency'); a ref node may only carry ref + description */
  ref?: string;
}
```

**Recursive tree structure**: when `recursive: true` is set on an object, list its self-referencing array fields in `recursiveFields`. The framework auto-fills their `items` to self-reference. Nodes beyond `maxDepth` become leaves with empty recursive-field arrays.

**Tuple (prefixItems)**: for `type: 'array'`, use `prefixItems` instead of `items` to define a fixed-length tuple — each element's type is declared by position, and the array length must strictly equal `prefixItems.length`. Components can be any type (including object/array) but cannot themselves be marked `recursive` (use an independent recursive tree inside a component). Mutually exclusive with `items`.

**Fixed value (const)**: primitive fields (string/number/boolean) can carry a `const` constraint; the output value must strictly equal it. Useful for fixed node names or tags.

**Reusable substructures (defs / ref)**: when the same substructure is referenced in many places, define it once under the top-level `defs` (the framework maps it to standard JSON Schema `$defs`) and write `{ ref: '#/$defs/<ComponentName>' }` at each reference site (mapped to `$ref`). In the prompt the component body is rendered once while reference sites keep a `$ref` marker for the model to look up and expand — for a 10-field component referenced 10 times this measures roughly 10000 → 700 tokens (-93%). A component referencing itself, `items: { ref: '#/$defs/TreeNode' }`, is an unbounded-depth recursive tree and can replace the `recursive`/`maxDepth` layer-by-layer expansion. Validation is performed natively by AJV 8, and error paths still point at the real expanded location (e.g. `/wbs/0/id`).

**defs / ref boundary rules** (all checked at build time, before the prompt is ever sent):

- A `ref` node may only carry `ref` + `description` (`type` and `$ref` are AND semantics in AJV and must not be mixed)
- `ref` must point at a component defined in the top-level `defs`; components themselves may not define `defs`
- Circular references between components throw with the reference chain (`A -> B -> A`); a component referencing itself is allowed
- `recursive` and `ref`/`defs` cannot be mixed on the same schema node — use a self-referencing `defs` component instead
- `defs` on nested levels is ignored with a `console.warn` (only the top-level schema's `defs` takes effect)

> Deduplicated rendering (internal function `expandRefs`) and build-time validation (internal function `validateRefsAndDefs`) run automatically when `execPromptSchema` is called. They are **not exported from the `stepwise` package** and are deliberately absent from the "Exported schema utilities" list below; users never call them.

**Output Location**: saved to the TaskName directory's `report/` subdirectory (shared by all agents), file named `outputFile`.

The absolute path of that file can be obtained via `agent.getCurrentOutputJsonPath()`. Note that inside a `forEachParallel` worker the file is actually written to the worker's own `report/` subdirectory, and this method returns that actual on-disk location (different from the task-level path returned by `getReportPath()`).

**SchemaResult**

```typescript
interface SchemaResult extends ExecutionResult {
  data: unknown; // type determined by schema.type: object→single object, array→array, scalar→primitive
}
```

**Example (basic)**

```typescript
const result = await agent.execPromptSchema(
  'Generate a project overview as a single object',
  {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Project name' },
      version: { type: 'string', description: 'Version' },
      dependencies: { type: 'array', items: { type: 'string', description: 'Dependency name' } }
    }
  },
  'project_overview.json'
);
// result.data is the generated object
```

**Example (recursive tree)**

```typescript
const result = await agent.execPromptSchema(
  'Generate the directory tree of this project',
  {
    type: 'object',
    recursive: true,
    recursiveFields: ['children'],
    maxDepth: 5,
    properties: {
      name: { type: 'string', description: 'File or directory name' },
      type: { type: 'string', description: "'file' or 'directory'" },
      children: { type: 'array', description: 'Sub-entries (recursively defined)' }
    }
  },
  'dir_tree.json'
);
// result.data is the tree root; nodes deeper than maxDepth have empty children arrays
```

**Example (tuple + fixed values: tree with a fixed skeleton)**

```typescript
// recursive tree node under 2/3
const treeNode: JsonSchemaDef = {
  type: 'object',
  recursive: true,
  recursiveFields: ['children'],
  maxDepth: 3,
  properties: {
    name: { type: 'string' },
    children: { type: 'array' }
  }
};

const result = await agent.execPromptSchema(
  'Generate a tree with a fixed skeleton: root node named "1", exactly two children "2" and "3", expanded recursively below',
  {
    type: 'object',
    properties: {
      name: { type: 'string', const: '1' },          // fixed to "1"
      children: {
        type: 'array',
        prefixItems: [                               // exactly two children
          {
            type: 'object',
            properties: {
              name: { type: 'string', const: '2' },
              children: { type: 'array', items: treeNode }   // independent recursive tree
            }
          },
          {
            type: 'object',
            properties: {
              name: { type: 'string', const: '3' },
              children: { type: 'array', items: treeNode }
            }
          }
        ]
      }
    }
  },
  'fixed_tree.json'
);
```

**Example (defs reuse + self-referencing recursive tree)**

```typescript
const result = await agent.execPromptSchema(
  'Generate the WBS tree and the risk tree',
  {
    type: 'object',
    description: 'Project analysis',
    defs: {
      TreeNode: {
        type: 'object',
        description: 'Tree node',
        properties: {
          id: { type: 'string', description: 'Node id' },
          children: { type: 'array', description: 'Child nodes', items: { ref: '#/$defs/TreeNode' } }
        }
      }
    },
    properties: {
      wbs: { type: 'array', description: 'Work tree', items: { ref: '#/$defs/TreeNode' } },
      riskTree: { ref: '#/$defs/TreeNode', description: 'Risk tree' }
    }
  },
  'wbs.json'
);
// The TreeNode body appears only once in the prompt; wbs / riskTree are $ref markers
// Validation error paths point at the expanded location, e.g. /wbs/0/id
```

**Exported schema utilities** (from `stepwise`):

```typescript
// Schema construction & inspection
buildJsonSchema(format: OutputFormat): JsonSchema
getFirstRequiredField(format: OutputFormat): string | null
getRequiredFields(format: OutputFormat): string[]
checkDuplicateKeys(...): ...
validateAgainstSchema(...): ...
formatValidationErrors(errors: SchemaValidationError[]): string

// Recursive schema validation & conversion
convertToAjvSchema(schema: JsonSchemaDef): JsonSchema
unrollRecursiveSchema(schema: JsonSchemaDef): JsonSchema
validateRecursiveSchema(schema: JsonSchemaDef): void
validateJsonBySchema(...): ...
buildSchemaFixPrompt(...): string
generateSchemaExample(schema: JsonSchemaDef, currentDepth?: number): unknown
```

---

#### execShell(command: string, options?: ShellOptions): Promise\<ShellResult\>

Executes a Shell command for running system commands or scripts.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| command | string | Shell command content |
| options | ShellOptions | Shell execution options (optional) |

**ShellOptions**

```typescript
interface ShellOptions {
  cwd?: string;        // Working directory, uses process.cwd() if not specified
  timeout?: number;    // Timeout in milliseconds, default 5 minutes (300000ms)
  env?: string[];      // Environment variables, format "KEY=VALUE", merged with process.env
}
```

**ShellResult**

```typescript
interface ShellResult {
  stdout: string;    // Standard output
  stderr: string;    // Standard error output
  exitCode: number;  // Exit code, 0 means success
  success: boolean;  // Whether successful (exitCode === 0)
  duration: number;  // Execution duration (milliseconds)
  taskIndex: number; // Task index
}
```

**Output Location**

Standard output is saved to `output.txt` and standard error to `error.txt` in the step's log directory (neither is a JSON file):

```typescript
path.join(agent.getCurrentTaskLogDir(), 'output.txt')
```

`getCurrentOutputJsonPath()` returns an empty string for this method (the artifact is not JSON).

**Behavior**

- Command execution process is logged
- Supports resume: already executed commands will be skipped
- Command will be forcefully terminated after timeout

**Example**

```typescript
// Basic usage
const result = await agent.execShell('npm run build');
console.log('Success:', result.success);
console.log('Output:', result.stdout);

// With options
const result = await agent.execShell('npm test', {
  timeout: 60000,     // Timeout 60 seconds
  cwd: './project'    // Specify working directory
});

// Using environment variables
const result = await agent.execShell('npm run deploy', {
  env: ['NODE_ENV=production']
});
```

---

### Summary Methods

#### summarize(options?: SummarizeOptions): Promise\<SummarizeResult\>

Summarizes the current session's experience and generates skill files.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| options | SummarizeOptions | Summary options (optional) |

**SummarizeOptions**

```typescript
interface SummarizeOptions {
  cwd?: string;          // Working directory, defaults to current process directory
  customPrompt?: string; // Custom prompt to override default summary prompt
  env?: string[];        // Additional environment variables, format: "KEY=VALUE"
}
```

**Behavior**

- Uses the current session ID to review all work done
- Only creates SKILL.md files when truly valuable experience is found
- **Quality over quantity**: If nothing worth summarizing, simply completes without creating files
- Generates SKILL.md files in `.claude/skills/` directory
- Logs are written to the last task's directory of the session (for auto-summary) or a separate directory (for manual summary)
- Does not increment task index

**Auto-Summary**

When `newSession: true` is passed to any execution method, the previous session is automatically summarized before creating the new session.

**Output Location**

Skill files are saved to: `{cwd}/.claude/skills/{skill_name}/SKILL.md`

Skill files are not JSON, so `getCurrentOutputJsonPath()` returns an empty string for this method; the list of skill files is available via `result.skillFiles`.

**SKILL.md File Format**

```markdown
# [Skill Name]

## Description
[One-line description of the problem this skill solves]

## Use Cases
- Case 1: [Description]
- Case 2: [Description]

## Steps
1. [First step]
2. [Second step]
3. ...
```

**SummarizeResult**

```typescript
interface SummarizeResult extends ExecutionResult {
  skillFiles: string[]; // List of generated SKILL.md file paths
}
```

**Example**

```typescript
// Manual summary at the end
const result = await agent.summarize();
console.log('Generated skill files:', result.skillFiles);

// With custom prompt
const result = await agent.summarize({
  customPrompt: 'Focus on error handling patterns only'
});
```

**Auto-Summary Example**

```typescript
const agent = new StepWise('MainAgent');

await agent.execPrompt('Task 1');                    // Session A
await agent.execPrompt('Task 2');                    // Reuse Session A
await agent.execPrompt('Task 3', {newSession: true}); // Summarize A → Create Session B
await agent.execPrompt('Task 4');                    // Reuse Session B

// Final summary for Session B
await agent.summarize();
```

---

### Helper Methods

#### getAgentDir(): string

Gets the current agent directory path.

**Returns**

| Type | Description |
|------|-------------|
| string | Absolute path of agent directory |

---

#### getTaskDir(): string

Gets the current task directory path (TaskName directory).

**Returns**

| Type | Description |
|------|-------------|
| string | Absolute path of task directory |

---

#### getReportPath(fileName: string): string

Gets the absolute path of a report file.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| fileName | string | Report file name (e.g., `"api_report.json"`) |

**Returns**

| Type | Description |
|------|-------------|
| string | Absolute path of the report file (file may not exist) |

**Example**

```typescript
// Generate report
await agent.execReport(
  'Analyze all API endpoints in the project',
  format,
  'api_report.json'
);

// Get report file path
const reportPath = agent.getReportPath('api_report.json');
console.log('Report path:', reportPath);
// Output: /path/to/stepwise_exec_infos/TaskName_xxx/report/api_report.json

// Read report content
if (fs.existsSync(reportPath)) {
  const content = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
  console.log('Data:', content);
}
```

---

#### getTaskCounter(): number

Gets the current task count.

**Returns**

| Type | Description |
|------|-------------|
| number | Number of executed tasks |

---

#### getCurrentSessionId(): string

Gets the current session ID being used for task execution.

**Returns**

| Type | Description |
|------|-------------|
| string | Current session ID, empty string if not yet initialized |

---

#### getCurrentTaskLogDir(): string

Gets the absolute path of the current step's **log directory**.

**Returns**

| Type | Description |
|------|-------------|
| string | Absolute path of the current step's log directory (`logs/<index>_<type>/`), empty string if no step has run yet |

**Notes**

- This directory holds the current step's **process artifacts**: `prompt.txt`, `command.sh`, `execution_info.json`, `verbose_output.txt`, `usage.json`, `post_check_output.txt`, `self_check.md`, and so on.
- The step's **deliverable** (e.g. a collect JSON file, a report file) is **not** in this directory — use [`getCurrentOutputJsonPath()`](#getcurrentoutputjsonpath-string) for that.
- "Current step" = the most recently invoked execution method, **including** steps that were skipped (not actually executed) in resume mode.
- `summarize` uses its own directory `logs/summarize_<timestamp>/`.

**Example**

```typescript
const logDir = agent.getCurrentTaskLogDir();
// /path/to/stepwise_exec_infos/TaskName_xxx/Agent1_xxx/logs/1_task

const promptFile = path.join(logDir, 'prompt.txt');
const reproScript = path.join(logDir, 'command.sh');
```

---

#### getCurrentOutputJsonPath(): string

Gets the absolute path of the current step's **JSON artifact file**.

**Returns**

| Type | Description |
|------|-------------|
| string | Absolute path of the current step's JSON artifact file; empty string when the current step's artifact is not a JSON file |

**Supported steps**

| Execution method | Artifact location |
|------------------|-------------------|
| `execCollectPrompt` | `<agentDir>/collect/<index>_collect/collect_<index>.json` |
| `execCheckPrompt` | `<agentDir>/collect/<index>_check/check_result.json` |
| `execReport` | `<reportDir>/<fileName>` |
| `execPromptSchema` | `<reportDir>/<fileName>` |

**Unsupported steps** (always return an empty string)

| Execution method | Artifact | How to locate it |
|------------------|----------|------------------|
| `execPrompt` | `output.txt` | `path.join(agent.getCurrentTaskLogDir(), 'output.txt')` |
| `execShell` | `output.txt` | `path.join(agent.getCurrentTaskLogDir(), 'output.txt')` |
| `summarize` | skill files | `result.skillFiles` |

**Behavior**

- "Current step" = the most recently invoked execution method, **including** steps that were skipped (not actually executed) in resume mode.
- Returns an empty string if no step has run yet.
- Steps whose artifact is not a JSON file **clear** this value, so it never keeps a stale path from a previous JSON step.
- Inside a `forEachParallel` worker, `execReport` / `execPromptSchema` write into the worker's own `report/` subdirectory, and this method returns that **actual on-disk location**; `getReportPath()` still returns the task-level `report/` directory, which is a different path.
- The returned value is a **derived path** — the file is not guaranteed to exist (a failed step may have produced nothing), so check with `fs.existsSync()` yourself.

**Example**

```typescript
// collect step
await agent.execCollectPrompt(
  'Collect all TypeScript interface definitions in the project',
  { name: { type: 'string', description: 'Interface name' } }
);

// Absolute path of the JSON file this step delivered
const jsonPath = agent.getCurrentOutputJsonPath();
// /path/to/stepwise_exec_infos/TaskName_xxx/Agent1_xxx/collect/1_collect/collect_1.json

if (fs.existsSync(jsonPath)) {
  const data = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
  console.log('Collected data:', data);
}
```

---

## Parallel Processing

Interfaces for parallel processing of multiple tasks.

### forEachParallel\<T\>(items: T[], workerConfigs: WorkerConfig[], handler: (ctx: WorkerContext\<T\>) => Promise\<void\>, options?: ForEachParallelOptions): Promise\<void\>

Processes array elements in parallel, automatically creating git worktrees for isolation.

**Parameters**

| Parameter | Type | Description |
|-----------|------|-------------|
| items | T[] | Array to process |
| workerConfigs | WorkerConfig[] | Worker configuration array |
| handler | (ctx: WorkerContext\<T\>) => Promise\<void\> | Handler function |
| options | ForEachParallelOptions | Parallel processing options, see ForEachParallelOptions section for details |

**Behavior**

- Automatically creates git worktree for each Worker
- Automatically binds worker identifier
- Automatically handles Resume logic
- **Unconditionally** consolidates all Workers' reports after the task: arrays from each Worker's `report/*.json` are merged by filename into `{TaskName directory}/report/` (this always runs, regardless of `skipBranchMerge`)
- By default runs a deterministic finalization script: for each Worker, `git add -A` + `git commit --allow-empty` (with the `stepwise@local` identity injected) inside the worktree to commit to its own branch, then `git worktree remove` deletes the worktree while **the branch is kept**
- **No change is ever merged into the main branch** (to avoid an AI merge deleting code by mistake); on completion it prints the branch list and suggests integrating manually with `git merge <branch>` / `git branch -d <branch>`
- Finalization is a fixed script that does not depend on the AI; a failure on a single Worker is recorded but never aborts the rest

**Example**

```typescript
import { setTaskName, forEachParallel, WorkerConfig } from 'stepwise';

setTaskName("my_task");

const workerConfigs: WorkerConfig[] = [
  { branchName: "Agent1" },
  { branchName: "Agent2" },
];

await forEachParallel(items, workerConfigs, async (ctx) => {
  // ctx.stepWise executes tasks in ctx.workspacePath by default
  // To use a different directory, manually specify cwd
  await ctx.stepWise.execPrompt("Process task", {
    data: ctx.item,
  });
});
```

**Using Environment Variable Configuration**

```typescript
const workerConfigs: WorkerConfig[] = [
  { branchName: "Agent1", env: ["API_KEY=xxx", "NODE_ENV=test"] },
  { branchName: "Agent2", env: ["API_KEY=yyy", "NODE_ENV=production"] },
];

await forEachParallel(items, workerConfigs, async (ctx) => {
  // Each Worker executes tasks with their configured environment variables
  await ctx.stepWise.execPrompt("Call API to process task", {
    data: ctx.item,
  });
});
```

---

### ForEachParallelOptions

Parallel processing options.

```typescript
interface ForEachParallelOptions {
  /**
   * When existing worktrees are found, automatically execute cleanup without user confirmation
   * - true: Skip user confirmation and proceed with cleanup directly
   * - false or undefined: Prompt user for confirmation (default behavior)
   * @default false
   */
  autoConfirmCleanup?: boolean;
  /**
   * Working directory, pointing to a git repository root directory.
   * forEachParallel will create worktrees in this repository for parallel execution.
   * @default process.cwd()
   */
  cwd?: string;
  /**
   * Whether to skip the finalization script (preserveWorkerBranches). The option name is a
   * historical leftover: the framework never merges changes into the main branch — this switch
   * actually controls the whole "commit changes + delete worktree" finalization stage.
   * - true: Skip finalization — worktree changes are not committed and the worktree directory is
   *   not removed; branches may not contain the latest changes
   * - false or undefined: Run finalization (default) — commit each worktree's changes to its own
   *   branch, keep the branch, remove the worktree; nothing is merged into the main branch
   * Note: regardless of this switch, Worker reports are always consolidated into {TaskName directory}/report/
   * @default false
   */
  skipBranchMerge?: boolean;
}
```

**Example with autoConfirmCleanup**

```typescript
// Default behavior (requires user confirmation)
await forEachParallel(items, workerConfigs, handler);

// Auto-confirm cleanup (no user interaction needed)
await forEachParallel(items, workerConfigs, handler, { autoConfirmCleanup: true });

// Use in CI/CD environment
await forEachParallel(items, workerConfigs, handler, {
  autoConfirmCleanup: process.env.CI === 'true'
});
```

**Example with cwd**

```typescript
// Specify a different git repo as working directory
await forEachParallel(items, workerConfigs, handler, {
  cwd: '/path/to/other-repo'
});
```

---

### WorkerConfig

Worker configuration, defining branch name and environment variables for each worker.

```typescript
interface WorkerConfig {
  /** Branch name, used to create git worktree and as worker identifier */
  branchName: string;
  /** Environment variable array, format: "KEY=VALUE" */
  env?: string[];
}
```

---

### WorkerContext\<T\>

Worker context, all information provided by the framework to the handler function.

```typescript
interface WorkerContext<T> {
  /** Current element being processed */
  item: T;
  /** Index of element in array */
  index: number;
  /** Current worker configuration */
  workerConfig: WorkerConfig;
  /** Workspace path (git worktree directory) */
  workspacePath: string;
  /** Created StepWise instance, name is index, automatically bound to workerId */
  stepWise: StepWise;
}
```

---

## Type Definitions

### AgentType

Agent type.

```typescript
type AgentType = 'claude' | 'opencode' | 'codeagent' | 'pi' | 'mcode';
```

- `'claude'`: Use Claude Code agent (default)
- `'opencode'`: Use OpenCode agent
- `'codeagent'`: Use CodeAgent agent (same command-line args as claude plus the CodeAgent-only `--skip-safe-check` flag)
- `'pi'`: Use Pi agent (`@earendil-works/pi-coding-agent`; plain-text output, no permission flags, session auto-detected via `--session-id`)
- `'mcode'`: Use mcode agent (`@minimax-ai/code`; headless `mcode exec --output-format stream-json`; session IDs are assigned by mcode, and fork / cross-directory resume are not supported)

---

### ExecOptions

Execution options.

```typescript
interface ExecOptions {
  cwd?: string;              // Working directory
  newSession?: boolean;      // Whether to use a new session (default: false)
  sessionId?: string;        // Specify an existing session ID to reuse (forces resume mode); with newSession:true this means fork
  data?: Record<string, any>; // Data for variable substitution
  postCheckPrompt?: string;  // Check prompt to execute after main task completes
  env?: string[];            // Additional environment variables, format: "KEY=VALUE"
  validateOptions?: ValidateOptions; // JSON output validation options
  allowRead?: string[];      // Allowed readable directories, supports relative paths and ~ expansion
  allowWrite?: string[];     // Allowed writable directories, supports relative paths and ~ expansion
}
```

**Session ID**

`sessionId` lets you explicitly reuse a known session ID instead of the framework generating one or reusing the previous task's ID. This is useful when resuming a session across StepWise instances or processes.

- When specified, the agent runs in resume mode (`--resume <sessionId>`) — treated as resuming an existing session
- When specified together with `newSession: true`, this is **fork semantics**: a new session is derived from the given sessionId (the original is preserved, the new one runs independently). Under the hood this uses `--resume <sessionId> --fork-session` (Claude/CodeAgent), `--session <sessionId> --fork` (OpenCode), or `--fork <sessionId> --session-id <new-id>` (Pi, pre-assigning the derived ID)
- Cannot be an empty string
- When not specified, behavior is unchanged (reuse previous session or generate a new one per `newSession`)

> **sessionId after fork**: fork derives a brand-new session ID. On success, the derived new ID is recorded in `progress.json` and `currentSessionId` (not the original sessionId).

> **Resuming a fork after interruption**: while a fork runs, the derived new ID is written to `progress.json` as soon as it appears in the child process output (the `system/init` block). So even if the fork step is interrupted, `setResumePath` resumes with the derived ID (`--resume <derived-id>`) instead of deriving again. When the resume hits the step's `in_progress` record, the historical derived ID takes precedence over any `sessionId`+`newSession` passed again.
>
> **Self-healing on a missing session**: when the CLI explicitly reports that it cannot find the session (e.g. `No conversation found with session ID: <id>`) and that session belongs to **the step itself**, the framework switches the next retry to "create the session with the same session id" instead of resuming. Typical case: the step's first execution failed (e.g. the CLI was not logged in) so the session was never created; a later resume then always fails with "session not found" — after self-healing the workflow can continue. Steps that continue a previous step's session, and caller-specified external sessions, do not self-heal: there a missing session means real context was lost, so it still fails.
>
> A companion behavior: **a fork is only synthesized on resume when the caller explicitly passed `sessionId`**. A step that only passed `newSession: true` is resumed as an ordinary continuation (the restored session id is the step's own session, and the source does not exist, so there is nothing to derive from) — otherwise backends without fork support (e.g. mcode) would fail outright and never reach the self-healing path above.
>
> **OpenCode limitation**: OpenCode's derived ID is only obtainable after execution completes (via `session list`), not mid-execution. So an interrupted OpenCode fork step will re-derive a new ID on resume (it cannot continue the original derived branch). Claude/CodeAgent are unaffected. Additionally, OpenCode only attaches `--session`/`--fork` in resume mode and when the sessionId has the `ses_` prefix; in non-resume mode no `--session` is attached (opencode creates a new session), and a non-`ses_` sessionId causes `--fork` to be silently ignored with a warning (no fork occurs).

> **OpenCode permissions**: OpenCode's `run` command is always invoked with `--auto` (auto-approve permissions that are not explicitly denied), so no permission confirmation is needed in unattended runs. Permissions you explicitly deny in `opencode.json` are still enforced. The `--auto` flag belongs to the `run` subcommand only — `opencode session list` does not accept it and is therefore invoked without it.

> **mcode does not support fork**: mcode assigns its own session IDs (`mvs_<hex>`; callers cannot supply one) and provides no way to derive a new session from an existing one, so `sessionId` + `newSession: true` **throws** under mcode instead of silently degrading. mcode also strictly validates that a session's `workspaceDir` matches `--cwd`, so a session cannot be reused across directories (worktrees) either.

**File Access Restriction**

`allowRead` and `allowWrite` restrict the AI agent's file access scope via prompt constraints.

- Not set (default): no restriction
- Set: agent can only access the specified directories

**Merge Rules**: Global-level (set via `setAllowRead()` / `setAllowWrite()`) and step-level (set via `ExecOptions`) are merged per-dimension:
- Step-level specified → overrides global
- Step-level not set → inherits global

**Path Normalization**: Supports relative paths (resolved against cwd), `~` (expanded to home directory), `..` and `./` (auto-resolved). Duplicates are removed.

**Usage Example**

```typescript
import { setTaskName, setAllowWrite, StepWise } from 'stepwise';

setTaskName('MyTask');

// Global: all agents can only write to workspace
setAllowWrite(['/path/to/workspace']);

// Step-level: override global allowWrite for this step
await stepWise.execPrompt(prompt, {
  allowWrite: ['/path/to/workspace/src']
});
```

---

### ValidateOptions

JSON output validation options.

```typescript
interface ValidateOptions {
  enabled?: boolean;   // Whether to enable validation, default true
  maxRetries?: number; // Maximum retry count, default 3
  retryOnFileMissing?: boolean; // Whether to trigger retry when the output file is missing, default true
}
```

---

### OutputFormat

Output format definition.

```typescript
// OutputFormat is a direct mapping of field name to PropertyDef
type OutputFormat = Record<string, PropertyDef>;
```

---

### PropertyDef

Property definition for output fields.

```typescript
interface PropertyDef {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description?: string;  // Field description (optional)
  required?: boolean;    // Whether required, defaults to true
  /** Reusable substructure definitions (same semantics as JsonSchemaDef.defs) */
  defs?: Record<string, PropertyDef>;
  /** JSON Pointer reference (e.g. '#/$defs/Dependency'), same semantics as JsonSchemaDef.ref */
  ref?: string;
}
```

**Key Features:**

- `required` defaults to `true` if not specified
- The first required field is automatically used for deduplication
- JSON Schema is automatically generated for AI guidance
- `OutputFormat` is flat and has no top-level container slot: `defs` is attached to any field, and the framework merges it into the generated `$defs` (on a duplicate name the later one wins with a `console.warn`)
- A `defs` component carried by an `array` field is wrapped as "array element" semantics, i.e. `{ type: 'array', items: ... }`, so that a property-level `$ref` resolves directly against array data

---

### ExecutionResult

Execution result.

```typescript
interface ExecutionResult {
  sessionId: string;    // Session ID
  output: string;       // Execution output
  success: boolean;     // Whether successful
  error?: string;       // Error message
  timestamp: number;    // Execution timestamp
  duration: number;     // Execution duration (milliseconds)
  tokenUsage?: TokenUsage; // Token consumption & AI durations (Claude/CodeAgent/mcode only; undefined for Pi/OpenCode)
}
```

---

### TokenUsage

Token consumption and AI durations. Only reported by NDJSON-based executors (Claude/CodeAgent); `undefined` for Pi/OpenCode. When present, it is also exported per step to `logs/<N_task>/usage.json` (structure: `{ taskIndex, sessionId, duration, tokenUsage }`).

```typescript
interface TokenUsage {
  inputTokens: number;         // Input token count
  outputTokens: number;        // Output token count
  cacheCreationTokens: number; // Cache creation token count
  cacheReadTokens: number;     // Cache read token count
  costUsd: number;             // Total cost (USD)
  durationMs: number;          // Total duration, from Claude result.duration_ms (milliseconds)
  durationApiMs: number;       // Pure API duration, from Claude result.duration_api_ms (milliseconds)
}
```

---

### CollectResult

Collection task result.

```typescript
interface CollectResult extends ExecutionResult {
  data: Record<string, any>[]; // Collected data
}
```

---

### CheckResult

Check task result.

```typescript
interface CheckResult extends ExecutionResult {
  result: boolean; // Check result: true or false
}
```

---

### ShellOptions

Shell execution options.

```typescript
interface ShellOptions {
  cwd?: string;        // Working directory
  timeout?: number;    // Timeout (milliseconds), default 300000
  env?: string[];      // Environment variables, format "KEY=VALUE"
}
```

---

### ShellResult

Shell execution result.

```typescript
interface ShellResult {
  stdout: string;    // Standard output
  stderr: string;    // Standard error output
  exitCode: number;  // Exit code, 0 means success
  success: boolean;  // Whether successful
  duration: number;  // Execution duration (milliseconds)
  taskIndex: number; // Task index
}
```

---

### TaskStatus

Task status.

```typescript
interface TaskStatus {
  taskIndex: number;       // Task index
  taskName: string;        // Task name
  sessionId: string;       // Session ID
  status: TaskStatusType;  // Status
  timestamp: number;       // Timestamp
  taskType: TaskType;      // Task type
  outputFileName?: string; // Output file name (collection tasks only)
  checkResult?: boolean;   // Check task result (check tasks only)
  command?: string;        // Shell command content (shell tasks only)
}
```

---

### TaskStatusType

Task status type.

```typescript
type TaskStatusType = 'pending' | 'in_progress' | 'completed';
```

---

### TaskType

Task type.

```typescript
type TaskType = 'task' | 'collect' | 'process' | 'process_collect' | 'report' | 'check' | 'summarize' | 'shell' | 'schema';
```

---

### SummarizeOptions

Summary options.

```typescript
interface SummarizeOptions {
  cwd?: string;          // Working directory
  customPrompt?: string; // Custom prompt
  env?: string[];        // Additional environment variables, format: "KEY=VALUE"
}
```

---

### SummarizeResult

Summary result.

```typescript
interface SummarizeResult extends ExecutionResult {
  skillFiles: string[]; // List of generated SKILL.md file paths
}
```

---

### ValidationResult

Validation result. This is now an alias for `SchemaValidationResult`.

```typescript
type ValidationResult<T = unknown> = SchemaValidationResult<T>;
```

See `SchemaValidationResult` for details.

---

### SchemaValidationError

Schema validation error details, directly mapping AJV ErrorObject to preserve complete original information.

```typescript
interface SchemaValidationError {
  /** AJV instance path, e.g. "/0/name" */
  path: string;
  /** AJV original error message (English) */
  message: string;
  /** AJV error keyword, e.g. 'required', 'type', 'additionalProperties' */
  keyword: string;
  /** AJV error parameters */
  params: Record<string, unknown>;
  /** Actual data value */
  data: unknown;
}
```

**Key Features:**

- `path`: AJV instance path format (e.g. `/0/name`), preserving original structure
- `message`: Original AJV error message in English, more precise for AI understanding
- `keyword`: Identifies the error type (useful for programmatic handling)
- `params`: AJV error parameters containing additional context
- `data`: The actual invalid value at the error location

---

### SchemaValidationResult

Schema validation result.

```typescript
interface SchemaValidationResult<T> {
  valid: boolean;                  // Whether valid
  errors: SchemaValidationError[]; // Error list
  data?: T;                        // Parsed data (when validation succeeds)
}
```

---

## Directory Structure

```
stepwise_exec_infos/
└── {task-name}_{timestamp1}/              # TaskName directory
    ├── report/                             # Report output (execReport)
    ├── logs/                               # Task-level logs
    │   ├── performance.json                # Performance stats (auto-written when a step runs ≥3s)
    │   └── performance.txt                 # Human-readable performance report
    │                                        #   (each step shows total / task / retry-wait durations)
    ├── {agent-name}_{timestamp2}/          # StepWise Agent directory
    │   ├── data/                           # Execution state
    │   │   └── progress.json
    │   ├── logs/                           # Execution logs
    │   │   ├── 1_task/
    │   │   │   ├── prompt.txt              # Task prompt (what was actually sent)
    │       │   │   │   ├── command.sh              # Reproduction script (POSIX shell, directly executable)
    │   │   │   ├── output.txt              # Standard output summary
    │   │   │   ├── verbose_output.txt      # Detailed output (AI thinking, tool calls, etc.) ★Key debug file
    │   │   │   ├── debug.log               # Debug log
    │   │   │   ├── post_check_prompt.txt   # Post-check prompt (if any)
    │   │   │   ├── execution_info.json     # Execution info
    │   │   │   └── usage.json              # Token usage & AI durations (Claude/CodeAgent/mcode, written when available)
    │   │   ├── 2_collect/
    │   │   │   ├── ... (same as above)
    │   │   └── execute.log                 # Execution summary log
    │   └── collect/                        # Collected data
    │       ├── 2_collect/
    │       └── 3_check/
    └── ...
```

**verbose_output.txt Description**:
- Records AI's complete thinking process, tool calls, return results, and other detailed information
- The most critical file for analyzing execution process and debugging issues
- When postCheckPrompt exists, the post-check output is appended at the end (with a separator)
- Each output block is prefixed with a real-time timestamp on its first line, in the form `[YYYY-MM-DD HH:mm:ss.SSS]`, marking when the child process emitted that block. `stderr` lines are tagged `[stderr]` (with the same timestamp) so output and error streams are distinguishable

**Directory Naming Rules**:
- TaskName directory: `{taskName}_{YYYYMMDD}_{HHmmss}_{milliseconds}`
- StepWise Agent directory: `{agentName}_{YYYYMMDD}_{HHmmss}_{milliseconds}`

**Timestamp Format**:
- Format: `20260307_103000_123` (YYYYMMDD_HHmmss_milliseconds)
- Precision to milliseconds to reduce naming conflicts

**With `disablePromptLog()` enabled** — the prompt / command / execution-info
artifacts are never written; everything else is unchanged:

```
stepwise_exec_infos/
└── {task-name}_{timestamp1}/
    ├── logs/
    │   ├── performance.json                ← Performance stats (unchanged)
    │   └── performance.txt
    ├── report/                             ← Report output (execReport)
    │
    └── {agent-name}_{timestamp2}/
        ├── data/
        │   └── progress.json               ← Checkpoint state (unchanged)
        ├── logs/
        │   ├── 1_task/
        │   │   ├── output.txt              ← Final output (unchanged)
        │   │   ├── verbose_output.txt      ← Full trace (unchanged)
        │   │   ├── usage.json              ← Token usage (unchanged)
        │   │   └── self_check.md           ← Self-check report (unchanged)
        │   │       (no prompt.txt / command.sh / execution_info.json / execute.log)
        │   └── 2_collect/ …
        └── collect/
            └── 2_collect/
                └── collect_2.json          ← Collected data
```

See [`disablePromptLog()`](#disablepromptlogdisabled-boolean-void) for the full
suppressed / unaffected lists.

---

## Constants

```typescript
// Directory name constants
const EXEC_INFO_DIR = 'stepwise_exec_infos';  // Execution info root directory
const DATA_DIR = 'data';        // Data directory
const LOGS_DIR = 'logs';        // Logs directory
const COLLECT_DIR = 'collect';  // Collected data directory
const REPORT_DIR = 'report';    // Report data directory

// File name constants
const PROGRESS_FILE = 'progress.json'; // Progress file
const EXECUTE_LOG = 'execute.log';     // Summary log file

// Other constants
const MAX_RETRIES = 3; // Maximum retry count
const MAX_PROBE_ATTEMPTS = 10; // 429 probe recovery: max probe attempts (probe exhaustion does not throw)
const PROBE_TIMEOUT_MS = 30000; // 429 probe recovery: per-probe timeout (ms)
```