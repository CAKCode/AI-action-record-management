import { useState } from 'react';
import { Alert, App, Button, Form, Input, Modal, Select, Space, Spin, Switch, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { usePreferences } from '../app/preferences';

interface ConnectorCheck {
  state: string; code: string; checkedAt: string; durationMs: number; httpStatus?: number; toolCount?: number;
}
interface Connector {
  id: string; name: string; type: 'cicd-sso' | 'connection' | 'http'; description: string; enabled: boolean;
  authorizationUrl: string; healthUrl: string; mcpServer: string; project: string; version: number; lastCheck: ConnectorCheck | null;
}
interface ConnectorValues {
  name: string; type: Connector['type']; description: string; enabled: boolean;
  authorizationUrl: string; healthUrl: string; mcpServer: string; project: string;
}
interface Authorization { connector: Connector; mode: string; url: string; password?: string; expiresAt?: string }

const stateColors: Record<string, string> = { healthy: 'success', reachable: 'processing', needs_auth: 'warning', forbidden: 'error', unavailable: 'error' };

export function ConnectorsPage() {
  const { t } = usePreferences();
  const { message } = App.useApp();
  const [editing, setEditing] = useState<Connector | null | undefined>();
  const [deleting, setDeleting] = useState<Connector | null>(null);
  const [newId, setNewId] = useState('');
  const [busy, setBusy] = useState('');
  const [authorization, setAuthorization] = useState<Authorization | null>(null);
  const [form] = Form.useForm<ConnectorValues>();
  const type = Form.useWatch('type', form);
  const query = useQuery({ queryKey: ['connectors'], queryFn: ({ signal }) => api<Connector[]>('/api/connectors', { signal }) });
  const edit = (connector: Connector | null) => {
    setEditing(connector);
    setNewId(`connector-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
    form.resetFields();
    form.setFieldsValue({ name: connector?.name || '', type: connector?.type || 'http', description: connector?.description || '',
      enabled: connector?.enabled !== false, authorizationUrl: connector?.authorizationUrl || '', healthUrl: connector?.healthUrl || '',
      mcpServer: connector?.mcpServer || 'connection', project: connector?.project || 'cloud-recording-edge' });
  };
  const operate = async (key: string, operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try { await operation(); }
    catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(''); }
  };
  const save = (values: ConnectorValues) => operate('save', async () => {
    const connector = editing;
    await api(connector ? `/api/connectors/${encodeURIComponent(connector.id)}` : '/api/connectors', {
      method: connector ? 'PUT' : 'POST', body: { ...values, id: connector?.id || newId, ...(connector ? { version: connector.version } : {}) },
    });
    setEditing(undefined); message.success(t('connectorSaved')); await query.refetch();
  });
  const remove = (connector: Connector) => operate(`delete:${connector.id}`, async () => {
    await api(`/api/connectors/${encodeURIComponent(connector.id)}`, { method: 'DELETE', body: { version: connector.version } });
    setDeleting(null);
    if (authorization?.connector.id === connector.id) setAuthorization(null);
    message.success(t('connectorDeleted')); await query.refetch();
  });
  const check = (connector: Connector) => operate(`check:${connector.id}`, async () => {
    await api(`/api/connectors/${encodeURIComponent(connector.id)}/check`, { method: 'POST', timeoutMs: 90000 });
    await query.refetch();
  });
  const authorize = (connector: Connector) => operate(`authorize:${connector.id}`, async () => {
    const result = await api<Omit<Authorization, 'connector'>>(`/api/connectors/${encodeURIComponent(connector.id)}/authorize`, { method: 'POST', timeoutMs: 90000 });
    setAuthorization({ ...result, connector });
  });
  const complete = () => {
    if (!authorization) return;
    const current = authorization;
    void operate('complete', async () => {
      const updated = await api<Connector>(`/api/connectors/${encodeURIComponent(current.connector.id)}/complete`, { method: 'POST', timeoutMs: 90000 });
      await query.refetch();
      if (updated.lastCheck?.state === 'healthy' || updated.lastCheck?.state === 'reachable') {
        setAuthorization(null); message.success(t('connectorChecked'));
      } else {
        message.warning(t(`connectorCode_${updated.lastCheck?.code || 'check_failed'}`));
      }
    });
  };
  return <section id="view-connectors" className="view active">
    <div className="section-toolbar"><Typography.Text type="secondary">{t('connectorManualHint')}</Typography.Text>
      <Space><Button loading={query.isFetching} onClick={() => void query.refetch()}>{t('connectorRefresh')}</Button>
        <Button type="primary" disabled={Boolean(busy)} onClick={() => edit(null)}>{t('connectorAdd')}</Button></Space>
    </div>
    {query.error && <Alert type="error" title={query.error.message} />}
    {query.isPending && <Spin />}
    <div className="skill-grid connector-grid">{(query.data || []).map(connector => {
      const status = connector.enabled ? connector.lastCheck?.state || 'unchecked' : 'disabled';
      return <article className={`skill-card connector-card${connector.enabled ? '' : ' disabled'}`} key={connector.id}>
        <div className="skill-head"><span className="skill-glyph">{connector.type === 'cicd-sso' ? 'CI' : connector.type === 'connection' ? 'MCP' : 'HTTP'}</span>
          <Tag color={stateColors[status]}>{t(`connectorState_${status}`)}</Tag></div>
        <h3>{connector.name}</h3><p>{connector.description || t(`connectorType_${connector.type}`)}</p>
        <div className="connector-endpoint"><code>{connector.type === 'cicd-sso' ? connector.project : connector.type === 'connection' ? connector.mcpServer : connector.healthUrl}</code></div>
        {connector.lastCheck && <div className="connector-check-result" role="status">
          <p>{t(`connectorCode_${connector.lastCheck.code}`)}</p>
          <small>{t('connectorLastChecked')}: {new Date(connector.lastCheck.checkedAt).toLocaleString()} · {connector.lastCheck.durationMs}ms
            {connector.lastCheck.toolCount != null ? ` · ${t('connectorToolCount', { count: connector.lastCheck.toolCount })}` : ''}</small>
        </div>}
        {connector.type === 'connection' && <Typography.Paragraph type="secondary" className="connector-scope-note">{t('connectorScopeHint')}</Typography.Paragraph>}
        <div className="connector-actions"><Space wrap>
          <Button disabled={Boolean(busy) || !connector.enabled || connector.type === 'http' && !connector.authorizationUrl}
            loading={busy === `authorize:${connector.id}`} onClick={() => void authorize(connector)}>{t('connectorAuthorize')}</Button>
          <Button disabled={Boolean(busy) || !connector.enabled} loading={busy === `check:${connector.id}`}
            onClick={() => void check(connector)}>{t('connectorCheck')}</Button>
          <Button disabled={Boolean(busy)} onClick={() => edit(connector)}>{t('edit')}</Button>
          <Button danger disabled={Boolean(busy)} onClick={() => setDeleting(connector)}>{t('delete')}</Button>
        </Space></div>
      </article>;
    })}</div>
    {!query.isPending && !query.isError && !query.data?.length && <div className="empty-state">{t('connectorEmpty')}</div>}
    <Modal open={Boolean(deleting)} title={t('connectorDeleteConfirm', { name: deleting?.name || '' })}
      onCancel={() => setDeleting(null)} onOk={() => { if (deleting) void remove(deleting); }}
      confirmLoading={busy === `delete:${deleting?.id}`} okText={t('delete')} cancelText={t('cancel')} okButtonProps={{ danger: true }}>
      {t('connectorDeleteHint')}
    </Modal>
    <Modal open={editing !== undefined} title={t(editing ? 'connectorEdit' : 'connectorAdd')} onCancel={() => setEditing(undefined)}
      onOk={() => form.submit()} confirmLoading={busy === 'save'} okText={t('save')} cancelText={t('cancel')} destroyOnHidden>
      <Form form={form} layout="vertical" onFinish={values => void save(values)}>
        <Form.Item name="name" label={t('connectorName')} rules={[{ required: true }]}><Input maxLength={120} /></Form.Item>
        <Form.Item name="type" label={t('connectorType')} rules={[{ required: true }]}><Select options={(['cicd-sso', 'connection', 'http'] as const)
          .map(value => ({ value, label: t(`connectorType_${value}`) }))} /></Form.Item>
        <Form.Item name="description" label={t('description')}><Input.TextArea rows={2} maxLength={1000} /></Form.Item>
        {type === 'cicd-sso' && <Form.Item name="project" label={t('connectorProject')} rules={[{ required: true }]}><Input maxLength={101} /></Form.Item>}
        {type === 'connection' && <Form.Item name="mcpServer" label={t('connectorMcpServer')} extra={t('connectorGlobalHint')}
          rules={[{ required: true }]}><Input maxLength={64} /></Form.Item>}
        {type !== 'cicd-sso' && <Form.Item name="authorizationUrl" label={t('connectorAuthorizationUrl')}><Input placeholder="https://…" maxLength={2048} /></Form.Item>}
        {type === 'http' && <Form.Item name="healthUrl" label={t('connectorHealthUrl')} rules={[{ required: true }]}><Input placeholder="https://…/health" maxLength={2048} /></Form.Item>}
        <Form.Item name="enabled" label={t('enabled')} valuePropName="checked"><Switch /></Form.Item>
      </Form>
    </Modal>
    <Modal open={Boolean(authorization)} title={`${t('connectorAuthorize')} · ${authorization?.connector.name || ''}`}
      onCancel={() => setAuthorization(null)} okText={t('connectorLoginComplete')} cancelText={t('close')} confirmLoading={busy === 'complete'} onOk={complete} destroyOnHidden>
      <Alert type="info" title={t('connectorManualHint')} description={t(authorization?.mode === 'browser' ? 'connectorCicdLoginHint' : 'connectorExternalLoginHint')} />
      <p><Button type="primary" href={authorization?.url} target="_blank" rel="noopener noreferrer">{t('connectorOpenLogin')}</Button></p>
      {authorization?.expiresAt && <p><Typography.Text type="secondary">
        {t('connectorLoginExpires', { time: new Date(authorization.expiresAt).toLocaleString() })}
      </Typography.Text></p>}
      {authorization?.password && <Form layout="vertical"><Form.Item label={t('connectorBrowserPassword')} htmlFor="connector-browser-password">
        <Input.Password id="connector-browser-password" readOnly value={authorization.password} autoComplete="off" /></Form.Item></Form>}
      <Typography.Text type="secondary">{t('connectorFinishHint')}</Typography.Text>
    </Modal>
  </section>;
}
