require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

test('file workers preserve legacy preparation messages and import safely in unrelated threads', async t => {
  const root = fs.mkdtempSync('/tmp/task-file-worker-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.resolve(__dirname, '../src/task-file-preparation.js');
  const env = { ...process.env, CODEX_DESK_DATA_DIR: path.join(root, 'data'),
    CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'), CODEX_TASK_WORKSPACE_ROOTS: root,
    SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills') };
  const run = options => new Promise((resolve, reject) => {
    const worker = options.eval ? new Worker(options.eval, { eval: true, env, workerData: { owner: 'unrelated-worker' } })
      : new Worker(file, { env, workerData: [] });
    const messages = [];
    worker.on('message', message => messages.push(message));
    worker.once('error', reject);
    worker.once('exit', code => code ? reject(new Error(`Worker exited ${code}`)) : resolve(messages));
  });
  assert.deepEqual(await run({}), [{ jobs: [] }], '滚动更新期间仍须接受旧进程发出的准备消息');
  const imported = await run({ eval: `const {parentPort}=require('node:worker_threads');
    const operation=require(${JSON.stringify(file)});
    parentPort.postMessage({prepare:typeof operation,sweep:typeof operation.sweep});` });
  assert.deepEqual(imported, [{ prepare: 'function', sweep: 'function' }], '其他线程导入模块不能触发文件操作');
  assert.equal(fs.existsSync(path.join(root, 'data')), false);
});
