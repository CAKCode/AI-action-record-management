const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { prepareBranch, deliverBranch, verifyDeliverySource } = require('../src/feature-branch');
test('temporary branch delivery verifies the remote and rejects a non-fast-forward update', () => {
  const root = fs.mkdtempSync('/tmp/feature-branch-'), repository = path.join(root, 'source'), remote = path.join(root, 'remote.git');
  const run = (directory, ...args) => execFileSync('git', ['-C', directory, '-c', 'user.name=Feature test', '-c', 'user.email=feature@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    fs.mkdirSync(repository); run(root, 'init', '--bare', remote); run(repository, 'init', '-b', 'staging');
    run(repository, 'remote', 'add', 'origin', remote);
    fs.writeFileSync(path.join(repository, 'case.py'), 'initial'); run(repository, 'add', 'case.py'); run(repository, 'commit', '-m', 'base');
    const branch = 'temp/3.19.1-cloud-recording', baseline = prepareBranch(repository, branch);
    assert.equal(baseline.branch, branch);
    assert.equal(run(repository, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
    fs.writeFileSync(path.join(repository, 'case.py'), 'new cases');
    assert.throws(() => deliverBranch(repository, branch), /Commit/);
    run(repository, 'add', 'case.py'); run(repository, 'commit', '-m', 'cases');
    run(repository, 'update-index', '--assume-unchanged', 'case.py');
    fs.writeFileSync(path.join(repository, 'case.py'), 'hidden changed case');
    assert.throws(() => deliverBranch(repository, branch), /index flags/);
    assert.equal(run(repository, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`), '', '索引隐藏变化时不能先 push');
    fs.writeFileSync(path.join(repository, 'case.py'), 'new cases');
    run(repository, 'update-index', '--no-assume-unchanged', 'case.py');
    const pushed = deliverBranch(repository, branch);
    assert.equal(pushed.commit, pushed.remoteCommit);
    assert.deepEqual(prepareBranch(repository, branch, baseline), baseline, '续跑不能重置已有测试分支');
    assert.equal(deliverBranch(repository, branch).commit, pushed.commit, '已推送的 commit 可安全核对重试');
    const peer = path.join(root, 'peer'); run(root, 'clone', '-b', branch, remote, peer);
    fs.writeFileSync(path.join(peer, 'peer.txt'), 'remote addition'); run(peer, 'add', '.'); run(peer, 'commit', '-m', 'remote addition'); run(peer, 'push', 'origin', branch);
    const remoteHead = run(peer, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repository, 'local.txt'), 'local addition'); run(repository, 'add', '.'); run(repository, 'commit', '-m', 'local addition');
    assert.throws(() => deliverBranch(repository, branch), /failed/);
    assert.equal(run(repository, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0], remoteHead, '不能强推覆盖其他人的提交');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('delivery checks both reviewed and tested content, allowing only a later documentation commit', () => {
  const root = fs.mkdtempSync('/tmp/feature-source-');
  const run = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Feature fixture',
    '-c', 'user.email=feature@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const state = (reviewed, tested) => ({ workflowVersion: 2, stages: [
    { key: 'review', evidence: { reviews: [{ kind: 'assertions', revision: reviewed }] } },
    { key: 'validation', evidence: { commit: tested } },
  ] });
  try {
    run('init', '-q');
    fs.writeFileSync(path.join(root, 'test_config.py'), 'original');
    run('add', '.'); run('commit', '-qm', 'Original');
    const reviewed = run('rev-parse', 'HEAD');
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs/mapping.md'), 'Case mapping');
    run('add', '.'); run('commit', '-qm', 'Documentation');
    const documented = run('rev-parse', 'HEAD');
    assert.doesNotThrow(() => verifyDeliverySource(root, state(reviewed, reviewed), documented));
    fs.writeFileSync(path.join(root, 'test_config.py'), 'changed');
    run('add', '.'); run('commit', '-qm', 'Changed source');
    const changed = run('rev-parse', 'HEAD');
    assert.throws(() => verifyDeliverySource(root, state(reviewed, changed), changed), /Source changed/);
    assert.throws(() => verifyDeliverySource(root, state(changed, reviewed), changed), /Source changed/);
    assert.doesNotThrow(() => verifyDeliverySource(root, state(changed, changed), changed));
    fs.writeFileSync(path.join(root, 'docs/fixture.json'), '{"input":"changed"}');
    run('add', '.'); run('commit', '-qm', 'Generated input is not a delivery document');
    assert.throws(() => verifyDeliverySource(root, state(changed, changed), run('rev-parse', 'HEAD')), /Source changed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
