import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Col, Form, Input, Modal, Row, Select, Space, Switch, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import type { Skill } from '../api/types';
import { queryClient, refreshTasks } from '../api/queries';
import { usePreferences } from '../app/preferences';
import { slugify } from '../features/tasks/model';

interface SkillValues { id: string; name: string; category: string; description: string; tags: string[]; enabled: boolean; content: string }

export function SkillsPage() {
  const { t } = usePreferences();
  const { message, modal } = App.useApp();
  const [editing, setEditing] = useState<Skill | null | undefined>();
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm<SkillValues>();
  const file = useRef<HTMLInputElement>(null);
  const editRequest = useRef(0);
  useEffect(() => () => { editRequest.current++; }, []);
  const closeEditor = () => { editRequest.current++; setEditing(undefined); };
  const query = useQuery({ queryKey: ['skills'], queryFn: ({ signal }) => api<Skill[]>('/api/skills', { signal }) });
  const refresh = () => Promise.all([queryClient.invalidateQueries({ queryKey: ['skills'] }), refreshTasks()]);
  const mutate = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    try { await operation(); await refresh(); }
    catch (error) { message.error(error instanceof Error ? error.message : String(error)); throw error; }
    finally { setBusy(false); }
  };
  const edit = async (id?: string) => {
    const request = ++editRequest.current;
    try {
      const skill = id ? await api<Skill>(`/api/skills/${encodeURIComponent(id)}`) : null;
      if (request !== editRequest.current) return;
      setEditing(skill); form.resetFields();
      form.setFieldsValue({ id: skill?.id || '', name: skill?.name || '', category: skill?.category || 'General',
        description: skill?.description || '', tags: skill?.tags || [], enabled: skill?.enabled !== false, content: skill?.content || '# Skill\n' });
    } catch (error) {
      if (request === editRequest.current) message.error(error instanceof Error ? error.message : String(error));
    }
  };
  const remove = (skill: Skill) => modal.confirm({ title: t('confirmDeleteSkill'), okButtonProps: { danger: true }, okText: t('delete'), cancelText: t('cancel'),
    onOk: () => mutate(async () => { await api(`/api/skills/${encodeURIComponent(skill.id)}`, { method: 'DELETE' }); closeEditor(); message.success(t('skillDeleted')); }),
  });
  const upload = async (selected: File) => {
    if (selected.size > 8 * 1024 * 1024) { message.error(t('zipTooLarge')); return; }
    const send = (overwrite: boolean) => api<{ count: number }>(`/api/skills/import?overwrite=${overwrite ? 'true' : 'false'}`, {
      method: 'POST', headers: { 'Content-Type': selected.type || 'application/zip' }, body: selected,
    });
    try {
      await mutate(async () => {
        let result;
        try { result = await send(false); }
        catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
          const allowed = await new Promise<boolean>(resolve => modal.confirm({ title: t('confirmOverwriteSkill'), okText: t('confirm'), cancelText: t('cancel'),
            onOk: () => resolve(true), onCancel: () => resolve(false) }));
          if (!allowed) return;
          result = await send(true);
        }
        message.success(`${t('skillZipImported')}: ${result.count}`);
      });
    } catch { /* The shared mutation handler already presents the error. */ }
  };
  const save = async (values: SkillValues) => {
    if (busy || editing?.readOnly) return;
    try {
      await mutate(async () => {
        const id = editing?.id || slugify(values.id);
        await api(editing ? `/api/skills/${encodeURIComponent(id)}` : '/api/skills', { method: editing ? 'PUT' : 'POST', body: { ...values, id } });
        closeEditor(); message.success(t('skillSaved'));
      });
    } catch { /* Keep the form and input available for retry. */ }
  };
  return <section id="view-skills" className="view active">
    <div className="section-toolbar"><Typography.Text type="secondary">{t('skillsNote')}</Typography.Text><Space>
      <Button loading={busy} onClick={() => file.current?.click()}>{t('importSkillZip')}</Button><Button type="primary" onClick={() => void edit()}>{t('newSkill')}</Button>
    </Space></div>
    <input hidden ref={file} type="file" accept=".zip,application/zip,application/x-zip-compressed" onChange={event => { const selected = event.target.files?.[0]; event.target.value = ''; if (selected) void upload(selected); }} />
    {query.error && <Alert type="error" title={query.error.message} />}
    <div className="skill-grid">{(query.data || []).map(skill => <article className={`skill-card${skill.enabled ? '' : ' disabled'}`} key={skill.id}>
      <div className="skill-head"><span className="skill-glyph">S</span><div className="skill-badges"><span className={`status-badge ${skill.enabled ? 'completed' : 'disabled'}`}>{t(skill.enabled ? 'enabled' : 'disabled')}</span><span className={`source-badge ${skill.origin || 'managed'}`}>{t(skill.origin === 'codex' ? 'sourceCodex' : 'sourceManaged')}</span></div></div>
      <h3>{skill.name}</h3><p>{skill.description || '-'}</p>
      <div className="tag-row">{(skill.tags || []).map(tag => <span key={tag}>{tag}</span>)}</div>
      <div className="skill-meta"><code>{skill.id}</code><span>{skill.fileCount || 1} {t('files')} · v{skill.version || 1}</span></div>
      <div className="skill-foot"><Button size="small" onClick={() => void edit(skill.id)}>{t(skill.readOnly ? 'open' : 'edit')}</Button>
        <div className="skill-actions"><Button size="small" disabled={busy} onClick={() => void mutate(() => api(`/api/skills/${encodeURIComponent(skill.id)}/enabled`, { method: 'PATCH', body: { enabled: !skill.enabled } })).catch(() => {})}>{t(skill.enabled ? 'disable' : 'enable')}</Button>
          {!skill.readOnly && <Button size="small" danger disabled={busy} onClick={() => remove(skill)}>{t('delete')}</Button>}
        </div>
      </div>
    </article>)}{!query.isPending && !query.data?.length && <div className="empty-state">{t('noSkills')}</div>}</div>
    <Modal open={editing !== undefined} title={t(editing?.readOnly ? 'viewSkill' : editing ? 'editSkill' : 'createSkill')}
      onCancel={closeEditor} width={900} confirmLoading={busy} onOk={editing?.readOnly ? undefined : () => form.submit()}
      okButtonProps={{ style: editing?.readOnly ? { display: 'none' } : undefined }} okText={t('save')} cancelText={t('close')}>
      <Form form={form} layout="vertical" onFinish={save} disabled={editing?.readOnly}>
        <Row gutter={16}><Col xs={24} md={12}><Form.Item name="name" label={t('skillName')} rules={[{ required: true }]}><Input maxLength={200} /></Form.Item></Col>
          <Col xs={24} md={12}><Form.Item name="id" label="ID" rules={[{ required: true }, { pattern: /^[a-zA-Z0-9_-]{1,64}$/ }]}><Input disabled={Boolean(editing)} maxLength={64} /></Form.Item></Col></Row>
        <Form.Item name="category" label={t('category')}><Input maxLength={100} /></Form.Item>
        <Form.Item name="tags" label={t('tags')}><Select mode="tags" tokenSeparators={[',']} /></Form.Item>
        <Form.Item name="description" label={t('description')}><Input.TextArea rows={2} maxLength={4096} /></Form.Item>
        <Form.Item name="enabled" label={t('enabled')} valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name="content" label={t('skillContent')}><Input.TextArea rows={16} maxLength={786432} className="code-input" /></Form.Item>
      </Form>
    </Modal>
  </section>;
}
