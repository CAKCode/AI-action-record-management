'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { executionCommandWords } = require('./feature-execution-source');

function repositoryNodeid(collectionRoot, nodeid) {
  const separator = nodeid.indexOf('::');
  if (separator <= 0) return null;
  const file = nodeid.slice(0, separator);
  if (path.posix.isAbsolute(file) || file.includes('\\')) return null;
  const relative = path.posix.normalize(path.posix.join(collectionRoot, file));
  if (relative === '..' || relative.startsWith('../')) return null;
  return relative + nodeid.slice(separator);
}

function collectedNodeids(state) {
  const authored = state.stages.find(stage => stage.key === 'cases').evidence;
  const designed = state.stages.find(stage => stage.key === 'case-design')?.evidence?.cases;
  if (!designed || !authored.caseResults) return authored.nodeids;
  const roots = new Map(designed.map(entry => [entry.id, entry.collectionRoot || '']));
  return [...new Set(authored.caseResults.flatMap(entry => entry.nodeids.map(nodeid => repositoryNodeid(roots.get(entry.caseId), nodeid))))];
}

function executionCollectionRoot(audit, command) {
  const words = executionCommandWords(command || '');
  if (!words?.length || !audit.start?.root || !audit.start?.workingDirectory) return null;
  const binary = path.basename(words[0]);
  let argumentsStart = 1;
  if (/^python(?:[0-9.]*)$/.test(binary)) {
    const interpreterFlags = new Set(['-u', '-B', '-E', '-I', '-s', '-S', '-O', '-OO', '-q']);
    while (interpreterFlags.has(words[argumentsStart])) argumentsStart++;
    if (words[argumentsStart] !== '-m' || words[argumentsStart + 1] !== 'pytest') return null;
    argumentsStart += 2;
  } else if (!/^pytest(?:[0-9.-]*)$/.test(binary)) return null;
  let directory;
  for (let index = argumentsStart; index < words.length; index++) {
    if (words[index] === '--') break;
    if (words[index] === '--rootdir') directory = words[++index];
    else if (words[index].startsWith('--rootdir=')) directory = words[index].slice('--rootdir='.length);
  }
  // pytest can discover a configuration above cwd or infer its root from test
  // arguments. Require its explicit root instead of guessing from cwd.
  if (!directory) return null;
  const root = path.resolve(audit.start.workingDirectory, directory);
  const relative = path.relative(audit.start.root, root);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  try { if (fs.realpathSync(root) !== root) return null; }
  catch { return null; }
  return relative.split(path.sep).join('/');
}

module.exports = { repositoryNodeid, collectedNodeids, executionCollectionRoot };
