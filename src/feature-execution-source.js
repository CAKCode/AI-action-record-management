'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { isDeliveryDocument, assertVisibleIndex } = require('./feature-branch');
const WORKTREE_POLICY = 'visible-index-v1';

function git(root, args) {
  const result = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], {
    encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error('Feature execution source could not be verified');
  return result.stdout;
}

function sourceRevision(root, revision) {
  if (!/^[a-f0-9]{40,64}$/.test(revision || '')) throw new Error('Use the full tested Git commit');
  const repository = fs.realpathSync(root);
  if (git(repository, ['rev-parse', '--verify', `${revision}^{commit}`]).trim() !== revision) throw new Error('Use the full tested Git commit');
  const entries = git(repository, ['ls-tree', '-r', '-z', '--full-tree', `${revision}^{tree}`]).split('\0').filter(Boolean);
  const source = entries.filter(entry => !isDeliveryDocument(entry.slice(entry.indexOf('\t') + 1)));
  return { root: repository, commit: revision,
    fingerprint: crypto.createHash('sha256').update(source.join('\0')).digest('hex') };
}

function changedSource(status) {
  const entries = status.split('\0').filter(Boolean);
  const paths = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) paths.push(entries[++index] || '');
  }
  return paths.some(file => !isDeliveryDocument(file));
}

function captureSource(task, workingDirectory) {
  if (task?.test_type !== 'feature' || !task.source_root || !task.source_commit) return null;
  const at = new Date().toISOString();
  try {
    const root = fs.realpathSync(task.source_root), cwd = fs.realpathSync(workingDirectory || '');
    const relative = path.relative(root, cwd);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      return { status: 'unavailable', at, reason: 'Execution did not start in the frozen source checkout' };
    }
    if (path.resolve(git(root, ['rev-parse', '--show-toplevel']).trim()) !== root) throw new Error('Independent Git checkout required');
    assertVisibleIndex(root, git);
    const revision = git(root, ['rev-parse', 'HEAD']).trim();
    const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const snapshot = sourceRevision(root, revision);
    if (git(root, ['rev-parse', 'HEAD']).trim() !== revision) throw new Error('Source moved while recording execution');
    return { ...snapshot, workingDirectory: cwd, at, worktreePolicy: WORKTREE_POLICY, status: changedSource(status) ? 'dirty' : 'captured' };
  } catch (error) {
    return { status: 'unavailable', at, reason: error.code === 'FEATURE_HIDDEN_INDEX' ? error.message : 'Execution source version is unavailable' };
  }
}

function finishSource(start, end) {
  if (!start) return {};
  const verified = start.status === 'captured' && end?.status === 'captured'
    && start.worktreePolicy === WORKTREE_POLICY && end.worktreePolicy === WORKTREE_POLICY
    && start.root === end.root && start.fingerprint === end.fingerprint;
  return { start, end, status: verified ? 'verified' : 'unverified' };
}

function verifyReportSource(audit, expected) {
  if (audit?.status !== 'verified' || audit.start?.status !== 'captured' || audit.end?.status !== 'captured'
    || audit.start.worktreePolicy !== WORKTREE_POLICY || audit.end.worktreePolicy !== WORKTREE_POLICY) {
    throw new Error('Validation report has no verified execution source; rerun or record an explicit gap without linking this report');
  }
  if (audit.start.root !== expected.root || audit.end.root !== expected.root
    || audit.start.fingerprint !== expected.fingerprint || audit.end.fingerprint !== expected.fingerprint) {
    throw new Error('Validation report tested a different source version; rerun against the tested commit');
  }
}

function argumentHash(args) {
  return Array.isArray(args) && args.every(value => typeof value === 'string')
    ? crypto.createHash('sha256').update(JSON.stringify(args)).digest('hex') : '';
}

// Match only literal shell words. Expansions and compound commands cannot
// establish which invocation produced a native command's result.
function literalCommandWords(command) {
  const words = [];
  let word = '', quote = '', active = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (quote === "'") {
      if (character === quote) quote = '';
      else word += character;
    } else if (character === '\\') {
      const next = command[++index];
      if (next == null || next === '\n') return '';
      word += quote === '"' && !'"\\$`'.includes(next) ? '\\' + next : next;
      active = true;
    } else if (quote === '"') {
      if (character === quote) quote = '';
      else if ('$`'.includes(character)) return '';
      else word += character;
    } else if (character === "'" || character === '"') { quote = character; active = true; }
    else if (';|&<>()$`*?[]{}!~#\n'.includes(character)) return '';
    else if (/\s/.test(character)) {
      if (active) words.push(word);
      word = ''; active = false;
    } else { word += character; active = true; }
  }
  if (quote) return '';
  if (active) words.push(word);
  return words;
}

function invocationCommandHash(command) {
  const words = literalCommandWords(command);
  return words && path.basename(words[0] || '') === 'codex-skill-use' ? argumentHash(words.slice(1)) : '';
}

function executionCommandName(command) {
  const words = executionCommandWords(command);
  return path.basename(words?.[0] || '');
}

function executionCommandWords(command) {
  const words = literalCommandWords(command);
  if (!words) return null;
  const separator = path.basename(words[0] || '') === 'codex-skill-use' ? words.indexOf('--') : -1;
  return separator < 0 ? words : words.slice(separator + 1);
}

module.exports = { sourceRevision, captureSource, finishSource, verifyReportSource, argumentHash, invocationCommandHash, executionCommandName, executionCommandWords };
