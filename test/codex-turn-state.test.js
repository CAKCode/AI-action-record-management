'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodexTurnState } = require('../src/codex-turn-state');

function fixture(t) {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-turn-state-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  const sessions = path.join(codexHome, 'sessions');
  fs.mkdirSync(sessions);
  const file = path.join(sessions, 'rollout.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'thread-a' } }) + '\n');
  const append = (type, turnId = 'turn-a') => fs.appendFileSync(file,
    JSON.stringify({ type: 'event_msg', payload: { type, turn_id: turnId } }) + '\n');
  return { file, append, sessions, state: createCodexTurnState({ codexHome, threadId: 'thread-a' }) };
}

for (const withUserMessage of [false, true]) test(`a late native admission uses already observed completion (user message=${withUserMessage})`, t => {
  const { state, append } = fixture(t);
  // 业务步骤：轮次已经完成并被观察，随后才处理属于该轮的原生提交确认。
  append('task_started', 'fast-turn');
  if (withUserMessage) append('user_message', 'fast-turn');
  append('task_complete', 'fast-turn');
  assert.equal(state.isIdle(), true);
  state.submitted(1, { offset: 0, turnId: 'fast-turn' });
  assert.equal(state.isIdle(), true, '迟到的 Hook 不能为已完成轮次留下永久提交保护');
  state.submitted(1, { offset: 0, turnId: 'next-turn' });
  assert.equal(state.isIdle(), false, '已完成轮次的证据不能用于其他轮次');
});

test('late admission during an active command turn binds its completion fallback', t => {
  const { state, append } = fixture(t);
  // 业务步骤：先读到轮次开始，再处理 Hook，最后轮次以无 user_message 的命令结束。
  append('task_started', 'command-turn');
  state.snapshot();
  state.submitted(1, { offset: 0, turnId: 'command-turn' });
  append('task_complete', 'command-turn');
  assert.equal(state.isIdle(), true, '已经读过开始事件也应正确关联后续完成');
});

test('already observed acceptance cannot acknowledge two submitted prompts', t => {
  const { state, append } = fixture(t);
  append('task_started', 'first');
  append('user_message', 'first');
  append('task_complete', 'first');
  state.snapshot();
  // 业务步骤：同轮的接收和完成只能确认一条输入，不能复用于后续排队输入。
  state.submitted(2, { offset: 0, turnId: 'first' });
  assert.equal(state.isIdle(), false);
  append('task_complete', 'first');
  assert.equal(state.isIdle(), false, '重复完成也不能复用已经消费的证据');
});

test('only the current thread lifecycle can authorize idle cleanup', t => {
  const { state, sessions, append } = fixture(t);
  fs.writeFileSync(path.join(sessions, 'other.jsonl'), [
    { type: 'session_meta', payload: { id: 'thread-b' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'other' } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  assert.equal(state.isIdle(), true);
  append('task_started');
  assert.equal(state.isIdle(), false);
  append('task_complete', 'other-turn');
  assert.equal(state.isIdle(), false);
  append('task_complete');
  assert.equal(state.isIdle(), true);
});

for (const terminalEvent of ['task_complete', 'turn_aborted']) {
  test(`submitted input stays protected until its own ${terminalEvent}`, t => {
    const { state, append } = fixture(t);
    append('task_started', 'old-turn');
    append('task_complete', 'old-turn');
    state.submitted();
    // 旧轮次的完成或延迟落盘不能让刚提交的新指令被回收。
    append('task_complete', 'old-turn');
    assert.equal(state.isIdle(), false);
    append('task_started');
    assert.equal(state.isIdle(), false);
    append(terminalEvent);
    assert.equal(state.isIdle(), true);
    state.submitted();
    assert.equal(state.isIdle(), false);
  });
}

test('an incomplete event cannot mark a running turn as idle', t => {
  const { state, file, append } = fixture(t);
  append('task_started');
  assert.equal(state.isIdle(), false);
  const complete = JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-a' } });
  fs.appendFileSync(file, complete.slice(0, 40));
  assert.equal(state.isIdle(), false);
  fs.appendFileSync(file, complete.slice(40) + '\n');
  assert.equal(state.isIdle(), true);
});

test('queued input stays protected when the previous turn completes before the next one starts', t => {
  const { state, append } = fixture(t);
  state.submitted();
  append('task_started', 'first');
  assert.equal(state.isIdle(), false);
  state.submitted();
  append('task_complete', 'first');
  assert.equal(state.isIdle(), false, '上一轮完成时，已提交的后续指令仍必须保留');
  append('task_started', 'second');
  append('task_complete', 'second');
  assert.equal(state.isIdle(), true);
});

test('two prompts submitted before the first acknowledgement remain independently protected', t => {
  const { state, append } = fixture(t);
  state.submitted();
  assert.equal(state.snapshot().turnActive, false);
  state.submitted();
  append('task_started', 'first');
  assert.equal(state.snapshot().turnActive, true);
  append('task_complete', 'first');
  assert.equal(state.isIdle(), false, '第一轮完成不能解除尚未开始的第二条指令保护');
  append('task_started', 'second');
  append('task_complete', 'second');
  assert.equal(state.isIdle(), true);
});

test('missing or replaced rollout history never authorizes cleanup', t => {
  const { state, file } = fixture(t);
  assert.equal(state.isIdle(), true);
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, fs.readFileSync(file + '.old'));
  assert.equal(state.isIdle(), false);
  const absent = createCodexTurnState({ codexHome: path.dirname(file), threadId: 'missing' });
  assert.equal(absent.isIdle(), false);
  assert.throws(() => absent.submitted(), /rollout is not available/);
  assert.equal(absent.isIdle(), false);
});

test('large rollout records stay bounded and later lifecycle events remain readable', t => {
  const { state, file, append } = fixture(t);
  append('task_started');
  assert.equal(state.isIdle(), false);
  fs.appendFileSync(file, JSON.stringify({ type: 'response_item', payload: { output: 'x'.repeat(5 * 1024 * 1024) } }) + '\n');
  append('task_complete');
  assert.equal(state.isIdle(), false, 'Unscanned history must not authorize cleanup');
  assert.equal(state.isIdle(), true, 'A complete lifecycle event after a large record proves completion');
});

test('rollout read failures preserve protection for newly submitted input', t => {
  const { state, file, append } = fixture(t);
  assert.equal(state.isIdle(), true);
  fs.renameSync(file, file + '.old');
  assert.throws(() => state.submitted(), { code: 'ENOENT' });
  fs.renameSync(file + '.old', file);
  assert.equal(state.isIdle(), true, '未发送的输入不能留下永久忙碌标记');
  state.submitted();
  append('task_started');
  append('task_complete');
  assert.equal(state.isIdle(), true, '日志恢复后正常提交和完成应恢复空闲');
});

test('rejected input can cancel only its own pending submission batch', t => {
  const { state, append } = fixture(t);
  state.submitted();
  const cancel = state.submitted(2);
  cancel();
  cancel();
  append('task_started');
  append('task_complete');
  assert.equal(state.isIdle(), true, '撤销被拒绝的批次应保留并完成此前已发送的输入');
});

test('accepted steering input completes within the current turn without another task_started', t => {
  const { state, append } = fixture(t);
  state.submitted();
  append('task_started');
  append('user_message');
  assert.equal(state.snapshot().turnActive, true);
  state.submitted();
  append('user_message');
  assert.equal(state.isIdle(), false, '追加指令接收后仍需等待当前轮次结束');
  append('task_complete');
  assert.equal(state.isIdle(), true, '同轮追加完成后不能留下虚假待执行输入');
});

test('completion cannot double-acknowledge a user message and clear a queued prompt', t => {
  const { state, append } = fixture(t);
  state.submitted();
  state.submitted();
  append('task_started', 'first');
  append('user_message', 'first');
  append('task_complete', 'first');
  assert.equal(state.isIdle(), false, '首轮的输入确认和完成只能确认同一条指令');
  append('task_started', 'second');
  append('user_message', 'second');
  append('task_complete', 'second');
  assert.equal(state.isIdle(), true);
});

test('several accepted inputs before the first start can finish within one turn', t => {
  const { state, append } = fixture(t);
  state.submitted(2);
  append('task_started');
  append('user_message');
  append('user_message');
  append('task_complete');
  assert.equal(state.isIdle(), true, '同轮接收的多条输入应全部按实际确认解除保护');
});
