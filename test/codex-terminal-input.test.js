'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCodexInputTracker } = require('../src/codex-terminal-input');

test('local commands and their menu selection do not create pending model input', () => {
  const tracker = createCodexInputTracker();
  for (const chunk of ['/mo', 'del', '\r', '\x1b[B', '\r', '/status\r', '/model example\r']) {
    assert.equal(tracker.accept(chunk, { ui: { modal: true } }), 0);
  }
  assert.equal(tracker.accept('continue the task\r'), 1);
  assert.equal(tracker.accept('/review\r/compact\r/unknown\r'), 3);
});

test('fragmented bracketed paste retains multiline input until the final Enter', () => {
  const tracker = createCodexInputTracker();
  for (const chunk of ['\x1b[2', '00~first line\n', 'second line\x1b', '[201~']) {
    assert.equal(tracker.accept(chunk), 0);
  }
  assert.equal(tracker.accept('\r'), 1);
  assert.equal(tracker.accept('\r\n'), 0);
});

for (const [prefix, expectedInterrupt] of [
  ['\x1b[200~partial paste', '\x1b[201~\x03'],
  ['\x1b[200~partial paste\x1b[20', '1~\x03'],
  ['\x1b[200~partial paste\x1b[201', '~\x03'],
  ['\x1b[2', '00~\x1b[201~\x03'],
]) test(`interrupt repairs the delivered paste prefix ${JSON.stringify(prefix)}`, () => {
  const tracker = createCodexInputTracker();
  tracker.accept(prefix);
  // 业务步骤：部分粘贴已送达原生 CLI，结束标记随后被中断取消。
  const restore = tracker.checkpoint();
  assert.equal(tracker.interrupt(), expectedInterrupt, '必须先闭合已送达的协议，再发送真正的 Ctrl+C');
  assert.equal(tracker.isEmpty(), true, '取消粘贴不能留下永久非空状态');
  // 业务步骤：PTY 写入失败时恢复跟踪，重试仍需从同一协议位置闭合。
  restore();
  assert.equal(tracker.interrupt(), expectedInterrupt);
  assert.equal(tracker.accept('/model\r'), 0, '中断后本地命令不能被继续当作粘贴内容');
  assert.equal(tracker.accept('next model input\r'), 1, '下一条真实指令仍应正常建立保护');
});

test('interrupting a picker paste also records its cancellation without a fresh hint', () => {
  const tracker = createCodexInputTracker();
  tracker.accept('\x1b[200~search', { ui: { resumePicker: true } });
  const actions = [];
  assert.equal(tracker.interrupt({ onPickerAction: action => actions.push(action) }), '\x1b[201~\x03');
  assert.deepEqual(actions, ['cancel'], '粘贴闭合后的 Ctrl+C 应退出原生选择器');
  assert.equal(tracker.isEmpty(), true);
});

for (const chunks of [
  ['\x1b[200~first\r\nsecond\x1b[201~'],
  ['\x1b[2', '00~first', '\r', '\nsecond\x1b[20', '1~'],
]) test(`resume search paste never confirms a selection (${chunks.length} chunks)`, () => {
  const tracker = createCodexInputTracker();
  const actions = [];
  // 业务步骤：在恢复选择器粘贴含 CRLF 的搜索文本，包含分片的边界标记。
  for (let index = 0; index < chunks.length; index++) {
    assert.equal(tracker.accept(chunks[index], { ui: index === 0 ? { resumePicker: true } : null,
      onPickerAction: value => actions.push(value) }), 0);
  }
  assert.deepEqual(actions, [], '粘贴中的换行不得成为选中或取消会话的按键');
  assert.equal(tracker.isEmpty(), true, '搜索内容不能遗留为模型草稿');
  tracker.accept('\x1b', { ui: { resumePicker: true }, onPickerAction: value => actions.push(value) });
  assert.deepEqual(actions, ['cancel'], '粘贴结束后恢复正常取消');
});

test('a real Enter immediately after a fragmented picker paste still confirms selection', () => {
  const tracker = createCodexInputTracker();
  const actions = [];
  tracker.accept('\x1b[200~first\r\nsecond', { ui: { resumePicker: true }, onPickerAction: value => actions.push(value) });
  // 业务步骤：闭合粘贴标记后立即按回车，再输入真正的模型指令。
  const count = tracker.accept('\x1b[201~\ractual prompt\r', { onPickerAction: value => actions.push(value) });
  assert.deepEqual(actions, ['select'], '只有粘贴外的真实回车才选择会话');
  assert.equal(count, 1, '选择后的模型指令应正常建立保护');
});

for (const chunks of [['\x1b', '\x1b'], ['\x1b\x1b']]) test(`rapid picker cancellation leaves no pending escape (${chunks.length} chunks)`, () => {
  const tracker = createCodexInputTracker();
  const actions = [];
  // 业务步骤：第一次 Esc 后尚未收到新画面，第二次 Esc 继续取消选择器。
  for (let index = 0; index < chunks.length; index++) tracker.accept(chunks[index], {
    ui: index === 0 ? { resumePicker: true } : null, onPickerAction: action => actions.push(action),
  });
  assert.ok(actions.length > 0 && actions.every(action => action === 'cancel'), '连续 Esc 都属于取消操作');
  assert.equal(tracker.isEmpty(), true, '取消不能残留未完成转义而阻塞到期续行');
});

test('picker cancellation observations preserve a real composer draft and pasted input', () => {
  const tracker = createCodexInputTracker();
  tracker.accept('\x1b', { ui: { resumePicker: true } });
  // 业务步骤：取消之后立刻粘贴真正的模型指令，随后才收到输入框画面。
  tracker.accept('\x1b[200~actual draft');
  tracker.observeUi({ composer: true, resumePicker: false });
  assert.equal(tracker.isEmpty(), false, '确认退出选择器不能清空真实草稿或粘贴状态');
  assert.equal(tracker.accept('\x1b[201~\r'), 1, '真实输入仍应正常提交并建立保护');
});

test('editing and cancelling local input preserve subsequent prompt detection', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('/modex\x7fl\r'), 0);
  assert.equal(tracker.accept('abandoned prompt\x15/model\r'), 0);
  assert.equal(tracker.accept('\x03next prompt\r'), 1);
  assert.equal(tracker.accept('中文😀\x7f\r'), 1);
});

test('history navigation and uncertain edits remain protected as potential model input', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('/status\r'), 0);
  assert.equal(tracker.accept('\x1b[A\r'), 1);
  assert.equal(tracker.accept('/model\x1b[D\r'), 1);
  assert.equal(tracker.accept('x'.repeat(2048) + '\r'), 1);
  assert.equal(tracker.accept('\x1b[200~/model\nprompt\x1b[201~\r'), 1);
});

test('terminal focus and device responses do not obscure local commands', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('\x1b[I\x1b[?1;2c\x1b[12;34R/model\r'), 0);
  assert.equal(tracker.accept('\x1b[B\rnext prompt\r', { ui: { modal: true } }), 1);
});

for (const chunks of [
  ['\x1b[I'], ['\x1b[O'], ['\x1b[?1;2c'], ['\x1b[12;34R'],
  ['\x1b[?1;', '2c'], ['\x1b[12;', '34R'], ['\x1b[I\x1b[?1;2c\x1b[12;34R'],
]) test(`terminal protocol input preserves the confirmation hint (${JSON.stringify(chunks)})`, () => {
  const tracker = createCodexInputTracker();
  const ui = { modal: true, planChoices: ['Yes, implement this plan'], selectedChoice: 0 };
  let consumed = false;
  const options = { ui, onHintConsumed() { consumed = true; } };
  // 业务步骤：焦点、设备或光标应答到达，包含分片和合并的应答。
  for (const chunk of chunks) assert.equal(tracker.accept(chunk, options), 0);
  assert.equal(consumed, false, '终端协议消息不能代替用户消费确认');
  // 业务步骤：随后真实回车执行计划，仍应建立执行保护并消费一次提示。
  assert.equal(tracker.accept('\r', options), 1);
  assert.equal(consumed, true);
});

test('protocol responses mixed with menu navigation preserve the pending choice', () => {
  const tracker = createCodexInputTracker();
  const ui = { modal: true, planChoices: ['Yes, implement this plan', 'Yes, clear context and implement'], selectedChoice: 1 };
  let consumed = false;
  const flags = [];
  const options = { ui, onHintConsumed() { consumed = true; }, onSubmission: flag => flags.push(flag) };
  // 业务步骤：焦点应答和上方向键在同一批到达，只改变选项，不消费确认。
  tracker.accept('\x1b[I\x1b[A', options);
  assert.equal(consumed, false);
  assert.equal(tracker.accept('\x1b[12;34R\r', options), 1);
  assert.deepEqual(flags, [{ maySwitchThread: false }], '协议应答后的回车应按用户选中的选项执行');
  assert.equal(consumed, true);
});

for (const chunks of [
  ['\x1b]10;rgb:ffff/ffff/ffff\x1b\\'],
  ['\x1b]11;rgb:0000/0000/0000\x07'],
  ['\x1b]12;rgb:ff/ff/ff\x1b\\'],
  ['\x1b]4;15;rgb:ffff/ffff/ffff\x07'],
  ['\x1b]', '10;rgb:ffff/', 'ffff/ffff', '\x1b', '\\'],
  ['\x1b]11;rgb:0000/', '0000/0000', '\x07'],
  ['\x1b]10;rgb:ffff/ffff/ffff\x1b\\\x1b]11;rgb:0000/0000/0000\x1b\\'],
]) test(`automatic color replies preserve drafts and confirmations (${JSON.stringify(chunks)})`, () => {
  const tracker = createCodexInputTracker();
  const ui = { modal: true, planChoices: ['Yes, implement this plan'], selectedChoice: 0 };
  let consumed = false;
  const options = { ui, onHintConsumed() { consumed = true; } };
  // 业务步骤：浏览器回传完整或分片的颜色应答，包含 BEL、ST 和连续多条应答。
  for (const chunk of chunks) assert.equal(tracker.accept(chunk, options), 0);
  assert.equal(consumed, false, '颜色应答不能消费真实确认');
  assert.equal(tracker.isEmpty(), true, '协议正文不能遗留为用户草稿');
  assert.equal(tracker.accept('\r', options), 1, '应答后的真实确认仍需建立执行保护');
  assert.equal(consumed, true);
  // 业务步骤：本地命令输入到一半时收到同一应答，继续输入仍是原命令。
  const local = createCodexInputTracker();
  local.accept('/mo');
  for (const chunk of chunks) local.accept(chunk);
  assert.equal(local.accept('del\r'), 0, '协议不能污染真实命令草稿');
});

test('color-like user text and unknown OSC input retain normal submission protection', () => {
  const tracker = createCodexInputTracker();
  // 业务步骤：普通文字和括号粘贴中的颜色文本属于用户输入，不能被当作自动应答忽略。
  assert.equal(tracker.accept('rgb:ffff/ffff/ffff\r'), 1);
  assert.equal(tracker.accept('\x1b[200~\x1b]10;rgb:ffff/ffff/ffff\x1b\\\x1b[201~\r'), 1);
  assert.equal(tracker.accept('\x1b]10;unexpected value\x07\r'), 1, '未知协议保留保守的执行保护');
  assert.equal(tracker.accept('\x1b]10;' + 'x'.repeat(5000) + '\r'), 1, '异常长或不完整输入不能无限吞掉后续回车');
});

test('a rejected color reply fragment restores its parser position for retry', () => {
  const tracker = createCodexInputTracker();
  tracker.accept('\x1b]10;rgb:ffff/');
  const restore = tracker.checkpoint();
  // 业务步骤：应答后半段未送达时回滚，重试仍应完整结束同一协议。
  tracker.accept('ffff/ffff\x1b\\');
  restore();
  tracker.accept('ffff/ffff\x1b\\');
  assert.equal(tracker.isEmpty(), true, '重试不能留下协议残片或虚假草稿');
  assert.equal(tracker.accept('/model\r'), 0);
});

for (const newline of ['\n', '\x1b\r', '\x1b[13;2u', '\x1b[13;3u', '\x1b[27;2;13~']) {
  test(`editing newline ${JSON.stringify(newline)} does not submit the multiline draft`, () => {
    const tracker = createCodexInputTracker();
    assert.equal(tracker.accept('first line'), 0);
    for (const chunk of newline) assert.equal(tracker.accept(chunk), 0, '分片的换行按键不应创建执行保护');
    assert.equal(tracker.accept('second line\r'), 1);
  });
}

test('Tab protects queued prompts while leaving local completion and idle Tab intact', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('queued prompt\t', { running: true }), 1);
  assert.equal(tracker.accept('steer current turn\r', { running: true }), 1);
  assert.equal(tracker.accept('inspect @file\t', { running: true }), 0);
  assert.equal(tracker.accept('\r', { running: true }), 1, '补全后回车仅提交一次');
  assert.equal(tracker.accept('/model\t\r', { running: true }), 0);
  assert.equal(tracker.accept('idle draft\t', { running: false }), 0);
  assert.equal(tracker.accept('\r'), 1);
});

test('uncertain edits or dismissed menus cannot hide a potentially queued prompt', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('inspect @file\x1b[D\t', { running: true }), 1);
  assert.equal(tracker.accept('/model\r\x1bnext prompt\t', { running: true }), 1);
  assert.equal(tracker.accept('inspect @file\x1b\t', { running: true }), 1);
});

test('Ctrl+U clears the current line while preserving earlier lines for queueing', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('keep this line\nremove this line\x15\t', { running: true }), 1);
  assert.equal(tracker.accept('remove entire line\x15\r'), 0);
  assert.equal(tracker.accept('keep this line\nsecond line\x1b[D\x15\t', { running: true }), 1,
    '光标位置不确定时不能把整个多行草稿视为空输入');
});

test('Tab-completed local commands and nested menu confirmations do not submit model input', () => {
  const tracker = createCodexInputTracker();
  for (const chunk of ['/di', '\t', '\r', '/mo', '\t', '\r', '\x1b[B\r', '\x1b[B\r', '\x1b[B\r']) {
    assert.equal(tracker.accept(chunk, { ui: chunk.startsWith('\x1b') ? { modal: true } : null }), 0,
      '补全的本地命令与已渲染的多层菜单确认不能占用执行保护');
  }
  assert.equal(tracker.accept('next model prompt\r'), 1, '退出菜单后普通提示词仍必须受保护');
  assert.equal(tracker.accept('queued prompt\t', { running: true }), 1);
  assert.equal(tracker.accept('/d\t\r'), 1, '不能根据单字母前缀猜测实际补全的命令');
});

test('history submissions after local menus remain protected without a fresh menu hint', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('/model\r'), 0);
  for (let index = 0; index < 3; index++) {
    assert.equal(tracker.accept('\x1b[B\r', { ui: { modal: true } }), 0);
  }
  assert.equal(tracker.accept('\x1b[A\x1b[A\r'), 1, '菜单结束后的历史提示词回车必须建立执行保护');
  assert.equal(tracker.accept('\x1b[B\r\x1b[A\r', { ui: { modal: true } }), 1,
    '同一批输入中只能将一次回车当作已确认的菜单选择');
});

test('Enter dispatches a local command prefix and preserves a completed mention for real submission', () => {
  const tracker = createCodexInputTracker();
  assert.equal(tracker.accept('/di\r'), 0, '直接回车选择本地命令不能创建模型提交');
  assert.equal(tracker.accept('inspect @src/codex\r', { ui: { mentionCompletion: true } }), 0);
  assert.equal(tracker.accept('\r'), 1, '补全后的第二次回车必须提交提示词');
  assert.equal(tracker.accept('inspect @missing\r'), 1, '未确认存在候选项时不能吞掉真实提交');
  assert.equal(tracker.accept('ordinary prompt\r', { ui: { mentionCompletion: true } }), 1,
    '旧补全提示不能吞掉已离开引用位置的普通提交');
});
