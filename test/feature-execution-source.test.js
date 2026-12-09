const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { captureSource, sourceRevision, finishSource, verifyReportSource, argumentHash, invocationCommandHash, executionCommandName } = require('../src/feature-execution-source');

test('source audits distinguish committed source, changed or untracked inputs and delivery documents', context => {
  const root = fs.mkdtempSync('/tmp/feature-source-audit-');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Feature test',
    '-c', 'user.email=feature@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); fs.writeFileSync(path.join(root, 'test_case.py'), 'original');
  git('add', '.'); git('commit', '-qm', 'Original');
  const task = { test_type: 'feature', source_root: root, source_commit: git('rev-parse', 'HEAD') };
  const before = captureSource(task, root), expected = sourceRevision(root, task.source_commit);
  assert.equal(before.status, 'captured');
  assert.doesNotThrow(() => verifyReportSource(finishSource(before, captureSource(task, root)), expected));
  const old = { ...before }; delete old.worktreePolicy;
  assert.equal(finishSource(old, before).status, 'unverified', '旧快照不能补造新版工作树核验');
  assert.throws(() => verifyReportSource({ start: old, end: old, status: 'verified' }, expected), /no verified execution source/);
  fs.mkdirSync(path.join(root, 'docs')); fs.writeFileSync(path.join(root, 'docs/map.md'), 'draft mapping');
  assert.equal(captureSource(task, root).status, 'captured', '交付文档草稿不伪装为源码变化');
  fs.writeFileSync(path.join(root, 'fixture.json'), '{}');
  assert.equal(captureSource(task, root).status, 'dirty', '未跟踪输入也需要纳入受检提交');
  fs.rmSync(path.join(root, 'fixture.json'));
  fs.writeFileSync(path.join(root, 'test_case.py'), 'changed');
  assert.equal(finishSource(before, captureSource(task, root)).status, 'unverified');
  git('add', '.'); git('commit', '-qm', 'Changed source');
  const after = captureSource(task, root);
  assert.equal(finishSource(before, after).status, 'unverified', '执行期间源码变动不能被登记为已验证');
  assert.throws(() => verifyReportSource(finishSource(before, before), sourceRevision(root, after.commit)), /different source version/);
  assert.equal(captureSource(task, path.dirname(root)).status, 'unavailable');
  assert.equal(captureSource({ ...task, test_type: 'regression' }, root), null, '普通业务执行保持既有登记合同');
});

test('source audits reject index flags that can hide changes without rewriting the index', context => {
  const root = fs.mkdtempSync('/tmp/feature-index-flags-');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Feature test',
    '-c', 'user.email=feature@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); fs.writeFileSync(path.join(root, 'case.py'), 'original');
  git('add', '.'); git('commit', '-qm', 'Original');
  const task = { test_type: 'feature', source_root: root, source_commit: git('rev-parse', 'HEAD') };
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', '--' + flag, 'case.py');
    fs.writeFileSync(path.join(root, 'case.py'), 'modified');
    assert.equal(git('status', '--porcelain'), '');
    const before = git('ls-files', '-v');
    assert.notEqual(captureSource(task, root).status, 'captured', flag);
    assert.equal(git('ls-files', '-v'), before, '采样不能修改调用方索引');
    fs.writeFileSync(path.join(root, 'case.py'), 'original');
    git('update-index', '--no-' + flag, 'case.py');
    assert.equal(captureSource(task, root).status, 'captured');
  }
});

test('native command association accepts literal quoting and refuses shell expansion or compound commands', () => {
  const args = ['feature-writing', '--', 'python3', '-c', 'print("hello world")'];
  assert.equal(invocationCommandHash('codex-skill-use feature-writing -- python3 -c \'print("hello world")\''), argumentHash(args));
  assert.equal(invocationCommandHash('/tmp/codex-skill-use feature-writing -- python3 -c "print(\\\"hello world\\\")"'), argumentHash(args));
  for (const command of ['cd source && codex-skill-use feature-writing -- pytest',
    'codex-skill-use feature-writing -- pytest $TARGET', 'codex-skill-use feature-writing -- pytest *.py',
    'codex-skill-use feature-writing -- pytest; other', 'codex-skill-use feature-writing -- "unterminated']) {
    assert.equal(invocationCommandHash(command), '', command);
  }
});

test('producer classification reads the executable without mistaking helper names in test arguments', () => {
  assert.equal(executionCommandName('codex-skill-use feature-writing -- /tmp/codex-background-track register --pid 123'), 'codex-background-track');
  assert.equal(executionCommandName('python3 -m pytest tests/codex-background-track.py'), 'python3');
  assert.equal(executionCommandName('codex-skill-use feature-writing -- python3 -m pytest tests/codex-skill-report.py'), 'python3');
});
