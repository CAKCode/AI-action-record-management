'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createPoller, status, requestStop } = require('../src/pod-observations');

test('a stalled Pod leaves other observers runnable; unknown is retained and stops use verified identities', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE external_attempts(id TEXT PRIMARY KEY,task_id,pid,pid_start_ticks,process_group_id,pod_runtime,status,started_at);
    CREATE TABLE pod_process_observations(external_id TEXT PRIMARY KEY,alive,active,checked_at DEFAULT 0,next_check DEFAULT 0,
      failures DEFAULT 0,stop_requested DEFAULT 0,term_sent_at DEFAULT 0)`);
  for (const [id, runtime] of [['a','offline'],['b','offline'],['c','online']]) {
    db.prepare("INSERT INTO external_attempts VALUES (?, 'task', 23, '999', 23, ?, 'running', 0)").run(id,runtime);
  }
  let rejectFirst, clock = 1000, checks = 0;
  const signals = [];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const poller = createPoller({getDb:()=>db, concurrency:2, now:()=>clock, log() {}, settled() {},
    request(runtime, op, args) {
      assert.equal(args.startTicks, '999');
      if (runtime === 'offline') return ++checks === 1 ? new Promise((_, reject)=>{ rejectFirst=reject; }) : Promise.reject(Error('unreachable'));
      if (op === 'signal') { signals.push(args.signal); return Promise.resolve(true); }
      return Promise.resolve(signals.length !== 2);
    }});
  requestStop(db,'c'); poller.tick(); await tick();
  assert.deepEqual(signals,['SIGTERM']); assert.equal(poller.pending(),1);
  assert.equal(status(db,{id:'a'}).active,true);
  clock+=2200; poller.tick(); await tick();
  assert.deepEqual(signals,['SIGTERM','SIGKILL']); assert.equal(status(db,{id:'c'}).active,false);
  rejectFirst(Error('unreachable')); await tick();
  assert.ok(db.prepare("SELECT next_check FROM pod_process_observations WHERE external_id='a'").get().next_check>clock);
  assert.equal(status(db,{id:'a'}).pidAlive,null);
  db.close();
});
