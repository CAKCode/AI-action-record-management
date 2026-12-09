require('./fixtures/isolated-platform-env.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const platformRoot = path.resolve(__dirname, '..');
const runner = path.join(platformRoot, 'bin', 'bridge-stream-runner.py');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-workspace-startup-'));
test.after(() => fs.rmSync(temporary, { recursive: true, force: true }));

function runRunner(source, runtime, options = {}) {
  const output = options.output || temporary;
  return spawnSync('python3', [
    runner,
    '--bot-id', 'startup-test',
    '--bot-name', 'Startup test',
    '--runtime-root', runtime,
    '--source-dir', source,
    '--chatfile-root', path.join(output, 'chatfiles'),
    '--chat-key', 'single:startup-test',
    '--message', 'Verify workspace startup.',
    ...(options.dryRun ? ['--dry-run'] : [
      '--output-file', path.join(output, 'result.txt'),
      '--stdout-file', path.join(output, 'stdout.log'),
      '--stderr-file', path.join(output, 'stderr.log'),
    ]),
  ], {
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      CODEX_TASK_BRIDGE_ROOT: path.join(temporary, 'missing-bridge'),
      ...options.environment,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
}

test('unsafe workspace sources fail before importing Bridge or copying any files', () => {
  const source = path.join(temporary, 'source');
  fs.mkdirSync(source);
  const linkedSource = path.join(temporary, 'linked-source');
  fs.symlinkSync(source, linkedSource);
  const cases = [
    { source: os.homedir(), runtime: path.join(temporary, 'home-runtime') },
    { source: path.parse(platformRoot).root, runtime: path.join(temporary, 'root-runtime') },
    { source: path.dirname(platformRoot), runtime: path.join(temporary, 'platform-runtime') },
    { source, runtime: path.join(source, 'runtime') },
    { source: linkedSource, runtime: path.join(source, 'linked-runtime') },
  ];
  for (const fixture of cases) {
    const result = runRunner(fixture.source, fixture.runtime, { dryRun: true });
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /dedicated project directory/);
    assert.doesNotMatch(result.stderr, /Bridge module root/);
    assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(fixture.runtime), false);
  }
});

test('an unsafe managed source leaves a readable startup error in the Attempt audit', () => {
  const output = path.join(temporary, 'rejected');
  fs.mkdirSync(output);
  const result = runRunner(os.homedir(), path.join(output, 'runtime'), { output });
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /dedicated project directory/);
  assert.equal(fs.readFileSync(path.join(output, 'stderr.log'), 'utf8'), result.stderr);
  assert.match(result.stdout, /Task workspace preparation failed:.*dedicated project directory/);
  assert.equal(fs.readFileSync(path.join(output, 'stdout.log'), 'utf8'), result.stdout);
  assert.equal(fs.existsSync(path.join(output, 'runtime')), false);
});

test('workspace preparation has durable visible output before Bridge initialization fails', () => {
  const fixture = path.join(temporary, 'preparation');
  const bridge = path.join(fixture, 'bridge');
  const packageDirectory = path.join(bridge, 'workspace_bridge');
  const source = path.join(fixture, 'project');
  fs.mkdirSync(packageDirectory, { recursive: true });
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(packageDirectory, '__init__.py'), '');
  fs.writeFileSync(path.join(packageDirectory, 'prompting.py'), 'def build_prompt(bot, launch, message): return message\n');
  fs.writeFileSync(path.join(packageDirectory, 'runner.py'), 'def build_runner_invocation(*args): pass\n');
  fs.writeFileSync(path.join(packageDirectory, 'runtime.py'), [
    'import os',
    'from pathlib import Path',
    'from types import SimpleNamespace',
    'def build_bot_config(**kwargs): return kwargs',
    'def now_ms(): return 0',
    'def update_session_record(*args): pass',
    'def prepare_session_run(bot, chat_key):',
    '    if os.environ.get("STARTUP_DRY_RUN") == "1":',
    '        return SimpleNamespace(cwd=bot["source_dir"],',
    '            session=SimpleNamespace(session_id="session-fixture", workspace_id="workspace-fixture"),',
    '            runtime_context=SimpleNamespace(cwd_dir=bot["source_dir"],',
    '                chatfile_dir=bot["chatfile_root"], effective_skill_names=[]))',
    '    output = Path(os.environ["STARTUP_OUTPUT"])',
    '    assert "Preparing Task workspace" in (output / "stdout.log").read_text()',
    '    assert (output / "stderr.log").exists()',
    '    (output / "preparation-entered").touch()',
    '    raise ValueError("Workspace fixture could not be prepared")',
    '',
  ].join('\n'));
  const result = runRunner(source, path.join(fixture, 'runtime'), {
    output: fixture,
    environment: { CODEX_TASK_BRIDGE_ROOT: bridge, STARTUP_OUTPUT: fixture },
  });
  assert.equal(result.status, 4, result.stderr);
  assert.equal(fs.existsSync(path.join(fixture, 'preparation-entered')), true);
  assert.match(result.stdout, /Preparing Task workspace.*Codex CLI has not started/);
  assert.equal(fs.readFileSync(path.join(fixture, 'stdout.log'), 'utf8'), result.stdout);
  assert.match(result.stderr, /Workspace fixture could not be prepared/);
  assert.equal(fs.readFileSync(path.join(fixture, 'stderr.log'), 'utf8'), result.stderr);

  const dryOutput = path.join(fixture, 'dry-output');
  fs.mkdirSync(dryOutput);
  const dryRun = runRunner(source, path.join(fixture, 'runtime'), {
    output: dryOutput,
    dryRun: true,
    environment: { CODEX_TASK_BRIDGE_ROOT: bridge, STARTUP_DRY_RUN: '1' },
  });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(JSON.parse(dryRun.stdout).cwd, source);
  assert.equal(dryRun.stderr, '');
  assert.equal(fs.existsSync(path.join(dryOutput, 'stdout.log')), false);
});
