import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { TaskFilters } from './model';

const defaults: TaskFilters = { status: 'current', project: '', tag: '', testType: '', origin: '' };
const Context = createContext<{ saved: TaskFilters; save: (value: TaskFilters) => void } | null>(null);

export function TaskFiltersProvider({ children }: { children: ReactNode }) {
  const [saved, save] = useState(defaults);
  const value = useMemo(() => ({ saved, save }), [saved]);
  return <Context value={value}>{children}</Context>;
}

export function useTaskFilters() {
  const context = useContext(Context);
  if (!context) throw new Error('Task filters require the workbench provider');
  const [search, setSearch] = useSearchParams();
  const status = search.get('filter');
  const filter: TaskFilters = { ...context.saved,
    ...(status && ['current', 'running', 'history'].includes(status) ? { status: status as TaskFilters['status'] } : {}),
    ...Object.fromEntries(['project', 'tag', 'testType', 'origin'].filter(key => search.has(key)).map(key => [key, search.get(key) || ''])),
  };
  const serialized = JSON.stringify(filter);
  useEffect(() => { if (JSON.stringify(context.saved) !== serialized) context.save(filter); }, [serialized, context]);
  return [filter, (value: TaskFilters) => {
    context.save(value);
    const next = new URLSearchParams(search);
    for (const [key, entry] of Object.entries(value)) {
      const name = key === 'status' ? 'filter' : key;
      if (entry) next.set(name, entry); else next.delete(name);
    }
    setSearch(next, { replace: true });
  }] as const;
}
