require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = fs.mkdtempSync('/tmp/media-playback-ownership-');
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
  BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { openHlsPlaybackFile } = require('../src/report-media-playback');
const { createTaskMediaRunner } = require('../src/task-media-runner');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture(id) {
  const task = store.saveSession(id, { name: id, objective: 'Protect playback from cross-thread deletion', workingDir: workspace });
  const report = id + '-report', artifact = id + '-artifact', playlist = id + '-playlist', segment = id + '-segment';
  const directory = path.join(root, 'data/sessions', id, 'skill-report-artifacts', report);
  const resources = path.join(directory, artifact + '.resources');
  fs.mkdirSync(resources, { recursive: true });
  const html = '<html>media report</html>', timestamp = new Date().toISOString();
  fs.writeFileSync(path.join(directory, artifact + '.html'), html, { mode: 0o600 });
  const db = getDatabase();
  db.prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,skill_id,
    skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,1,?,2,'fixture',1,?,'test-result','succeeded','Fixture','Fixture','{}',?)`)
    .run(report, id, report, hash(html), hash(html), timestamp);
  db.prepare(`INSERT INTO skill_report_artifacts(id,task_id,report_id,artifact_key,label,kind,file_name,media_type,managed_path,bytes,sha256,created_at)
    VALUES (?,?,?,'pytest','Fixture','pytest-html','fixture.html','text/html',?,?,?,?)`)
    .run(artifact, id, report, path.join(directory, artifact + '.html'), Buffer.byteLength(html), hash(html), timestamp);
  const content = `#EXTM3U\n#EXTINF:1,\n/api/sessions/${id}/skill-reports/${report}/artifacts/${artifact}/resources/${segment}\n#EXT-X-ENDLIST\n`;
  for (const [resource, extension, type, data] of [[playlist, '.m3u8', 'application/vnd.apple.mpegurl', content], [segment, '.ts', 'video/mp2t', 'video segment']]) {
    const file = path.join(resources, resource + extension);
    fs.writeFileSync(file, data, { mode: 0o600 });
    db.prepare(`INSERT INTO skill_report_artifact_resources(id,task_id,report_id,artifact_id,resource_key,file_name,media_type,managed_path,bytes,sha256,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(resource, id, report, artifact, 'videos/' + resource + extension, resource + extension, type, file, Buffer.byteLength(data), hash(data), timestamp);
  }
  const marker = path.join(root, id + '-reading'), gate = path.join(root, id + '-continue');
  const stopping = path.join(root, id + '-stopping'), stopped = path.join(root, id + '-stopped');
  const ffmpeg = path.join(root, id + '-ffmpeg');
  fs.writeFileSync(ffmpeg, `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2),input=args[args.indexOf('-i')+1],output=args.at(-1);
const dependency=fs.readFileSync(input,'utf8').split(/\\r?\\n/).find(line=>line.startsWith('file:'));
fs.writeFileSync(${JSON.stringify(marker)},'reading');
let cancelled=false;
process.on('SIGTERM',()=>{cancelled=true;fs.writeFileSync(${JSON.stringify(stopping)},'stopping');});
const timer=setInterval(()=>{
  if(cancelled && fs.existsSync(${JSON.stringify(stopped)})){clearInterval(timer);return;}
  if(cancelled || !fs.existsSync(${JSON.stringify(gate)}))return;
  clearInterval(timer);fs.readFileSync(new URL(dependency));fs.writeFileSync(output,'prepared playback');
},10);
`, { mode: 0o700 });
  const context = { expectedTaskCreatedAt: task.createdAt, expectedTaskGeneration: task.generationId };
  const options = { taskId: id, reportId: report, artifactId: artifact, resourceId: playlist,
    acquireOwner: () => store.acquireTaskMediaPlayback(id, context),
    openResource: resource => store.openSkillReportArtifactResourceFile(id, report, artifact, resource) };
  return { task, context, options, segment, marker, gate, stopping, stopped, ffmpeg };
}

async function waitFor(check) {
  for (let index = 0; index < 250 && !check(); index++) await delay(10);
  assert.ok(check(), '等待的播放状态必须出现');
}

for (const abort of [false, true]) test(`playback ownership excludes Worker deletion until FFmpeg exits (${abort ? 'aborted consumer' : 'completed playback'})`, async t => {
  const value = fixture(abort ? 'playback-aborted' : 'playback-completed');
  const previousFfmpeg = process.env.CODEX_REPORT_FFMPEG_PATH;
  process.env.CODEX_REPORT_FFMPEG_PATH = value.ffmpeg;
  t.after(() => {
    if (previousFfmpeg === undefined) delete process.env.CODEX_REPORT_FFMPEG_PATH;
    else process.env.CODEX_REPORT_FFMPEG_PATH = previousFfmpeg;
  });
  const runner = createTaskMediaRunner({ jobs: store.taskMediaJobs });
  const controller = new AbortController();
  const opening = openHlsPlaybackFile({ ...value.options, signal: controller.signal })
    .then(async opened => { await opened.fileHandle.close(); return 'completed'; }, error => error.statusCode);
  try {
    await waitFor(() => fs.existsSync(value.marker));
    const preview = await runner.preview(value.task.id, value.context);
    assert.equal(preview.canDelete, false, 'Worker 必须读取主线程的播放保护');
    const files = await runner.list(value.task.id, value.context), selection = [files.files.find(file => file.id === value.segment)];
    await assert.rejects(runner.selected(value.task.id, selection, value.context), error => error.statusCode === 409);
    assert.throws(() => store.taskMediaJobs.queue(value.task.id, preview.token, value.context), error => error.statusCode === 409);
    assert.throws(() => store.acquirePlatformMaintenance('test', 'during-playback'),
      error => error.activityCounts?.mediaPlaybacks > 0);
    if (abort) {
      controller.abort();
      assert.equal(await opening, 499);
      await waitFor(() => fs.existsSync(value.stopping));
      await assert.rejects(runner.selected(value.task.id, selection, value.context), error => error.statusCode === 409,
        '消费者断开后，FFmpeg 尚未退出时仍须保留媒体');
      fs.writeFileSync(value.stopped, 'exit');
    } else {
      fs.writeFileSync(value.gate, 'complete');
      assert.equal(await opening, 'completed');
    }
    await waitFor(() => store.getPlatformActivityCounts().mediaPlaybacks === 0);
    const fresh = await runner.list(value.task.id, value.context);
    const deleted = await runner.selected(value.task.id, [fresh.files.find(file => file.id === value.segment)], value.context);
    assert.equal(deleted.results[0].status, 'deleted', '实际播放工作退出后允许清理');
  } finally {
    fs.writeFileSync(value.stopped, 'exit'); fs.writeFileSync(value.gate, 'complete');
    await opening;
    await waitFor(() => store.getPlatformActivityCounts().mediaPlaybacks === 0);
    await runner.shutdown();
  }
});

test('a confirmed cleanup excludes new playback before any source reads', async () => {
  const value = fixture('cleanup-before-playback');
  const preview = store.previewTaskMediaCleanup(value.task.id, value.context);
  const job = store.taskMediaJobs.queue(value.task.id, preview.token, value.context);
  let reads = 0;
  try {
    await assert.rejects(openHlsPlaybackFile({ ...value.options, openResource: () => { reads++; } }), error => error.statusCode === 409);
    assert.equal(reads, 0, '删除先取得归属时，播放不能先打开或复制资源');
    assert.equal(store.getPlatformActivityCounts().mediaPlaybacks, 0);
  } finally { store.taskMediaJobs.control(value.task.id, job.id, 'cancel', value.context); }
});
