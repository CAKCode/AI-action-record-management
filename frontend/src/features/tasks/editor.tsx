import { useRef, useState } from 'react';
import { App, Checkbox, Col, Form, Input, InputNumber, Modal, Row, Select } from 'antd';
import type { Task } from '../../api/types';
import { api } from '../../api/client';
import { clientKey, taskIdentityHeaders } from '../../api/task-operations';
import { publishTask, refreshTasks } from '../../api/queries';
import { usePreferences } from '../../app/preferences';
import { slugify } from './model';

interface Values {
  id: string; name: string; objective: string; notes: string; project: string; testType: string; tags: string[];
  workspaceMode: string; workingDir: string; maxRetries: number; enabled: boolean; autoResume: boolean;
}

export function TaskEditor({ task, business, onClose, onSaved }: { task: Task | null; business: string; onClose: () => void; onSaved: (task: Task) => void }) {
  const { t } = usePreferences();
  const { message } = App.useApp();
  const [form] = Form.useForm<Values>();
  const [saving, setSaving] = useState(false);
  const intent = useRef<{ payload: string; key: string } | null>(null);
  const idEdited = useRef(false);
  const save = async (values: Values) => {
    if (saving) return;
    setSaving(true);
    const payload = { ...values, id: task?.id || slugify(values.id), project: values.project || 'cloudRecord',
      tags: [...new Set(values.tags || [])], sourceMode: values.workspaceMode === 'session-clone' ? 'session-clone' : 'shared-repo' };
    const serialized = JSON.stringify(payload);
    if (intent.current?.payload !== serialized) intent.current = { payload: serialized, key: clientKey('web-run-') };
    try {
      const saved = task ? await api<Task>(`/api/sessions/${encodeURIComponent(task.id)}`, { method: 'PUT', headers: taskIdentityHeaders(task), body: payload })
        : await api<Task>(values.enabled ? '/api/sessions/start' : '/api/sessions', { method: 'POST',
          headers: values.enabled ? { 'Idempotency-Key': intent.current.key } : undefined,
          body: values.enabled ? { ...payload, idempotencyKey: intent.current.key } : payload });
      publishTask(saved);
      message.success(t(task ? 'taskSaved' : values.enabled ? 'taskStarted' : 'taskSaved'));
      onSaved(saved);
      void refreshTasks();
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { setSaving(false); }
  };
  return <Modal open title={t(task ? 'editTask' : 'createTask')} onCancel={onClose} onOk={() => form.submit()} confirmLoading={saving}
    okText={t(task ? 'updateTask' : 'createAndStart')} cancelText={t('cancel')} width={800} maskClosable={!saving}>
    <Form form={form} layout="vertical" onFinish={save} initialValues={{ id: task?.id || '', name: task?.name || '', objective: task?.objective || '',
      notes: task?.notes || '', project: task?.project || business || 'cloudRecord', testType: task?.testType || 'regression', tags: task?.tags || [],
      workspaceMode: task?.workspaceMode || 'shared', workingDir: task?.workingDir || '.', maxRetries: task?.maxRetries ?? 2,
      enabled: task?.enabled !== false, autoResume: task?.autoResume !== false }} onValuesChange={changed => {
        if ('id' in changed) idEdited.current = true;
        if ('name' in changed && !task && !idEdited.current) form.setFieldValue('id', slugify(changed.name || ''));
      }}>
      <Row gutter={16}><Col xs={24} md={12}><Form.Item name="name" label={t('taskName')} rules={[{ required: true }]}><Input maxLength={200} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="id" label="ID" extra={t('idHint')} rules={[{ required: true }, { pattern: /^[a-zA-Z0-9_-]{1,64}$/ }]}><Input disabled={Boolean(task)} maxLength={64} /></Form.Item></Col></Row>
      <Form.Item name="objective" label={t('objective')} rules={[{ required: true }]}><Input.TextArea rows={5} maxLength={262144} /></Form.Item>
      <Form.Item name="notes" label={t('notes')}><Input.TextArea rows={2} maxLength={262144} /></Form.Item>
      <Row gutter={16}><Col xs={24} md={12}><Form.Item name="project" label={t('taskProject')}><Input maxLength={100} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="testType" label={t('taskTestType')}><Select options={['regression', 'feature'].map(value => ({ value, label: t(value === 'feature' ? 'featureTest' : 'regressionTest') }))} /></Form.Item></Col></Row>
      <Form.Item name="tags" label={t('taskTags')} extra={t('taskTagsHint')}><Select mode="tags" tokenSeparators={[',']} /></Form.Item>
      <Row gutter={16}><Col xs={24} md={12}><Form.Item name="workspaceMode" label={t('workspaceMode')}><Select disabled={Boolean(task)} options={['shared', 'session-clone'].map(value => ({ value, label: value }))} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="workingDir" label={t('workingDir')} extra={t('pathHint')} rules={[{ required: true }]}><Input maxLength={4096} /></Form.Item></Col></Row>
      <Form.Item name="maxRetries" label={t('maxRetries')}><InputNumber min={0} max={20} /></Form.Item>
      <Row gutter={24}><Col><Form.Item name="enabled" valuePropName="checked"><Checkbox>{t('enabled')}</Checkbox></Form.Item></Col>
        <Col><Form.Item name="autoResume" valuePropName="checked"><Checkbox>{t('autoResume')}</Checkbox></Form.Item></Col></Row>
    </Form>
  </Modal>;
}
