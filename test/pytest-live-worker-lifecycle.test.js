const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const threads = require('node:worker_threads');
const modulePath = require.resolve('../src/pytest-result-summary');

for (const event of ['exit', 'error']) test(`retired progress worker ${event} cannot reject replacement requests`, async t => {
  const OriginalWorker = threads.Worker;
  const workers = [];
  class ControlledWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    unref() {}
    postMessage(message) { this.message = message; }
    terminate() { return Promise.resolve(1); }
  }
  threads.Worker = ControlledWorker;
  delete require.cache[modulePath];
  const { readLivePytestProgressAsync } = require(modulePath);
  threads.Worker = OriginalWorker;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = readLivePytestProgressAsync([{ id: 'first', filePaths: ['/fixture.html'] }]);
  workers[0].emit('message', { id: workers[0].message.id, result: { first: 'complete' } });
  await first;
  // 精确触发空闲回收，在旧线程退出通知之前提交新请求。
  t.mock.timers.tick(5000);
  const replacement = readLivePytestProgressAsync([{ id: 'second', filePaths: ['/fixture.html'] }]);
  const outcome = replacement.catch(error => error);
  if (event === 'exit') workers[0].emit('exit', 1);
  else { workers[0].emit('error', new Error('Retired worker failed')); workers[0].emit('exit', 1); }
  workers[1].emit('message', { id: workers[1].message.id, result: { second: 'complete' } });
  assert.deepEqual(await outcome, { second: 'complete' });
  const third = readLivePytestProgressAsync([{ id: 'third', filePaths: ['/fixture.html'] }]);
  assert.equal(workers.length, 2);
  workers[1].emit('message', { id: workers[1].message.id, result: { third: 'complete' } });
  await third;
  t.mock.timers.tick(5000);
  workers[1].emit('exit', 1);
});

test('real progress threads survive a request arriving during idle termination', () => {
  const child = spawnSync(process.execPath, ['-e', `
    const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),threads=require('node:worker_threads');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'live-worker-lifecycle-')),file=path.join(root,'result.html');
    fs.writeFileSync(file,${JSON.stringify('<div data-jsonblob=\'{"tests":{"test_ok":[{"result":"Passed"}]}}\'></div>')});
    const workers=[],OriginalWorker=threads.Worker;
    threads.Worker=class extends OriginalWorker {constructor(...args){super(...args);workers.push(this);}};
    const originalTimer=global.setTimeout;let idle;
    global.setTimeout=(callback,delay,...args)=>delay===5000?(idle=callback,{unref(){}}):originalTimer(callback,delay,...args);
    const {readLivePytestProgressAsync}=require(${JSON.stringify(modulePath)});
    (async()=>{
      await readLivePytestProgressAsync([{id:'first',filePaths:[file]}]);
      idle();
      const result=await readLivePytestProgressAsync([{id:'second',filePaths:[file]}]);
      if(result.second.counts.passed!==1)throw new Error('Missing replacement progress');
    })().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(async()=>{
      global.setTimeout=originalTimer;
      await Promise.allSettled(workers.map(worker=>worker.terminate()));
      fs.rmSync(root,{recursive:true,force:true});
    });
  `], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.error, undefined);
});
