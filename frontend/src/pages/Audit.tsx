import { useState } from 'react';
import { Alert, Button, Form, Input, Space, Spin } from 'antd';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AuditEvent } from '../api/types';
import { usePreferences } from '../app/preferences';
import { AuditEvents } from '../components/AuditEvents';

export function AuditPage() {
  const { t } = usePreferences();
  const [filter, setFilter] = useState({ sessionId: '', kind: '', q: '' });
  const [offset, setOffset] = useState(0);
  const query = useQuery({ queryKey: ['audit', filter, offset], placeholderData: keepPreviousData,
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ ...filter, limit: '51', offset: String(offset) });
      return api<AuditEvent[]>(`/api/audit?${params}`, { signal });
    },
  });
  return <section id="view-audit" className="view active">
    <Form className="filter-bar audit-filter-bar" layout="inline" initialValues={filter} onFinish={values => { setOffset(0); setFilter(values); }}>
      <Form.Item name="sessionId"><Input aria-label={t('taskId')} placeholder={t('taskId')} allowClear /></Form.Item>
      <Form.Item name="kind"><Input aria-label={t('eventType')} placeholder={t('eventType')} allowClear /></Form.Item>
      <Form.Item name="q"><Input aria-label={t('searchAudit')} placeholder={t('searchAudit')} allowClear /></Form.Item>
      <Button htmlType="submit" aria-label={t('filter')} aria-busy={query.isFetching} loading={query.isFetching}>{t('filter')}</Button>
    </Form>
    {query.error && <Alert type="error" title={query.error.message} />}
    <div className="event-list">{query.isPending && <Spin />}{query.isFetching && query.data && <Spin size="small" />}<AuditEvents events={(query.data || []).slice(0, 50)} /></div>
    <Space>{offset > 0 && <Button onClick={() => setOffset(value => Math.max(0, value - 50))}>{t('newer')}</Button>}
      {(query.data?.length || 0) > 50 && <Button onClick={() => setOffset(value => value + 50)}>{t('older')}</Button>}</Space>
  </section>;
}
