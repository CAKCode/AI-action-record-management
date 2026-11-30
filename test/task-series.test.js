const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('release cycle schedules create independent Tasks and close stops future creation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-task-series-'));
  const dataDir = path.join(root, 'data');
  const runtimeDir = path.join(root, 'runtime');
  const workspaceRoot = path.join(root, 'workspaces');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const script = `
    const { getDatabase } = require('./src/database');
    const {
      createReleaseCycle, createTaskSeriesSchedule, claimDueTaskSeriesSchedules,
      closeReleaseCycle, listReleaseCycleTasks, listSessions, createReleaseCycleTask,
      pauseReleaseCycle, resumeReleaseCycle, claimPendingCommands,
    } = require('./src/store');
    const assert = require('node:assert/strict');
    const OriginalDate = Date;
    let currentTime = '2026-11-26T16:05:00.000Z';
    global.Date = class extends OriginalDate {
      constructor(...args) { super(...(args.length ? args : [currentTime])); }
      static now() { return new OriginalDate(currentTime).getTime(); }
    };
    const cycle = createReleaseCycle({
      id: 'cloud-recording-v281', name: 'Cloud Recording v2.8.1',
      releaseKey: 'cloud-recording-v2.8.1', project: 'cloudRecord',
      taskTemplate: {
        name: 'Nightly full regression', objective: 'Run the full cloud recording workflow',
        workingDir: '.', workspaceMode: 'shared', sourceMode: 'shared-repo', tags: ['nightly'], testType: 'feature',
      },
    });
    const schedule = createTaskSeriesSchedule(cycle.id, {
      id: 'cloud-recording-v281-nightly', cron: '0 23 * * *', timezone: 'Asia/Shanghai',
    });
    getDatabase().prepare('UPDATE task_series_schedules SET next_run_at=? WHERE id=?')
      .run('2000-01-01T00:00:00.000Z', schedule.id);
    const dispatched = claimDueTaskSeriesSchedules('test-worker', 10);
    if (dispatched.length !== 1) throw new Error('expected one scheduled Task');
    const tasks = listReleaseCycleTasks(cycle.id, { limit: 20, offset: 0 });
    if (tasks.length !== 1 || tasks[0].releaseKey !== cycle.releaseKey || tasks[0].testType !== 'feature' || tasks[0].taskOrigin !== 'release-cycle') throw new Error('Task was not linked to the cycle');
    if (listSessions({ releaseKey: cycle.releaseKey, limit: 20, offset: 0 }).length !== 1) throw new Error('release filter failed');
    const remainingSlots = createTaskSeriesSchedule(cycle.id, {
      id: 'cloud-recording-v281-hourly', cron: '0 * * * *', timezone: 'Asia/Shanghai',
    });
    const plan = id => getDatabase().prepare('SELECT next_run_at, last_run_at FROM task_series_schedules WHERE id=?').get(id);
    const firstNight = plan(schedule.id);
    assert.equal(firstNight.next_run_at, '2026-11-27T15:00:00.000Z');
    createReleaseCycleTask(cycle.id, { testType: 'regression' }, { idempotencyKey: 'other-test-type' });
    assert.deepEqual(plan(schedule.id), firstNight);
    const manualA = createReleaseCycleTask(cycle.id, {}, { idempotencyKey: 'manual-series-key' });
    assert.deepEqual(plan(schedule.id), { ...firstNight, next_run_at: '2026-11-28T15:00:00.000Z' });
    assert.equal(plan(remainingSlots.id).next_run_at, '2026-11-27T16:00:00.000Z');
    pauseReleaseCycle(cycle.id);
    resumeReleaseCycle(cycle.id);
    assert.equal(plan(schedule.id).next_run_at, '2026-11-28T15:00:00.000Z');
    assert.equal(plan(remainingSlots.id).next_run_at, '2026-11-27T16:00:00.000Z');
    const addedLater = createTaskSeriesSchedule(cycle.id, {
      id: 'cloud-recording-v281-added', cron: '0 20 * * *', timezone: 'Asia/Shanghai',
    });
    assert.equal(addedLater.nextRunAt, '2026-11-28T12:00:00.000Z');
    const claimed = claimPendingCommands('test-worker', 100).map(row => row.task_id);
    assert.ok(claimed.includes(tasks[0].id));
    assert.ok(!claimed.includes(manualA.session.id));
    assert.ok(claimed.some(id => id !== tasks[0].id));
    currentTime = '2026-11-27T16:05:00.000Z';
    const manualB = createReleaseCycleTask(cycle.id, {}, { idempotencyKey: 'manual-series-key' });
    if (manualA.session.id !== manualB.session.id) throw new Error('manual series idempotency failed');
    assert.equal(plan(schedule.id).next_run_at, '2026-11-28T15:00:00.000Z');
    assert.equal(plan(remainingSlots.id).next_run_at, '2026-11-27T16:00:00.000Z');
    const skipped = getDatabase().prepare("SELECT COUNT(*) AS count FROM audit_events WHERE kind='task_series_schedule.skipped' AND task_id=?")
      .get(manualA.session.id);
    assert.equal(skipped.count, 2);
    closeReleaseCycle(cycle.id);
    const next = getDatabase().prepare('SELECT enabled FROM task_series_schedules WHERE id=?').get(schedule.id);
    if (next.enabled !== 0) throw new Error('schedule was not disabled');
    console.log(JSON.stringify({ cycle: cycle.id, schedule: schedule.id, task: tasks[0].id, status: next.enabled }));
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      CODEX_DESK_DATA_DIR: dataDir,
      CODEX_DESK_RUNTIME_DIR: runtimeDir,
      CODEX_TASK_WORKSPACE_ROOTS: workspaceRoot,
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /"status":0/);
});
