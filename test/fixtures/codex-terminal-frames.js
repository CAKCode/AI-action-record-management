'use strict';

// Relevant VT rows from Codex 0.169.0, retaining cursor and draw boundaries.
function cliFrame(kind, { draft = '', selected = true, choice = 0 } = {}) {
  const start = '\x1b[?2026h\x1b[2J\x1b[H';
  const end = '\x1b[?2026l';
  if (kind === 'resume') return '\x1b[?1049h' + start + 'Resume a previous session\r\n'
    + 'Type to search\r\n› ' + draft + '\r\n\r\n  ' + (selected ? 'Saved session' : 'No results for your search') + '\r\n'
    + '\x1b[29;1Henter resume · esc ' + (draft ? 'clear search' : 'exit') + '\x1b[3;' + (3 + draft.length) + 'H\x1b[?25h' + end;
  if (kind === 'plan') return start + 'Implement this plan?\r\n'
    + ['Yes, implement this plan', 'Yes, clear context and implement', 'No, stay in Plan mode']
      .map((label, index) => (index === choice ? '› ' : '  ') + (index + 1) + '. ' + label + '\r\n').join('')
    + 'enter confirm · esc back\x1b[?25l' + end;
  if (kind === 'menu' || kind === 'reasoning') return start
    + (kind === 'reasoning' ? 'Select Reasoning Level for GPT-5.5' : 'Select model')
    + '\r\n› 1. Current option\r\n  2. Other option\r\n'
    + (kind === 'reasoning' ? 'enter default · s session · esc back' : 'enter select · esc back')
    + '\x1b[?25l' + end;
  const popup = kind === 'mention' ? '\x1b[18;1HMentions\x1b[20;1H'
    + (selected ? '› codex-terminal.js src/ File' : '  no matches')
    + '\x1b[25;1Henter/tab insert · esc close · ↑/↓ select · ←/→ filter' : '';
  return start + popup + '\x1b[27;1H› ' + draft + '\x1b[27;' + (3 + draft.length) + 'H\x1b[?25h' + end;
}

module.exports = { cliFrame };
