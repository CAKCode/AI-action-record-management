'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCodexTerminalUi } = require('../src/codex-terminal-ui');
const { cliFrame } = require('./fixtures/codex-terminal-frames');
const { createCodexInputTracker } = require('../src/codex-terminal-input');
const { Terminal } = require('@xterm/xterm');

function fixture(t) {
  const ui = createCodexTerminalUi({ cols: 100, rows: 30 });
  t.after(() => ui.dispose());
  return { ui, async paint(frame) { ui.write(frame); await new Promise(resolve => ui.whenReady(resolve)); } };
}

test('current screen recovery preserves the latest content, colors, cursor and input modes', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('composer', { draft: 'old screen' }));
  const latest = '\x1b[?2004h' + cliFrame('composer', { draft: '最新进度' })
    .replace('最新进度', '\x1b[31m最新进度\x1b[0m');
  await paint(latest);
  const screen = await ui.screen();
  assert.ok(screen);
  assert.equal(screen.offset, Buffer.byteLength(cliFrame('composer', { draft: 'old screen' }) + latest));
  assert.ok(!screen.data.includes('old screen'), '恢复应只包含当前画面');
  const restored = new Terminal({ cols: screen.cols, rows: screen.rows, allowProposedApi: true });
  t.after(() => restored.dispose());
  await new Promise(resolve => restored.write(screen.data, resolve));
  const line = restored.buffer.active.getLine(26);
  assert.equal(line.translateToString(true), '› 最新进度');
  assert.equal(line.getCell(2).getFgColor(), 1, '画面恢复应保留文字颜色');
  assert.equal(restored.buffer.active.cursorY, 26);
  assert.equal(restored.buffer.active.cursorX, 6);
  assert.equal(restored.modes.bracketedPasteMode, true);
});

test('screen recovery captures its exact output boundary and avoids partial control sequences', async t => {
  const { ui, paint } = fixture(t);
  const first = cliFrame('composer', { draft: 'checkpoint' });
  ui.write(first);
  const capturing = ui.screen();
  ui.write(cliFrame('composer', { draft: 'later output' }));
  const screen = await capturing;
  assert.equal(screen.offset, Buffer.byteLength(first));
  assert.ok(screen.data.includes('checkpoint'));
  assert.ok(!screen.data.includes('later output'), '后续输出必须从快照对应的位置连续补发');
  await paint('\x1b[?20');
  assert.equal(await ui.screen(), null, '控制序列被截断时应保留原始回放');
  await paint('26h\x1b[Hpartial');
  assert.equal(await ui.screen(), null, '尚未完成的重绘不能作为恢复画面');
  await paint('\x1b[?2026l');
  assert.ok(await ui.screen(), '完整帧结束后恢复快照能力');
});

test('screen recovery never skips an unfinished Chinese or emoji code point', async () => {
  const text = Buffer.from('中文😀完成');
  for (let split = 1; split < text.length; split++) {
    const ui = createCodexTerminalUi({ cols: 40, rows: 4 });
    const restored = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
    try {
      const frame = Buffer.from('\x1b[?2026h\x1b[H\x1b[2Jready: \x1b[?25h\x1b[?2026l');
      ui.write(frame);
      await ui.screen();
      ui.write(text.subarray(0, split));
      const screen = await ui.screen();
      let complete = true;
      try { new TextDecoder('utf-8', { fatal: true }).decode(text.subarray(0, split)); }
      catch { complete = false; }
      if (!complete) assert.equal(screen, null, `第 ${split} 个字节尚未组成完整字符，不能跳过原始字节`);
      else {
        assert.ok(screen);
        await new Promise(resolve => restored.write(screen.data, resolve));
        await new Promise(resolve => restored.write(text.subarray(split), resolve));
        assert.equal(restored.buffer.active.getLine(0).translateToString(true), 'ready: 中文😀完成');
      }
      ui.write(text.subarray(split));
      const finished = await ui.screen();
      assert.ok(finished, '字符接收完整后应恢复当前画面快照能力');
    } finally { ui.dispose(); restored.dispose(); }
  }
});

test('plan confirmations protect execution while keeping navigation and cancellation local', async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  const flags = [];
  const accept = input => tracker.accept(input, { ui: ui.peek(), onSubmission: value => flags.push(value) });
  // 业务步骤：计划确认框选中清空上下文并执行。
  await paint(cliFrame('plan', { choice: 1 }));
  assert.equal(accept('\r'), 1);
  assert.deepEqual(flags.pop(), { maySwitchThread: true }, '执行确认必须在发送回车前保护线程切换');
  // 业务步骤：分次输入方向键和回车，切换至同线程执行选项。
  await paint(cliFrame('plan', { choice: 1 }));
  assert.equal(accept('\x1b[A'), 0);
  assert.equal(accept('\r'), 1);
  assert.deepEqual(flags.pop(), { maySwitchThread: false });
  await paint(cliFrame('plan'));
  assert.equal(accept('\x1b[B\x1b[B\r'), 0, '留在计划模式不能产生虚假执行');
  await paint(cliFrame('plan'));
  assert.equal(accept('2'), 1, '数字快捷键也必须保护执行');
  await paint(cliFrame('plan'));
  assert.equal(accept('\x1b'), 0, '退出计划菜单不应产生执行');
  assert.equal(tracker.isEmpty(), true, '取消菜单后应恢复原有空闲体验');
});

test('wrapped plan choices and footer on a narrow terminal still protect execution', async t => {
  const ui = createCodexTerminalUi({ cols: 20, rows: 30 });
  t.after(() => ui.dispose());
  // 业务步骤：窄终端将计划菜单和确认说明折行，依旧选择清空上下文并执行。
  ui.write(cliFrame('plan', { choice: 1 }));
  await new Promise(resolve => ui.whenReady(resolve));
  const flags = [];
  const count = createCodexInputTracker().accept('\r', { ui: ui.peek(), onSubmission: value => flags.push(value) });
  assert.equal(count, 1, '折行不能把执行确认误当成本地操作');
  assert.deepEqual(flags, [{ maySwitchThread: true }]);
});

test('resume picker search and cancellation are separate from the normal composer', async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  const submissions = [];
  const actions = [];
  const accept = input => tracker.accept(input, { ui: ui.peek(), onSubmission: value => submissions.push(value),
    onPickerAction: value => actions.push(value) });
  // 业务步骤：打开恢复选择器，搜索框即使带 › 光标也不是普通模型输入框。
  assert.equal(accept('/resume\r'), 1);
  assert.equal(submissions[0].pickerCommand, '/resume');
  await paint(cliFrame('resume'));
  assert.equal(ui.peek().resumePicker, true);
  assert.equal(ui.peek().composer, false);
  assert.equal(accept('search 123'), 0, '选择器搜索不会产生模型提交');
  await paint(cliFrame('resume', { draft: 'search' }));
  assert.equal(accept('\x1b'), 0);
  assert.equal(actions.at(-1), 'cancel');
  // 业务步骤：搜索被清空后仍在选择器内，随后选中会话会撤销取消意图。
  await paint(cliFrame('resume'));
  assert.equal(accept('\r'), 0);
  assert.equal(actions.at(-1), 'select');
  assert.equal(tracker.isEmpty(), true);
  await paint(cliFrame('composer'));
  assert.equal(ui.peek().alternateScreen, true, '原生 CLI 的普通输入框也可能保留 alternate screen');
  assert.equal(ui.peek().composer, true);
  assert.equal(accept('actual prompt\r'), 1, '退出选择器后恢复正常提交');
});

test('menu hints expire after one confirmation and a rendered composer ends the menu', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('menu'));
  assert.equal(ui.consumeHint().modal, true, '已渲染的模型菜单应识别为本地选择');
  assert.equal(ui.consumeHint(), null, '一次确认不能授权后续未知回车');
  await paint(cliFrame('reasoning'));
  assert.equal(ui.consumeHint().modal, true, '推理级别的 enter default 也是本地确认');
  await paint(cliFrame('composer'));
  assert.equal(ui.peek().modal, false);
  assert.equal(ui.peek().composerEmpty, true, '返回输入框后不应残留菜单状态');
});

test('only a rendered mention candidate makes Enter a completion', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('mention', { draft: 'inspect @src/codex' }));
  assert.equal(ui.peek().mentionCompletion, true);
  assert.equal(ui.peek().composerEmpty, false);
  await paint(cliFrame('mention', { draft: 'inspect @missing', selected: false })
    .replace('\x1b[H', '\x1b[H› earlier user prompt'));
  assert.equal(ui.peek().mentionCompletion, false, '没有候选项时回车仍可能提交模型输入');
});

test('split and incomplete terminal frames cannot reuse an earlier menu hint', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('menu'));
  await paint('\x1b[?2026h\x1b[2J\x1b[H');
  assert.equal(ui.peek(), null, '未完成重绘时保留未知输入保护');
  const frame = cliFrame('composer', { draft: 'recalled prompt' });
  for (const part of [frame.slice(0, 20), frame.slice(20, -3), frame.slice(-3)]) await paint(part);
  assert.equal(ui.peek().composer, true);
  assert.equal(ui.peek().modal, false);
});

for (const choice of [1, 2]) test(`input during a split redraw waits for the completed plan choice (${choice})`, async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  await paint(cliFrame('plan', { choice: 1 }));
  const frame = cliFrame('plan', { choice });
  const end = frame.lastIndexOf('\x1b[?2026l');
  let received = false;
  const flags = [];
  // 业务步骤：已显示计划菜单，下一次重绘分片到达时按回车。
  ui.write(frame.slice(0, end));
  ui.whenReady(inputUi => {
    received = true;
    tracker.accept('\r', { ui: inputUi.peek(), onSubmission: value => flags.push(value) });
  }, { completeFrame: true });
  await new Promise(resolve => ui.whenReady(resolve));
  assert.equal(received, false, '画面尚未完整时不能把确认误记为零次提交');
  // 业务步骤：重绘结束后按实际选项处理，后续输出不应推迟这个确认。
  ui.write(frame.slice(end));
  ui.write(cliFrame('composer'));
  await new Promise(resolve => ui.whenReady(resolve));
  assert.equal(received, true);
  assert.deepEqual(flags, choice === 1 ? [{ maySwitchThread: true }] : [], '执行需要保护，留在计划模式不会产生虚假提交');
});

test('interrupt cancels keys waiting for a complete redraw and does not wait for its end', async t => {
  const { ui, paint } = fixture(t);
  await paint('\x1b[?2026h\x1b[2J\x1b[H');
  let cancelled;
  let interrupted = false;
  // 业务步骤：普通输入等待重绘完成，随后用户中断本次操作。
  ui.whenReady(inputUi => { cancelled = inputUi === null; }, { completeFrame: true });
  ui.whenReady(() => { interrupted = true; }, { completeFrame: true, interrupt: true });
  assert.equal(cancelled, true, '未发送的按键应随中断取消');
  assert.equal(interrupted, true, 'CLI 未完成重绘也必须收到中断');
  await paint(cliFrame('composer'));
  assert.equal(cancelled, true, '恢复画面后不能补发已取消的按键');
});

test('complete frame boundaries release input even when every chunk starts another redraw', async t => {
  const { ui, paint } = fixture(t);
  const frame = cliFrame('plan', { choice: 1 });
  const end = frame.lastIndexOf('\x1b[?2026l');
  let delivered = false;
  await paint(frame.slice(0, end));
  ui.whenReady(inputUi => {
    delivered = true;
    assert.equal(inputUi.peek().executesTurn, true, '按键需要已完成画面的确认信息');
    inputUi.consumeHint();
  }, { completeFrame: true });
  // 业务步骤：每块数据都结束上一帧并开始下一帧，输出持续不停顿。
  for (let index = 0; index < 5; index++) await paint(frame.slice(end) + frame.slice(0, end));
  assert.equal(delivered, true, '完整画面已经出现，不能一直等待数据块恰好以画面结束');
  assert.equal(ui.peek(), null, '新画面仍未完成时不能授权空闲移交');
});

test('frame-boundary and chunk callbacks share one confirmation', async t => {
  const { ui, paint } = fixture(t);
  const frame = cliFrame('plan', { choice: 1 });
  const end = frame.lastIndexOf('\x1b[?2026l');
  const hints = [];
  await paint(frame.slice(0, end));
  ui.whenReady(inputUi => { hints.push(Boolean(inputUi.peek())); inputUi.consumeHint(); }, { completeFrame: true });
  // 业务步骤：上一块之后的按键先消费确认，本块之后的按键不能重复消费同一帧。
  ui.write(frame.slice(end));
  ui.whenReady(inputUi => { hints.push(Boolean(inputUi.peek())); }, { completeFrame: true });
  await new Promise(resolve => ui.whenReady(resolve));
  assert.deepEqual(hints, [true, false], '解析回调不能复活已经消费的确认');
});

for (const chunks of [
  ['\x1b]0;Working\x07'],
  ['\x1b]0;Work', 'ing\x1b', '\\'],
  ['\x1b[6n', '\x1b[c'],
  ['\x1b[0m'],
  ['\x1b[?2026h\x1b]0;Working\x07\x1b[?2026l'],
  ['\x1b[?2026h', '\x1b]0;Working\x07', '\x1b[?2026l'],
  ['\x1b[?2026h\x1b[?2026l'],
]) test(`nonvisual output preserves a consumed confirmation (${JSON.stringify(chunks)})`, async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  const counts = [];
  const enter = () => ui.whenReady(inputUi => {
    counts.push(tracker.accept('\r', { ui: inputUi.peek() }));
    inputUi.consumeHint();
  }, { completeFrame: true });
  // 业务步骤：原生计划菜单完成一次执行确认，随后仅收到标题等非画面输出。
  await paint(cliFrame('plan', { choice: 0 }));
  enter();
  for (const chunk of chunks) await paint(chunk);
  enter();
  assert.deepEqual(counts, [1, 0], '同一画面的确认不能因元数据输出被重复记为提交');
  // 业务步骤：相同菜单的重复重绘不代表新交互，不能复活已经消费的确认。
  await paint(cliFrame('plan', { choice: 0 }));
  enter();
  assert.deepEqual(counts, [1, 0, 0]);
  // 业务步骤：离开菜单后再进入新的确认交互，正常提供下一次确认。
  await paint(cliFrame('composer'));
  await paint(cliFrame('plan', { choice: 0 }));
  enter();
  assert.deepEqual(counts, [1, 0, 0, 1], '新的确认交互仍应正常执行');
});

test('nonvisual output preserves navigation before a plan confirmation', async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  const flags = [];
  await paint(cliFrame('plan', { choice: 1 }));
  // 业务步骤：先切换至同线程执行选项，再收到标题更新，最后回车确认。
  ui.whenReady(inputUi => tracker.accept('\x1b[A', { ui: inputUi.peek() }), { completeFrame: true });
  await paint('\x1b]0;Working\x07');
  ui.whenReady(inputUi => tracker.accept('\r', { ui: inputUi.peek(), onSubmission: flag => flags.push(flag) }),
    { completeFrame: true });
  assert.deepEqual(flags, [{ maySwitchThread: false }], '标题更新不能重置已经发送给 CLI 的菜单导航');
});

test('title updates after resize cannot renew confirmation or validate the old layout', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('plan', { choice: 0 }));
  ui.consumeHint();
  // 业务步骤：已消费确认后改变尺寸，CLI 此时只更新标题，尚未完成新尺寸重绘。
  ui.resize(120, 40);
  await paint('\x1b]0;Working\x07');
  ui.whenReady(inputUi => { assert.equal(inputUi.peek(), null, '尺寸变化不能让标题更新复活确认'); },
    { completeFrame: true });
  assert.equal(ui.peek(), null, '原生新布局尚未绘制时不能授权空闲移交');
  await paint(cliFrame('composer'));
  assert.equal(ui.peek()?.composerEmpty, true, '新尺寸的实际重绘完成后恢复布局查询');
});

test('an identical native redraw validates resized geometry without renewing confirmation', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('composer'));
  // 业务步骤：本地 resize 使布局暂时失效，原生随后完成同一输入框的重绘。
  ui.resize(120, 40);
  assert.equal(ui.peek(), null);
  await paint(cliFrame('composer'));
  assert.equal(ui.peek()?.composerEmpty, true, '原生重绘确认尺寸后应恢复空闲布局查询');
  await paint(cliFrame('plan', { choice: 0 }));
  ui.consumeHint();
  ui.resize(140, 45);
  await paint(cliFrame('plan', { choice: 0 }));
  assert.equal(ui.peek(), null, '尺寸重绘只确认布局，不产生第二次执行确认');
});

test('Plan confirmation remains consumed across wrapping and selection redraws until the interaction exits', async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  const counts = [];
  const enter = () => ui.whenReady(inputUi => {
    counts.push(tracker.accept('\r', { ui: inputUi.peek(), onHintConsumed: () => inputUi.consumeHint() }));
  }, { completeFrame: true });
  await paint(cliFrame('plan', { choice: 0 }));
  enter();
  // 业务步骤：同一计划已确认执行，改变列宽和选项高亮仍属于原来的交互。
  for (const [cols, choice] of [[20, 0], [100, 1], [30, 0]]) {
    ui.resize(cols, 30);
    await paint(cliFrame('plan', { choice }));
    enter();
  }
  assert.deepEqual(counts, [1, 0, 0, 0], '执行确认不能随折行或高亮变化重新获得提交资格');
  // 业务步骤：离开计划菜单再进入新的计划，恢复正常确认。
  await paint(cliFrame('composer'));
  await paint(cliFrame('plan', { choice: 0 }));
  enter();
  assert.deepEqual(counts, [1, 0, 0, 0, 1], '真实的新交互仍应正常执行');
});

test('an unconfirmed Plan can still navigate and execute after narrow-window reflow', async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  const flags = [];
  await paint(cliFrame('plan', { choice: 1 }));
  // 业务步骤：尚未确认的计划缩窄并重绘，随后切换选项并确认执行。
  ui.resize(20, 30);
  await paint(cliFrame('plan', { choice: 1 }));
  ui.whenReady(inputUi => {
    assert.equal(tracker.accept('\x1b[A\r', { ui: inputUi.peek(), onSubmission: value => flags.push(value) }), 1);
  }, { completeFrame: true });
  assert.deepEqual(flags, [{ maySwitchThread: false }], '布局变化不能吞掉尚未使用的真实执行确认');
});

test('temporarily cropped Plan content cannot renew confirmation when the window expands', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('plan'));
  ui.consumeHint();
  // 业务步骤：已消费的计划缩到标题不可见，随后再次放大恢复完整菜单。
  for (const rows of [5, 8]) {
    ui.resize(20, rows);
    await paint(cliFrame('plan'));
    ui.resize(100, 30);
    await paint(cliFrame('plan'));
    assert.equal(ui.peek(), null, '临时无法识别标题不能被当作退出旧交互');
  }
  await paint(cliFrame('composer'));
  await paint(cliFrame('plan'));
  assert.equal(ui.peek()?.executesTurn, true, '真正离开后进入新计划应恢复确认');
});

for (const kind of ['menu', 'reasoning', 'resume', 'composer']) test(`a native redraw restores local UI after input (${kind})`, async t => {
  const { ui, paint } = fixture(t);
  const frame = cliFrame(kind);
  await paint(frame);
  ui.consumeHint();
  // 业务步骤：消费旧提示后仅更新标题，不能提前把旧界面当作新的输入状态。
  await paint('\x1b[?2026h\x1b]0;Working\x07\x1b[?2026l');
  assert.equal(ui.peek(), null, '元数据刷新不能复活已消费的提示');
  // 业务步骤：原生确实重绘了本地菜单或输入框，允许继续原有交互和空闲移交。
  await paint(frame);
  assert.ok(ui.peek(), '真实重绘后的本地界面应恢复正常交互');
  assert.equal(ui.peek().composerEmpty, kind === 'composer');
});

for (const refresh of ['\x1b]0;Working\x07', '\x1b[?2026h\x1b]0;Working\x07\x1b[?2026l',
  '\x1b[?2026h\x1b[?2026l']) test(`metadata cannot validate resized geometry (${JSON.stringify(refresh)})`, async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('composer'));
  // 业务步骤：尺寸变化之后仅刷新元数据，尚未绘制新尺寸输入框。
  ui.resize(120, 40);
  await paint(refresh);
  assert.equal(ui.peek(), null, '同步边界和元数据本身不能证明新布局已绘制');
  await paint(cliFrame('composer'));
  assert.equal(ui.peek()?.composerEmpty, true, '真正重绘之后恢复空闲布局查询');
});

test('unframed visual changes refresh a consumed menu hint', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('menu'));
  ui.consumeHint();
  // 业务步骤：CLI 不带同步重绘标记更新了实际菜单内容，仍需识别新的本地确认。
  await paint(cliFrame('reasoning').replace('\x1b[?2026h', '').replace('\x1b[?2026l', ''));
  assert.equal(ui.peek()?.modal, true, '实际菜单变化应刷新提示');
  assert.equal(createCodexInputTracker().accept('\r', { ui: ui.peek() }), 0, '新的本地菜单确认不能产生虚假模型提交');
});

test('unframed cursor changes refresh the composer layout', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('composer', { draft: 'existing text' }));
  assert.equal(ui.peek().composerEmpty, false);
  // 业务步骤：没有新正文或同步标记时，仅移动光标，布局查询也应反映当前位置。
  await paint('\x1b[27;3H');
  assert.equal(ui.peek().composerEmpty, true, '光标变化不能被当作无画面变化的元数据');
});

test('input received after a chunk uses its last frame rather than an earlier boundary', async t => {
  const { ui, paint } = fixture(t);
  const flags = [];
  // 业务步骤：单个数据块包含先执行、后留在计划模式的两个画面，然后才收到回车。
  ui.write(cliFrame('plan', { choice: 1 }) + cliFrame('plan', { choice: 2 }));
  ui.whenReady(inputUi => createCodexInputTracker().accept('\r', {
    ui: inputUi.peek(), onSubmission: flag => flags.push(flag),
  }), { completeFrame: true });
  await new Promise(resolve => ui.whenReady(resolve));
  assert.deepEqual(flags, [], '不能提前用本块更早的画面解释其后收到的按键');
  await paint(cliFrame('composer'));
});

test('completed composers are observed during continuous redraws', async t => {
  const observations = [];
  const ui = createCodexTerminalUi({ cols: 100, rows: 30, onHint: hint => observations.push(hint) });
  t.after(() => ui.dispose());
  const frame = cliFrame('composer');
  const end = frame.lastIndexOf('\x1b[?2026l');
  // 业务步骤：原生输入框完成重绘后立即开始下一帧，取消选择器的证据仍需交给观察器。
  ui.write(frame.slice(0, end));
  ui.write(frame.slice(end) + frame.slice(0, end));
  await new Promise(resolve => ui.whenReady(resolve));
  assert.ok(observations.some(hint => hint?.composer), '不能因分包丢掉原生输入框已返回的证据');
  assert.equal(ui.peek(), null, '布局查询仍然等待当前画面完整');
});

test('resize and disposal invalidate hints and release queued input callbacks', async t => {
  const { ui, paint } = fixture(t);
  await paint(cliFrame('menu'));
  ui.resize(120, 40);
  assert.equal(ui.peek(), null);
  let released = false;
  ui.write(cliFrame('composer'));
  ui.whenReady(() => { released = true; });
  ui.dispose();
  assert.equal(released, true, '退出不能遗留等待解析的输入回调');
  assert.equal(ui.peek(), null);
});

test('a visible multiline composer cannot be mistaken for a menu described in history', async t => {
  const { ui, paint } = fixture(t);
  await paint('\x1b[?2026h\x1b[2J\x1b[H› old input\r\nenter select · esc back'
    + '\x1b[26;1H› first line\x1b[27;3Hsecond line\x1b[?25h\x1b[?2026l');
  assert.equal(ui.peek().modal, false, '历史文字不能授权忽略当前多行输入');
});

test('later output does not postpone an input already waiting for its preceding frame', async t => {
  const { ui } = fixture(t);
  let received = false;
  ui.write(cliFrame('menu'));
  ui.whenReady(inputUi => {
    received = true;
    assert.equal(ui.peek(), null, '尚未解析的后续输出不能作为当前画面');
    assert.equal(inputUi?.peek()?.modal, true, '按键应使用它收到之前的已解析菜单画面');
  });
  ui.write(cliFrame('composer'));
  await new Promise(resolve => ui.whenReady(resolve));
  assert.equal(received, true, '连续输出不能饿死中断或普通输入');
});

test('a later Plan interaction cannot erase the confirmation associated with an earlier input', async t => {
  const { ui } = fixture(t);
  const tracker = createCodexInputTracker();
  const flags = [];
  // 业务步骤：确认按键先到，随后退出旧菜单，再进入下一次计划确认。
  ui.write(cliFrame('plan', { choice: 1 }));
  ui.whenReady(inputUi => {
    assert.equal(tracker.accept('\r', { ui: inputUi?.peek(), onSubmission: value => flags.push(value) }), 1,
      '执行确认不能因后续重绘而丢失提交保护');
    inputUi.consumeHint();
  });
  ui.write(cliFrame('composer') + cliFrame('plan', { choice: 0 }));
  await new Promise(resolve => ui.whenReady(resolve));
  assert.deepEqual(flags, [{ maySwitchThread: true }]);
  assert.equal(ui.peek().executesTurn, true, '消费旧交互的提示不能清掉后续新交互');
});

test('inputs waiting on one frame share a single confirmation hint', async t => {
  const { ui } = fixture(t);
  const tracker = createCodexInputTracker();
  const counts = [];
  // 业务步骤：同一画面后的第一次回车完成菜单，第二次历史输入仍应建立保护。
  ui.write(cliFrame('menu'));
  ui.whenReady(inputUi => {
    counts.push(tracker.accept('\r', { ui: inputUi?.peek() }));
    inputUi?.consumeHint();
  });
  ui.whenReady(inputUi => { counts.push(tracker.accept('\x1b[A\r', { ui: inputUi?.peek() })); });
  ui.write(cliFrame('composer'));
  await new Promise(resolve => ui.whenReady(resolve));
  assert.deepEqual(counts, [0, 1], '旧菜单确认只能被消费一次');
});

test('resizing preserves queued confirmations while invalidating the current layout', async t => {
  const { ui } = fixture(t);
  const tracker = createCodexInputTracker();
  const submissions = [];
  // 业务步骤：确认清空上下文并执行的回车已排队，再调整窗口尺寸。
  ui.write(cliFrame('plan', { choice: 1 }));
  ui.whenReady(inputUi => {
    assert.equal(ui.peek(), null, '尺寸变化后旧布局不能授权空闲移交');
    assert.equal(tracker.accept('\r', { ui: inputUi.peek(), onSubmission: flags => submissions.push(flags) }), 1,
      '已收到的执行确认不能因尺寸变化漏掉保护');
    inputUi.consumeHint();
  });
  ui.resize(20, 12);
  ui.write(cliFrame('composer'));
  await new Promise(resolve => ui.whenReady(resolve));
  assert.deepEqual(submissions, [{ maySwitchThread: true }]);
  assert.equal(ui.peek().composer, true, '旧画面先解析，再按新尺寸解析输入框');
});

test('resize retains one interaction hint until a fresh frame without reusing confirmations', async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  // 业务步骤：菜单已渲染，缩小窗口后在 CLI 重绘前确认执行。
  await paint(cliFrame('plan', { choice: 1 }));
  ui.resize(30, 20);
  assert.equal(ui.peek(), null, '布局变化后不能继续使用旧光标坐标');
  ui.whenReady(inputUi => {
    assert.equal(tracker.accept('\r', { ui: inputUi.peek() }), 1, '重绘前的真实确认仍应受保护');
    inputUi.consumeHint();
  });
  ui.resize(100, 30);
  ui.whenReady(inputUi => {
    assert.equal(inputUi.peek(), null, '连续调整尺寸不能复活已消费的确认');
  });
  await paint(cliFrame('composer'));
  assert.equal(ui.peek().composerEmpty, true, '新尺寸的输入框仍应恢复原有空闲行为');
});

test('resume picker distinguishes an empty result set from a selectable session', async t => {
  const { ui, paint } = fixture(t);
  const tracker = createCodexInputTracker();
  const actions = [];
  // 业务步骤：恢复选择器搜索无结果，连续回车不会选中任何会话。
  await paint(cliFrame('resume', { draft: 'no matches', selected: false }));
  assert.equal(ui.peek().resumeEmpty, true);
  assert.equal(tracker.accept('\r\r', { ui: ui.peek(), onPickerAction: value => actions.push(value) }), 0);
  assert.deepEqual(actions, [], '空列表的回车不能锁死取消');
  assert.equal(tracker.isEmpty(), true, '无效确认不能生成模型草稿');
  // 业务步骤：清空搜索出现候选项后，真实选择仍需保留线程切换保护。
  await paint(cliFrame('resume'));
  assert.equal(ui.peek().resumeEmpty, false);
  tracker.accept('\r', { ui: ui.peek(), onPickerAction: value => actions.push(value) });
  assert.deepEqual(actions, ['select']);
});

for (const cols of [20, 25]) test(`clipped empty-picker text still permits cancellation at ${cols} columns`, async t => {
  const ui = createCodexTerminalUi({ cols, rows: 32 });
  t.after(() => ui.dispose());
  // 业务步骤：原生窄窗口截断空结果文案，但保留底部的 0 / 0 计数。
  ui.write(cliFrame('resume', { draft: 'no matches', selected: false })
    .replace('No results for your search', 'No results for your search'.slice(0, cols - 4))
    .replace('\x1b[29;1H', '\x1b[28;1H── 0 / 0 · 100% ─\x1b[29;1H'));
  await new Promise(resolve => ui.whenReady(resolve));
  assert.equal(ui.peek().resumePicker, true);
  assert.equal(ui.peek().resumeEmpty, true, '不能依赖空结果提示完整可见');
  const actions = [];
  createCodexInputTracker().accept('\r', { ui: ui.peek(), onPickerAction: action => actions.push(action) });
  assert.deepEqual(actions, [], '空列表回车不能留下选中会话的状态');
});
