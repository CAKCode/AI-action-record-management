import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { App } from 'antd';
import { useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { Task, TaskTab } from '../../api/types';
import { publishTask, queryClient, refreshTasks, removeTask } from '../../api/queries';
import { hasPendingTaskDeletions, pollTaskDeletions, queueTaskRun, requestTaskOperation } from '../../api/task-operations';
import type { TaskOperation } from '../../api/task-operations';
import { usePreferences } from '../../app/preferences';
import { isTaskDeleting } from './model';
const TaskEditor = lazy(() => import('./editor').then(module => ({ default: module.TaskEditor })));

interface Actions {
  openTask: (task: Task | string, tab?: TaskTab) => void;
  openEditor: (task?: Task | null, business?: string) => void;
  operate: (task: Task, operation: TaskOperation) => Promise<void>;
  run: (task: Task, input?: string) => Promise<Task>;
  busy: ReadonlySet<string>;
}
const Context = createContext<Actions | null>(null);

export function TaskActionsProvider({ children }: { children: ReactNode }) {
  const { t } = usePreferences();
  const { modal, message } = App.useApp();
  const [search, setSearch] = useSearchParams();
  const navigation = useRef({ search, setSearch });
  navigation.current = { search, setSearch };
  const [editor, setEditor] = useState<{ task: Task | null; business: string } | null>(null);
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const notified = useRef(new Set<string>());
  const closeDeletedTask = (task: Pick<Task, 'id' | 'createdAt'>) => {
    const selectedTask = queryClient.getQueryData<Task>(['task', task.id]);
    const current = navigation.current;
    if (current.search.get('task') === task.id && (!selectedTask || selectedTask.createdAt === task.createdAt)) {
      const next = new URLSearchParams(current.search); next.delete('task'); next.delete('tab'); current.setSearch(next);
    }
  };
  const deletionProgress = useQuery({ queryKey: ['task-deletions'], retry: false,
    queryFn: ({ signal }) => pollTaskDeletions(signal),
    refetchInterval: () => hasPendingTaskDeletions() ? 2000 : false });
  useEffect(() => {
    for (const update of deletionProgress.data || []) {
      if (update.task) publishTask(update.task);
      if (!update.deleted && !update.failed || notified.current.has(update.idempotencyKey)) continue;
      notified.current.add(update.idempotencyKey);
      if (update.deleted) {
        closeDeletedTask({ id: update.taskId, createdAt: update.taskCreatedAt });
        removeTask(update.taskId, update.taskCreatedAt);
        message.success(t('taskArtifactsDeleted'));
      } else message.error(update.error || t('taskDeletionFailed'));
      void refreshTasks();
      void queryClient.invalidateQueries({ queryKey: ['inventory'] });
    }
  }, [deletionProgress.data, message, t]);
  const value = useMemo<Actions>(() => {
    const mark = (id: string, active: boolean) => setBusy(previous => { const next = new Set(previous); if (active) next.add(id); else next.delete(id); return next; });
    const openTask = (task: Task | string, tab: TaskTab = 'business-summary') => {
      const current = navigation.current;
      const next = new URLSearchParams(current.search);
      next.set('task', typeof task === 'string' ? task : task.id);
      next.set('tab', tab);
      current.setSearch(next);
      if (typeof task !== 'string') publishTask(task);
    };
    const perform = async (task: Task, operation: TaskOperation) => {
      mark(task.id, true);
      try {
        const result = await requestTaskOperation(task, operation);
        if (operation === 'delete') {
          closeDeletedTask(task);
          if (result?.accepted && !result.deleted) {
            publishTask(result.task || { ...task, deletion: { state: 'preparing' } });
            message.info(t('taskDeletionAccepted'));
            void queryClient.invalidateQueries({ queryKey: ['task-deletions'] });
            void refreshTasks();
            return;
          }
          removeTask(task.id, task.createdAt);
        }
        message.success(t(({ stop: 'stopRequested', complete: 'taskCompleted', restore: 'taskRestored', reset: 'taskReset', delete: 'taskArtifactsDeleted' })[operation]));
        await refreshTasks();
        await queryClient.invalidateQueries({ queryKey: ['inventory'] });
      } catch (error) { message.error(error instanceof Error ? error.message : String(error)); throw error; }
      finally { mark(task.id, false); }
    };
    return {
      busy, openTask,
      openEditor: (task = null, business = '') => setEditor({ task, business }),
      async operate(task, operation) {
        if (busy.has(task.id)) return;
        if (isTaskDeleting(task)) { openTask(task); return; }
        if (operation === 'stop') { await perform(task, operation); return; }
        const key = { complete: 'confirmCompleteTask', restore: 'confirmRestoreTask', reset: 'confirmResetTask', delete: 'confirmDeleteTaskArtifacts' }[operation];
        await new Promise<void>(resolve => modal.confirm({ title: t(key, { name: task.name || task.id }),
          okText: t(operation === 'delete' ? 'delete' : 'confirm'), cancelText: t('cancel'), okButtonProps: { danger: operation === 'delete' },
          onOk: async () => { await perform(task, operation); resolve(); }, onCancel: () => resolve(),
        }));
      },
      async run(task, input = '') {
        mark(task.id, true);
        try {
          const result = await queueTaskRun(task, input);
          const updated = { ...task, ...result };
          publishTask(updated);
          message.success(t('taskStarted'));
          await refreshTasks();
          return updated;
        } catch (error) { message.error(error instanceof Error ? error.message : String(error)); throw error; }
        finally { mark(task.id, false); }
      },
    };
  }, [t, modal, message, search, setSearch, busy]);
  return <Context value={value}>{children}{editor && <Suspense fallback={null}><TaskEditor task={editor.task} business={editor.business}
    onClose={() => setEditor(null)} onSaved={task => { setEditor(null); if (!editor.task) value.openTask(task); }} /></Suspense>}</Context>;
}

export function useTaskActions() {
  const value = useContext(Context);
  if (!value) throw new Error('Task actions must be used inside the workbench');
  return value;
}
