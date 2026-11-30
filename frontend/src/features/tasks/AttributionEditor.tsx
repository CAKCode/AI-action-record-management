import { useState } from 'react';
import { Alert, App, Checkbox, Form, Input, Modal, Space, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { Execution, Task } from '../../api/types';
import { queryClient } from '../../api/queries';
import { usePreferences } from '../../app/preferences';

interface Snapshot { id: string; name?: string; version?: number; contentHash?: string }
export function AttributionEditor({ task, execution, onClose }: { task: Task; execution: Execution; onClose: () => void }) {
  const { t } = usePreferences();
  const { message } = App.useApp();
  const [form] = Form.useForm<{ skillIds: string[]; reason: string }>();
  const [saving, setSaving] = useState(false);
  const usage = useQuery({ queryKey: ['skill-usage', task.id, task.createdAt],
    queryFn: ({ signal }) => api<{ skills: Snapshot[] }>(`/api/sessions/${encodeURIComponent(task.id)}/skill-usage`, { signal }) });
  const save = async (values: { skillIds: string[]; reason: string }) => {
    if (saving) return;
    setSaving(true);
    try {
      await api(`/api/sessions/${encodeURIComponent(task.id)}/executions/${encodeURIComponent(execution.id)}/skills`, { method: 'PUT', body: values });
      message.success(t('skillAttributionSaved')); onClose();
      await queryClient.invalidateQueries({ queryKey: ['task-detail', task.id] });
    } catch (error) { message.error((error as Error).message); }
    finally { setSaving(false); }
  };
  return <Modal open title={t('correctAttribution')} width={850} onCancel={onClose} onOk={() => form.submit()} confirmLoading={saving} okText={t('saveCorrection')} cancelText={t('cancel')}>
    {usage.error && <Alert type="error" title={usage.error.message} />}
    <Typography.Text type="secondary">{t('fullCommand')}</Typography.Text><pre className="code-block">{execution.command || '-'}</pre>
    <Form form={form} layout="vertical" initialValues={{ skillIds: (execution.skills || []).map(skill => skill.skillId), reason: '' }} onFinish={save}>
      <Form.Item name="skillIds" label={t('skillSnapshotOptions')}><Checkbox.Group><Space orientation="vertical">{(usage.data?.skills || []).map(skill => <Checkbox value={skill.id} key={skill.id}>
        <strong>{skill.name || skill.id}</strong> <Typography.Text code>{skill.id}</Typography.Text> · v{skill.version || 0} · {skill.contentHash?.slice(0, 12)}
      </Checkbox>)}</Space></Checkbox.Group></Form.Item>
      <Form.Item name="reason" label={t('correctionReason')} rules={[{ required: true }]}><Input.TextArea rows={3} maxLength={2000} placeholder={t('correctionReasonHint')} /></Form.Item>
    </Form>
  </Modal>;
}
