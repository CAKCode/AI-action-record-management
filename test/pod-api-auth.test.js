'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

test('Pod API credential is read-only, belongs to its task, and expires when the invocation ends', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c2c-pod-auth-'));
  process.env.CODEX_TASK_WORKSPACE_ROOTS = root;
  process.env.CODEX_DESK_DATA_DIR = path.join(root, 'data');
  process.env.CODEX_DESK_RUNTIME_DIR = path.join(root, 'runtime');
  process.env.CODEX_SESSION_POD_CONFIG = path.join(root, 'pod.json');
  fs.mkdirSync(process.env.CODEX_DESK_RUNTIME_DIR);
  fs.writeFileSync(path.join(process.env.CODEX_DESK_RUNTIME_DIR, 'pod-api.key'), crypto.randomBytes(32));
  const { getDatabase, closeDatabase } = require('../src/database');
  const { podApiToken, podApiAuthorized } = require('../src/task-api-auth');
  t.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });
  const db = getDatabase();
  const store = require('../src/store');
  store.saveSession('alpha', { id: 'alpha', name: 'Alpha', objective: 'test', workingDir: root });
  const time = new Date().toISOString();
  db.prepare(`INSERT INTO turns(id,task_id,sequence,input,status,created_at,started_at) VALUES ('t','alpha',1,'','running',?,?)`).run(time, time);
  db.prepare(`INSERT INTO attempts(id,task_id,turn_id,attempt_no,worker_id,status,started_at)
    VALUES ('a','alpha','t',1,'w','running',?)`).run(time);
  const id = 'skill-invocation-' + crypto.randomUUID();
  db.prepare(`INSERT INTO skill_invocations(id,task_id,turn_id,attempt_id,skills_json,command_name,status,started_at,updated_at)
    VALUES (?,'alpha','t','a','[]','node','running',?,?)`).run(id, time, time);
  const request = (method, token) => ({ method, headers: {
    authorization: 'Basic ' + Buffer.from('pod-skill:' + token).toString('base64'),
  } });
  const token = podApiToken(id);
  const get = request('GET', token);
  assert.equal(podApiAuthorized(get, '/api/sessions/alpha/turns'), true);
  assert.equal(podApiAuthorized(get, '/api/sessions/alpha-2/turns'), false);
  assert.equal(podApiAuthorized(get, '/api/backups'), false);
  assert.equal(podApiAuthorized(request('POST', token), '/api/sessions/alpha/run'), false);
  assert.equal(podApiAuthorized(request('GET', token + '0'), '/api/health'), false);
  db.prepare("UPDATE skill_invocations SET status='succeeded' WHERE id=?").run(id);
  assert.equal(podApiAuthorized(get, '/api/sessions/alpha'), false);
});
