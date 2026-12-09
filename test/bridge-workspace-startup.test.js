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
      CODEX_SOURCE_HOME: path.join(temporary, 'codex-source-home'),
      CODEX_TASK_SKILL_SNAPSHOT: '',
      CODEX_TASK_BRIDGE_ROOT: path.join(temporary, 'missing-bridge'),
      ...options.environment,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
}

test('unsafe workspace sources fail before preparing a Task runtime or copying any files', () => {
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

test('workspace preparation has durable visible output before platform initialization fails', () => {
  const fixture = path.join(temporary, 'preparation');
  const source = path.join(fixture, 'project');
  const blockedRuntime = path.join(fixture, 'runtime-file');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(blockedRuntime, 'not a runtime directory');
  const result = runRunner(source, blockedRuntime, { output: fixture });
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stdout, /Preparing Task workspace.*Codex CLI has not started/);
  assert.equal(fs.readFileSync(path.join(fixture, 'stdout.log'), 'utf8'), result.stdout);
  assert.match(result.stderr, /Task runtime directory is not a regular directory/);
  assert.equal(fs.readFileSync(path.join(fixture, 'stderr.log'), 'utf8'), result.stderr);

  const dryOutput = path.join(fixture, 'dry-output');
  fs.mkdirSync(dryOutput);
  const dryRun = runRunner(source, path.join(fixture, 'runtime'), { output: dryOutput, dryRun: true });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(JSON.parse(dryRun.stdout).cwd,
    path.join(fixture, 'runtime/workspaces/startup-test/users/startup-test/workfile'));
  assert.equal(dryRun.stderr, '');
  assert.equal(fs.existsSync(path.join(dryOutput, 'stdout.log')), false);
});
