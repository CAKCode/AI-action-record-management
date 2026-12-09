import type { Task } from '../api/types';
import { statusKey } from '../features/tasks/model';
import { usePreferences } from '../app/preferences';

export function TaskStatus({ task }: { task: Task }) {
  const { t } = usePreferences();
  const key = statusKey(task);
  const tone = task.deletion ? task.deletion.state === 'preparing' ? 'stopping' : 'failed' : key;
  return <span className={`status-badge ${tone}`}>{t(key)}</span>;
}
