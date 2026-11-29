import type { AuditEvent } from '../api/types';
import { usePreferences } from '../app/preferences';

export function AuditEvents({ events }: { events: AuditEvent[] }) {
  const { t, locale } = usePreferences();
  if (!events.length) return <div className="empty-state">{t('noAudit')}</div>;
  return <>{events.map((event, index) => <article className="event-item audit-event" key={event.id || `${event.ts}:${index}`}>
    <div className="event-rail"><span /></div><div className="event-content">
      <div className="event-top"><code>{event.kind}</code><time>{new Date(event.ts).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}</time></div>
      <p className="pre-wrap">{event.message}</p>
      <div className="event-meta">{[event.actor, event.sessionId || event.scope, event.requestId].filter(Boolean).join(' · ')}</div>
      {event.payload && <details><summary>{t('payload')}</summary><pre>{JSON.stringify(event.payload, null, 2)}</pre></details>}
    </div>
  </article>)}</>;
}

