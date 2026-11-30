import type { Task } from '../api/types';
import { statusKey } from '../features/tasks/model';
import { usePreferences } from '../app/preferences';

export function TaskStatus({ task }: { task: Task }) {
  const { t } = usePreferences();
  const key = statusKey(task);
  return <span className={`status-badge ${key}`}>{t(key)}</span>;
}
