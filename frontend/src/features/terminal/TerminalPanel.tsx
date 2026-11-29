import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Space, Spin, Switch, Tag } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { Execution, Task } from '../../api/types';
import { requestTaskOperation } from '../../api/task-operations';
import { publishTask, publishTaskPatch, queryClient, refreshTasks } from '../../api/queries';
import { usePreferences } from '../../app/preferences';
import { isActiveTask } from '../tasks/model';
import { TerminalController } from './controller';
import type { ManagedStream, TerminalState } from './controller';
import '@xterm/xterm/css/xterm.css';

interface Attempt extends Execution { stdoutFormat?: string; stdoutBytes?: number }

export function selectManagedStream(attempts: Attempt[]): ManagedStream {
  const attempt = attempts.find(value => value.status === 'running') || attempts[0];
  return attempt ? { kind: 'attempt', id: attempt.id, outputFormat: attempt.stdoutFormat === 'codex-jsonl' ? 'codex-jsonl' : 'raw',
    initialOffset: Math.max(0, Number(attempt.stdoutBytes || 0) - 64 * 1024 * 1024) }
    : { kind: 'waiting', id: '', outputFormat: 'raw', initialOffset: 0 };
}

export function TerminalPanel({ task }: { task: Task }) {
  const { t, fontSize } = usePreferences();
  const [forceInteractive, setForceInteractive] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const [generation, setGeneration] = useState(0);
  const [unlocked, setUnlocked] = useState(false);
  const [state, setState] = useState<TerminalState>({ connection: 'connecting', text: t('cliConnecting'), error: '' });
  const probeEnabled = task.status !== 'completed' && !isActiveTask(task) && !forceInteractive && task.executionMode !== 'interactive';
  const statusKey = useMemo(() => ['cli-status', task.id, task.createdAt, task.persistentSessionKey, generation],
    [task.id, task.createdAt, task.persistentSessionKey, generation]);
  const resetCliProbe = useCallback(async () => {
    await queryClient.cancelQueries({ queryKey: statusKey, exact: true });
    queryClient.setQueryData(statusKey, { running: false });
  }, [statusKey]);
  useEffect(() => {
    if (!isActiveTask(task) || task.executionMode === 'interactive') return;
    // Polling can observe the handoff even when its WebSocket event was missed.
    setForceInteractive(false);
    void resetCliProbe();
  }, [task.status, task.executionMode, resetCliProbe]);
  const status = useQuery({ queryKey: statusKey, enabled: probeEnabled,
    queryFn: ({ signal }) => api<{ running?: boolean }>(`/api/sessions/${encodeURIComponent(task.id)}/codex-terminal`, { signal, acceptedStatuses: [404] }) });
  const interactive = task.status !== 'completed' && (task.executionMode === 'interactive'
    || !isActiveTask(task) && (forceInteractive || status.data?.running === true));
  const attempts = useQuery({ queryKey: ['cli-attempts', task.id, task.createdAt, task.persistentSessionKey, generation],
    enabled: task.status !== 'completed' && !interactive && (!probeEnabled || !status.isPending),
    queryFn: ({ signal }) => api<Attempt[]>(`/api/sessions/${encodeURIComponent(task.id)}/attempts?limit=50&offset=0`, { signal }),
    refetchInterval: isActiveTask(task) && task.executionMode !== 'interactive' ? 2000 : false });
  const managed = task.status === 'completed' || interactive ? null : selectManagedStream(attempts.data || []);
  const pending = probeEnabled && status.isPending || !interactive && task.status !== 'completed' && attempts.isPending;
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<TerminalController | null>(null);
  const current = useRef({ task, t }); current.current = { task, t };
  const size = Math.round(18 * { small: 1, standard: 1.125, large: 1.25 }[fontSize]);
  const identity = `${task.id}:${task.createdAt}:${task.persistentSessionKey || ''}:${task.status === 'completed' ? 'archived' : interactive ? 'interactive' : `${managed?.kind}:${managed?.id}:${managed?.outputFormat}`}:${generation}`;
  useEffect(() => {
    if (pending || !host.current) return;
    setUnlocked(false);
    const instance = new TerminalController(host.current, {
      task: current.current.task, managed, archived: current.current.task.status === 'completed', fontSize: size,
      translate: key => current.current.t(key), onState: setState,
      onTask: patch => {
        publishTaskPatch(patch);
        void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      }, onHandoff: () => {
        setForceInteractive(false);
        setUnlocked(false);
        controller.current?.setUnlocked(false);
        // An earlier probe must not reopen the CLI after the Worker takes over.
        void resetCliProbe().then(refreshTasks);
      },
    });
    controller.current = instance;
    return () => { controller.current = null; instance.dispose(); };
    // Instance ownership follows Task generation and stream identity. Status,
    // locale and ordinary React renders must not recreate a live terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity, pending]);
  useEffect(() => { controller.current?.setFontSize(size); }, [size]);
  const reconnect = async () => {
    if (task.status === 'completed') {
      if (restoring) return;
      setRestoring(true);
      setRestoreError('');
      try {
        const result = await requestTaskOperation(task, 'restore-cli');
        const restored = result?.id ? result : await api<Task>(`/api/sessions/${encodeURIComponent(task.id)}`);
        if (restored.createdAt !== task.createdAt || restored.id !== task.id || restored.status === 'completed') {
          throw new Error(t('cliRestoreConflict'));
        }
        publishTask(restored);
        setForceInteractive(true);
        setGeneration(value => value + 1);
      } catch (error) {
        setRestoreError(error instanceof Error ? error.message : String(error));
      } finally { setRestoring(false); }
      return;
    }
    if (!isActiveTask(task) || task.executionMode === 'interactive') setForceInteractive(true);
    setGeneration(value => value + 1);
  };
  return <Card size="small" className="terminal-panel" styles={{ body: { padding: 0 } }}>
    <div className="terminal-toolbar"><Space wrap>
      <Tag color={state.connection === 'connected' ? 'success' : state.connection === 'error' ? 'error' : 'default'}>{state.text}</Tag>
      <Switch checked={unlocked} disabled={!interactive || task.status === 'completed'} checkedChildren={t('cliInputUnlocked')}
        unCheckedChildren={t('cliReadOnly')} aria-label={t('cliUnlockInput')} onChange={value => { setUnlocked(value); controller.current?.setUnlocked(value); }} />
    </Space><Space wrap><Button size="small" disabled={!unlocked} title={t('cliInterrupt')} onClick={() => controller.current?.interrupt()}>Ctrl+C</Button>
      <Button size="small" onClick={() => controller.current?.clear()}>{t('cliClear')}</Button><Button size="small" loading={restoring} onClick={reconnect}>{t(task.status === 'completed' ? 'cliRestoreReconnect' : 'cliReconnect')}</Button>
      <Button size="small" danger disabled={!unlocked} onClick={() => controller.current?.terminate()}>{t('cliTerminate')}</Button></Space></div>
    {(restoreError || state.error || status.error || attempts.error) && <Alert type="error" title={restoreError || state.error || status.error?.message || attempts.error?.message} />}
    {pending && <Spin className="block-gap" />}
    <div ref={host} className="terminal-host" role="application" aria-label="Codex CLI" data-testid="codex-terminal" />
  </Card>;
}
