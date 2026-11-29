'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCliTurnState } = require('../src/codex-cli-turn-state');
const { createLifecycleJournal } = require('../src/codex-lifecycle');

function fixture(t) {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-multithread-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(codexHome, 'sessions'));
  const journal = path.join(codexHome, 'events.jsonl');
  fs.writeFileSync(journal, '');
  const runtime = { codexHome, threadId: 'main-a', lifecycle: { journal, owner: 'owner-a' } };
  function rollout(id, events = [], source = 'cli') {
    const file = path.join(codexHome, 'sessions', id + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, source } }) + '\n');
    for (const event of events) append(id, ...event);
    return file;
  }
  function append(id, type, turnId = 'turn-' + id) {
    fs.appendFileSync(path.join(codexHome, 'sessions', id + '.jsonl'),
      JSON.stringify({ type: 'event_msg', payload: { type, turn_id: turnId } }) + '\n');
  }
  function hook(threadId, kind = 'SessionStart', extra = {}) {
    fs.appendFileSync(journal, JSON.stringify({ owner: 'owner-a', threadId, kind, source: 'clear', ...extra }) + '\n');
  }
  rollout('main-a');
  return { runtime, rollout, append, hook, state: createCliTurnState(runtime) };
}

test('admission appended during a rollout scan does not leave a completed turn protected forever', t => {
  const { state, runtime, rollout, append, hook } = fixture(t);
  state.submitted(1, [{ maySwitchThread: true }]);
  rollout('main-b', [['task_started', 'fast-turn']]);
  hook('main-b');
  const readdir = fs.readdirSync;
  let injected = false;
  // 业务步骤：本次轮询读完 Hook 后，CLI 先写入提交 Hook，再快速完成新轮次。
  t.mock.method(fs, 'readdirSync', function(directory, ...args) {
    if (!injected && directory === path.join(runtime.codexHome, 'sessions')) {
      injected = true;
      hook('main-b', 'UserPromptSubmit', { turnId: 'fast-turn' });
      append('main-b', 'user_message', 'fast-turn');
      append('main-b', 'task_complete', 'fast-turn');
    }
    return readdir.call(fs, directory, ...args);
  });
  state.snapshot();
  assert.equal(state.snapshot().binding.threadId, 'main-b');
  state.committedBinding('main-b');
  assert.equal(state.isIdle(), true, '下一次处理 Hook 时应识别该轮已经完成');
});

for (const alternateScreen of [false, true]) test(`cancelled resume releases only the picker guard after composer returns (alternate=${alternateScreen})`, t => {
  const { state } = fixture(t);
  state.submitted(1, [{ maySwitchThread: true, switchOnly: true, pickerCommand: '/resume' }]);
  // 业务步骤：发送取消，再等待 CLI 真正离开选择器并返回普通输入框。
  state.pickerAction('cancel');
  state.observeUi({ composer: false, alternateScreen: true });
  assert.equal(state.isIdle(), false, '清搜索或关闭预览时仍应保留选择器保护');
  state.observeUi({ composer: true, alternateScreen });
  assert.equal(state.isIdle(), true, '原生输入框确认退出后恢复空闲回收');
});

test('resume selection revokes an earlier search cancellation request', t => {
  const { state } = fixture(t);
  state.submitted(1, [{ maySwitchThread: true, switchOnly: true, pickerCommand: '/resume' }]);
  // 业务步骤：Esc 清除搜索后确认另一会话，不能把真正的会话选择当作取消。
  state.pickerAction('cancel');
  state.pickerAction('select');
  state.observeUi({ composer: true, alternateScreen: false });
  assert.equal(state.isIdle(), false, '已选择的恢复目标仍需等待原生主线程确认');
});

for (const pendingPrompt of [false, true]) test(`an empty native picker revokes only its failed selection attempt (prompt=${pendingPrompt})`, t => {
  const { state } = fixture(t);
  state.submitted(1, [{ maySwitchThread: true, switchOnly: true, pickerCommand: '/resume' }]);
  if (pendingPrompt) state.submitted(1, [{ maySwitchThread: true }]);
  // 业务步骤：输入搜索及回车后，CLI 才画出空列表，确认并未选择会话。
  state.pickerAction('select');
  state.observeUi({ resumePicker: true, resumeEmpty: true, composer: false });
  state.pickerAction('cancel');
  assert.equal(state.isIdle(), false, '没有真正退出选择器前仍需保护');
  // 业务步骤：Esc 返回输入框，释放本地选择器占用。
  state.observeUi({ composer: true, resumePicker: false });
  assert.equal(state.isIdle(), !pendingPrompt, '取消只释放本地选择器，真实输入仍需原生执行确认');
});

test('picker cancellation cannot remove meaningful submissions and rejected keys can roll back', t => {
  const { state, append, hook } = fixture(t);
  state.submitted(1, [{ maySwitchThread: true, switchOnly: true, pickerCommand: '/resume' }]);
  // 业务步骤：取消按键被拒绝时回滚，不能把尚未取消的选择器认作空闲。
  const undo = state.pickerAction('cancel');
  undo();
  state.observeUi({ composer: true, alternateScreen: false });
  assert.equal(state.isIdle(), false);
  // 业务步骤：已经提交的真实指令仍受保护，退出选择器仅解除本地占用。
  state.submitted(1, [{ maySwitchThread: true }]);
  state.pickerAction('cancel');
  state.observeUi({ composer: true, alternateScreen: false });
  assert.equal(state.isIdle(), false, '不能连带取消已提交的真实模型输入');
  hook('main-a', 'UserPromptSubmit', { turnId: 'actual' });
  append('main-a', 'task_started', 'actual');
  append('main-a', 'user_message', 'actual');
  append('main-a', 'task_complete', 'actual');
  assert.equal(state.isIdle(), true);
});

test('fresh-session implementation survives old completion until binding and the new turn finish', t => {
  const { state, runtime, rollout, append, hook } = fixture(t);
  // 业务步骤：确认清空上下文并执行计划，在新日志出现前即保护会话。
  state.submitted(1, [{ maySwitchThread: true }]);
  append('main-a', 'task_complete', 'old-turn');
  assert.equal(state.isIdle(), false, '旧轮次完成不能解除新线程执行保护');
  rollout('main-b', [['task_started'], ['user_message']]);
  hook('main-b');
  hook('main-b', 'UserPromptSubmit');
  assert.equal(state.snapshot().state, 'busy');
  assert.equal(state.snapshot().binding.threadId, 'main-b');
  assert.equal(runtime.threadId, 'main-a', '绑定提交前不能改变恢复目标');
  append('main-b', 'task_complete');
  assert.equal(state.isIdle(), false, '新轮次完成后仍需等待绑定持久化');
  state.committedBinding('main-b');
  assert.equal(state.isIdle(), true);
  assert.equal(runtime.threadId, 'main-b');
});

test('same-thread plan execution and cancelled switch resume normally', t => {
  const { state, append, hook } = fixture(t);
  // 业务步骤：同线程执行计划不要求创建或绑定新线程。
  state.submitted();
  append('main-a', 'task_started');
  append('main-a', 'user_message');
  append('main-a', 'task_complete');
  assert.equal(state.isIdle(), true);
  // 业务步骤：切换选择被取消后，下一条主线程输入确认解除切换保护。
  state.submitted(1, [{ maySwitchThread: true }]);
  hook('main-a', 'UserPromptSubmit');
  append('main-a', 'task_started', 'next');
  append('main-a', 'user_message', 'next');
  append('main-a', 'task_complete', 'next');
  assert.equal(state.isIdle(), true, '取消切换不能留下永久忙碌标记');
});

test('a local new-session command and its first prompt produce only one model submission', t => {
  const { state, rollout, append, hook } = fixture(t);
  // 业务步骤：先清空会话，再输入实际指令；本地切换本身不占用一次模型执行确认。
  state.submitted(1, [{ maySwitchThread: true, switchOnly: true }]);
  state.submitted(1, [{ maySwitchThread: false }]);
  rollout('main-b', [['task_started'], ['user_message']]);
  hook('main-b');
  hook('main-b', 'UserPromptSubmit');
  assert.equal(state.snapshot().state, 'busy');
  state.committedBinding('main-b');
  append('main-b', 'task_complete');
  assert.equal(state.isIdle(), true, '本地切换不能产生永远收不到确认的虚假模型输入');
});

test('forked history cannot acknowledge the newly admitted turn', t => {
  const { state, rollout, append, hook } = fixture(t);
  state.submitted(1, [{ maySwitchThread: true }]);
  // 业务步骤：fork 的日志带有旧轮次历史，新 Hook 已确认，但新轮次事件尚未落盘。
  rollout('fork-main', [['task_started', 'historical'], ['user_message', 'historical'], ['task_complete', 'historical']]);
  hook('fork-main', 'SessionStart', { source: 'fork' });
  hook('fork-main', 'UserPromptSubmit', { turnId: 'fresh-turn' });
  state.snapshot();
  state.committedBinding('fork-main');
  assert.equal(state.isIdle(), false, '复制的历史完成事件不能确认新提交');
  append('fork-main', 'task_started', 'fresh-turn');
  append('fork-main', 'user_message', 'fresh-turn');
  append('fork-main', 'task_complete', 'fresh-turn');
  assert.equal(state.isIdle(), true);
});

test('delayed old main hooks cannot revert the current primary', t => {
  const { state, rollout, hook, runtime } = fixture(t);
  const oldTurn = '01900000-0000-7000-8000-000000000001';
  const newTurn = '01900000-0001-7000-8000-000000000001';
  // 业务步骤：新主线程先完成 Hook 落盘，旧主线程的 Hook 随后才写入。
  rollout('main-b');
  hook('main-b');
  hook('main-b', 'UserPromptSubmit', { turnId: newTurn });
  hook('main-a', 'SessionStart', { source: 'resume' });
  hook('main-a', 'UserPromptSubmit', { turnId: oldTurn });
  assert.equal(state.snapshot().binding.threadId, 'main-b', '延迟事件不能将主绑定回退至旧线程');
  state.committedBinding('main-b');
  assert.equal(runtime.threadId, 'main-b');
});

for (const alreadyFinished of [false, true]) test(`a delayed old admission cannot consume switch protection (finished=${alreadyFinished})`, t => {
  const { state, rollout, append, hook } = fixture(t);
  // 业务步骤：旧轮次已开始，切换输入先送达，旧轮次的 Hook 随后才落盘。
  append('main-a', 'task_started', 'old-turn');
  if (alreadyFinished) append('main-a', 'task_complete', 'old-turn');
  state.submitted(1, [{ maySwitchThread: true }]);
  hook('main-a', 'UserPromptSubmit', { turnId: 'old-turn' });
  append('main-a', 'user_message', 'old-turn');
  append('main-a', 'task_complete', 'old-turn');
  assert.equal(state.isIdle(), false, '输入之前已开始的旧轮次不能接管新切换保护');
  rollout('main-b', [['task_started', 'fresh'], ['user_message', 'fresh']]);
  hook('main-b');
  hook('main-b', 'UserPromptSubmit', { turnId: 'fresh' });
  state.snapshot();
  state.committedBinding('main-b');
  append('main-b', 'task_complete', 'fresh');
  assert.equal(state.isIdle(), true);
});

test('queued prompts after a switch each wait for their own admitted turn', t => {
  const { state, rollout, append, hook } = fixture(t);
  state.submitted(1, [{ maySwitchThread: true, switchOnly: true }]);
  state.submitted(2, [{}, {}]);
  rollout('main-b');
  hook('main-b');
  hook('main-b', 'UserPromptSubmit', { turnId: 'first' });
  append('main-b', 'task_started', 'first');
  append('main-b', 'user_message', 'first');
  append('main-b', 'task_complete', 'first');
  state.snapshot();
  state.committedBinding('main-b');
  assert.equal(state.isIdle(), false, '第一条完成后仍需保护下一条排队输入');
  hook('main-b', 'UserPromptSubmit', { turnId: 'second' });
  append('main-b', 'task_started', 'second');
  append('main-b', 'user_message', 'second');
  append('main-b', 'task_complete', 'second');
  assert.equal(state.isIdle(), true);
});

test('interleaved child activity protects execution without changing the primary binding', t => {
  const { state, runtime, rollout, append, hook } = fixture(t);
  // 业务步骤：子代理与主线程交错写日志，并让子代理日志最后更新。
  rollout('child', [['task_started']]);
  hook('child', 'SubagentStart', { subagent: true });
  hook('child', 'UserPromptSubmit', { subagent: true });
  append('main-a', 'task_complete', 'old');
  assert.equal(state.isIdle(), false, '子代理仍在执行时不能回收 CLI');
  assert.equal(state.snapshot().binding, null, '子代理不能成为主线程恢复目标');
  append('child', 'task_complete');
  assert.equal(state.isIdle(), true);
  assert.equal(runtime.threadId, 'main-a');
});

test('internal agents without hooks remain protected until their structured lifecycle ends', t => {
  const { state, rollout, append } = fixture(t);
  // 业务步骤：原生内部代理不触发用户 Hook，身份来自结构化 session_meta。
  rollout('guardian', [], { internal: 'guardian' });
  assert.equal(state.isIdle(), false, '仅创建元信息不能证明内部代理已经完成');
  append('guardian', 'task_started');
  assert.equal(state.isIdle(), false);
  append('guardian', 'task_complete');
  assert.equal(state.isIdle(), true, '内部代理完成后应恢复正常空闲回收');
  assert.equal(state.snapshot().binding, null);
});

test('unconfirmed rollouts and corrupted journals cannot authorize automatic cleanup', t => {
  const { state, rollout, append, runtime } = fixture(t);
  // 业务步骤：模拟原生 Hook 未成功落盘，但新线程已经开始并结束。
  rollout('unknown-main', [['task_started'], ['task_complete']]);
  assert.equal(state.snapshot().state, 'unknown', '线程身份缺失时应保留占用');
  append('main-a', 'task_complete', 'old');
  assert.equal(state.isIdle(), false);
  fs.appendFileSync(runtime.lifecycle.journal, 'invalid\n');
  assert.throws(() => state.isIdle());
  assert.throws(() => state.isIdle(), undefined, '一次损坏不能在下次轮询时被跳过');
});

test('large lifecycle journals replay in bounded batches with exact byte positions', t => {
  const { runtime } = fixture(t);
  // 业务步骤：生成超过单批上限的事件，并包含中文以验证分块边界。
  const line = JSON.stringify({ owner: 'owner-a', threadId: 'main-a', kind: 'UserPromptSubmit', transcript: '中文'.repeat(100) }) + '\n';
  fs.writeFileSync(runtime.lifecycle.journal, line.repeat(1200));
  const reader = createLifecycleJournal(runtime.lifecycle);
  let count = 0;
  let batch;
  do {
    batch = reader.read();
    for (const event of batch.events) {
      count++;
      assert.equal(event.endOffset, count * Buffer.byteLength(line), '事件位置必须与实际字节偏移一致');
    }
  } while (!batch.caughtUp);
  assert.equal(batch.complete, true);
  assert.equal(count, 1200);
});
