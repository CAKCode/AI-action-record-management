import { useEffect, useRef } from 'react';
import { App } from 'antd';
import { usePreferences } from '../../app/preferences';
import type { OutputController } from '../terminal/output-controller';

interface Props { html: string; taskId: string; onCorrectExecution: (id: string) => void }

function detailStateKey(item: HTMLDetailsElement, index: number) {
  return item.dataset.detailKey ? `key:${item.dataset.detailKey}` : `position:${index}:${item.querySelector('summary')?.textContent}`;
}

export function ReportContent({ html, taskId, onCorrectExecution }: Props) {
  const { locale, fontSize, t } = usePreferences();
  const { message } = App.useApp();
  const host = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const output = useRef<OutputController | null>(null);
  const lastHtml = useRef('');
  const current = useRef({ locale, fontSize, t, onCorrectExecution });
  current.current = { locale, fontSize, t, onCorrectExecution };
  useEffect(() => {
    const element = host.current!;
    const shadow = element.shadowRoot || element.attachShadow({ mode: 'open' });
    for (const href of ['/styles.css', '/vendor/xterm/xterm.css']) {
      const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = href; shadow.append(link);
    }
    const root = document.createElement('div');
    root.className = 'report-presentation'; root.style.minWidth = '0';
    shadow.append(root); content.current = root;
    let disposed = false;
    const click = async (event: Event) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-action]') : null;
      if (!target) return;
      const action = target.dataset.action;
      if (action === 'copy-report-name') {
        event.preventDefault();
        try {
          const text = target.dataset.copyText || '';
          let copied = false;
          try { await navigator.clipboard.writeText(text); copied = true; } catch { /* Embedded browsers may require the selection fallback. */ }
          if (!copied) {
            const previous = shadow.activeElement as HTMLElement | null;
            const selection = document.createElement('textarea'); selection.value = text; selection.style.cssText = 'position:fixed;opacity:0'; document.body.append(selection);
            try { selection.select(); copied = document.execCommand('copy'); } finally { selection.remove(); previous?.focus(); }
          }
          message[copied ? 'success' : 'error'](current.current.t(copied ? 'reportNameCopied' : 'copyReportNameFailed'));
        } catch { message.error(current.current.t('copyReportNameFailed')); }
      }
      if (action === 'correct-execution-skills') { event.preventDefault(); current.current.onCorrectExecution(target.dataset.id || ''); }
      if (action === 'view-attempt-output') {
        event.preventDefault();
        if (!output.current) {
          const { createOutputController } = await import('../terminal/output-controller.js');
          if (disposed || !root.contains(target)) return;
          output.current ||= createOutputController({ locale: current.current.locale, fontSize: current.current.fontSize, taskId, translate: key => current.current.t(key) });
        }
        await output.current.toggle(target);
      }
    };
    root.addEventListener('click', click);
    const suspend = () => output.current?.dispose();
    const resume = () => {
      if (disposed || document.hidden || !output.current?.expandedKey) return;
      const controller = output.current;
      const button = [...root.querySelectorAll<HTMLElement>('[data-action="view-attempt-output"]')]
        .find(item => `${item.dataset.outputKind || 'attempt'}:${item.dataset.id}:${item.dataset.stream}` === controller.expandedKey);
      if (!button) return;
      const viewer = button.closest('.execution-item')?.querySelector(button.dataset.outputKind === 'external'
        ? '[data-external-output="log"]' : `[data-attempt-output="${button.dataset.stream}"]`);
      viewer?.classList.add('hidden');
      void controller.toggle(button);
    };
    const visibility = () => document.hidden ? suspend() : resume();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', resume);
    return () => {
      disposed = true; root.removeEventListener('click', click); document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', suspend); window.removeEventListener('pageshow', resume);
      output.current?.dispose(); output.current = null; content.current = null; lastHtml.current = ''; shadow.replaceChildren();
    };
  }, [taskId, message]);
  useEffect(() => {
    const root = content.current;
    if (!root || lastHtml.current === html) return;
    const expanded = output.current?.expandedKey;
    const details = new Map([...root.querySelectorAll('details')].map((item, index) => [detailStateKey(item, index), item.open]));
    output.current?.dispose();
    root.innerHTML = html;
    lastHtml.current = html;
    [...root.querySelectorAll('details')].forEach((item, index) => {
      const open = details.get(detailStateKey(item, index));
      if (open !== undefined) item.open = open;
    });
    if (expanded && output.current && !document.hidden) {
      const button = [...root.querySelectorAll<HTMLElement>('[data-action="view-attempt-output"]')]
        .find(item => `${item.dataset.outputKind || 'attempt'}:${item.dataset.id}:${item.dataset.stream}` === expanded);
      if (button) void output.current.toggle(button);
    }
  }, [html, taskId, message]);
  useEffect(() => { output.current?.updateFontSize(fontSize); }, [fontSize]);
  return <div ref={host} className="report-content" data-testid="report-content" />;
}
