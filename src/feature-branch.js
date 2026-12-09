'use strict';
const { spawnSync } = require('node:child_process');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const isDeliveryDocument = file => /^(?:(?:README|CHANGELOG)\.md|docs\/.+\.(?:md|txt|xmind))$/i.test(file);
function git(repository, args, optional = false) {
  const result = spawnSync('git', ['-C', repository, ...args], { encoding: 'utf8', timeout: args[0] === 'push' ? 120000 : 30000, maxBuffer: 1024 * 1024 });
  if (!result.error && result.status === 0) return result.stdout.trim();
  if (optional && !result.error && result.status === 2) return '';
  throw new Error(`Git ${args[0]} failed${result.status == null ? '' : ` (exit ${result.status})`}; remote delivery has not been verified`);
}
function publicRepository(repository) {
  const remote = git(repository, ['remote', 'get-url', 'origin']);
  if (remote.includes('://')) {
    const url = new URL(remote); url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.href;
  }
  if (remote.includes('?') || /[\r\n]/.test(remote)) throw new Error('Origin URL must not contain query credentials');
  return remote;
}
function assertVisibleIndex(repository, runGit = git) {
  const hidden = runGit(repository, ['ls-files', '-v', '-z']).split('\0').filter(Boolean)
    .some(entry => entry[0] === 'S' || /^[a-z]$/.test(entry[0]));
  if (hidden) throw Object.assign(new Error('Git index flags can hide source changes; remove assume-unchanged/skip-worktree before verification'), { code: 'FEATURE_HIDDEN_INDEX' });
}
function prepareBranch(repository, branch, previous, baseBranch, expectedBaseCommit) {
  const current = git(repository, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const origin = publicRepository(repository);
  if (previous) {
    if (current !== branch || previous.branch !== branch || previous.repository !== origin) throw new Error('Resume the registered Feature branch in its original repository');
    return previous;
  }
  assertVisibleIndex(repository);
  if (git(repository, ['status', '--porcelain'])) throw new Error('Prepare the Feature branch from a clean independent checkout');
  const baseCommit = git(repository, ['rev-parse', 'HEAD']);
  if (expectedBaseCommit && baseCommit !== expectedBaseCommit) throw new Error('The checkout no longer matches the Task’s frozen source commit');
  if (current !== branch) git(repository, ['switch', '-c', branch]);
  return { repository: origin, branch, baseBranch: baseBranch || current, baseCommit };
}
function verifyDeliverySource(repository, state, candidate) {
  assertVisibleIndex(repository);
  if (state.workflowVersion === 1) return;
  const review = state.stages.find(stage => stage.key === 'review')?.evidence;
  const validation = state.stages.find(stage => stage.key === 'validation')?.evidence;
  const revisions = [review?.reviews?.find(item => item.kind === 'assertions')?.revision, validation?.commit];
  if (![candidate, ...revisions].every(value => /^[a-f0-9]{40,64}$/.test(value || ''))) {
    throw new Error('Delivery requires the reviewed and tested full Git commits');
  }
  git(repository, ['rev-parse', '--verify', `${candidate}^{commit}`]);
  for (const revision of new Set(revisions)) {
    git(repository, ['rev-parse', '--verify', `${revision}^{commit}`]);
    const changes = git(repository, ['diff', '--no-renames', '--name-only', '-z', revision, candidate, '--']).split('\0').filter(Boolean);
    // Only human-readable delivery documents may be added after review/testing.
    // Config, fixtures, generated data and executable files must be checked again.
    if (changes.some(file => !isDeliveryDocument(file))) {
      throw new Error('Source changed after review or validation; restart the affected Feature stages before delivery');
    }
  }
}
async function verifyRemoteDelivery(repository, state, evidence) {
  if (!state.baseline || publicRepository(repository) !== state.baseline.repository) throw new Error('Origin changed after the Feature baseline was registered');
  let stdout;
  try { ({ stdout } = await execute('git', ['-C', repository, 'ls-remote', '--heads', 'origin', `refs/heads/${evidence.branch}`], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
  })); }
  catch { throw new Error('Remote delivery could not be verified; inspect the remote and retry'); }
  if (stdout.trim().split(/\s/)[0] !== evidence.commit) throw new Error('The remote temporary branch does not match the delivery commit');
  if (publicRepository(repository) !== state.baseline.repository) throw new Error('Origin changed during remote delivery verification');
}
function deliverBranch(repository, branch, expectedRepository, completedCommit, workflow) {
  if (expectedRepository && publicRepository(repository) !== expectedRepository) throw new Error('Origin changed after the Feature baseline was registered');
  if (git(repository, ['rev-parse', '--abbrev-ref', 'HEAD']) !== branch) throw new Error('Only push the registered temp/version-business branch');
  assertVisibleIndex(repository);
  if (git(repository, ['status', '--porcelain'])) throw new Error('Commit the owned cases and documents before delivery');
  const commit = git(repository, ['rev-parse', 'HEAD']);
  if (completedCommit && commit !== completedCommit) throw new Error('HEAD changed after the completed Feature delivery');
  if (!completedCommit && workflow) verifyDeliverySource(repository, workflow, commit);
  const remoteCommit = () => git(repository, ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`], true).split(/\s/)[0];
  if (remoteCommit() !== commit) {
    if (completedCommit) throw new Error('The remote ref changed after delivery; inspect it before retrying');
    try { git(repository, ['push', 'origin', `${commit}:refs/heads/${branch}`]); }
    catch (error) { if (remoteCommit() !== commit) throw error; }
  }
  const observed = remoteCommit();
  if (observed !== commit) throw new Error('The remote temporary branch does not match the delivery commit');
  git(repository, ['config', `branch.${branch}.remote`, 'origin']);
  git(repository, ['config', `branch.${branch}.merge`, `refs/heads/${branch}`]);
  return { branch, commit, remoteCommit: observed, verifiedAt: new Date().toISOString() };
}
module.exports = { prepareBranch, deliverBranch, verifyDeliverySource, verifyRemoteDelivery, isDeliveryDocument, assertVisibleIndex };
