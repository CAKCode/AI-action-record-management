import { useState } from 'react';
import { Alert, App, Button, Checkbox, Form, Input, Modal, Space, Table, Tabs, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { usePreferences } from '../app/preferences';

interface EnvironmentVariable { name: string; hasValue: boolean; updatedAt: string }
interface EnvironmentConfiguration { version: number; variables: EnvironmentVariable[] }
interface McpServer {
  name: string; type: string; url: string; tokenEnv: string; enabled: boolean; editable: boolean;
  credentialMode: string; credentialConfigured: boolean;
}
interface McpConfiguration { version: string; servers: McpServer[] }
interface VariableValues { name: string; value?: string; clearValue?: boolean }
interface McpValues { name: string; url: string; tokenEnv: string; value?: string }
interface ConnectionCheck { state: string; code: string; toolCount?: number; durationMs: number }
interface CheckedConfiguration extends ConnectionCheck { environmentVersion: number; mcpVersion: string }

export function GlobalSettingsPage() {
  const { t } = usePreferences();
  const { message } = App.useApp();
  const [busy, setBusy] = useState('');
  const [editingVariable, setEditingVariable] = useState<EnvironmentVariable | null | undefined>();
  const [variableVersion, setVariableVersion] = useState(0);
  const [deletingVariable, setDeletingVariable] = useState<(EnvironmentVariable & { version: number }) | null>(null);
  const [editingMcp, setEditingMcp] = useState<McpServer | null | undefined>();
  const [mcpVersion, setMcpVersion] = useState('');
  const [mcpEnvironmentVersion, setMcpEnvironmentVersion] = useState(0);
  const [checks, setChecks] = useState<Record<string, CheckedConfiguration>>({});
  const [variableForm] = Form.useForm<VariableValues>();
  const [mcpForm] = Form.useForm<McpValues>();
  const clearValue = Form.useWatch('clearValue', variableForm);
  const selectedMcp = Form.useWatch('name', mcpForm);
  const environment = useQuery({ queryKey: ['global-environment'],
    queryFn: ({ signal }) => api<EnvironmentConfiguration>('/api/global-settings/environment', { signal }) });
  const mcp = useQuery({ queryKey: ['global-mcp'],
    queryFn: ({ signal }) => api<McpConfiguration>('/api/global-settings/mcp', { signal }) });
  const refresh = () => Promise.all([environment.refetch(), mcp.refetch()]);
  const operate = async (key: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try { await action(); }
    catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(''); }
  };
  const closeVariable = () => { setEditingVariable(undefined); variableForm.setFieldValue('value', ''); };
  const editVariable = (variable: EnvironmentVariable | null) => {
    variableForm.resetFields(); variableForm.setFieldsValue({ name: variable?.name || '', value: '', clearValue: false });
    setVariableVersion(environment.data?.version || 0);
    setEditingVariable(variable);
  };
  const saveVariable = (values: VariableValues) => operate('environment-save', async () => {
    if (!environment.data) return;
    const body = { version: variableVersion, name: values.name,
      ...(!editingVariable || values.clearValue || values.value ? { value: values.clearValue ? '' : values.value || '' } : {}) };
    await api(editingVariable ? `/api/global-settings/environment/${encodeURIComponent(editingVariable.name)}` : '/api/global-settings/environment', {
      method: editingVariable ? 'PUT' : 'POST', body,
    });
    closeVariable(); setChecks({}); message.success(t('globalVariableSaved')); await refresh();
  });
  const deleteVariable = () => {
    if (!deletingVariable || !environment.data) return;
    const { name, version } = deletingVariable;
    void operate('environment-delete', async () => {
      await api(`/api/global-settings/environment/${encodeURIComponent(name)}`, { method: 'DELETE', body: { version } });
      setDeletingVariable(null); setChecks({}); message.success(t('globalVariableDeleted')); await refresh();
    });
  };
  const closeMcp = () => { setEditingMcp(undefined); mcpForm.setFieldValue('value', ''); };
  const editMcp = (server: McpServer | null) => {
    mcpForm.resetFields(); mcpForm.setFieldsValue({ name: server?.name || 'connection',
      url: server?.url || 'https://agent-connector.agoralab.co/mcp', tokenEnv: server?.tokenEnv || 'CONNECTION_TOKEN', value: '' });
    setMcpVersion(mcp.data?.version || 'missing');
    setMcpEnvironmentVersion(environment.data?.version || 0);
    setEditingMcp(server);
  };
  const saveMcp = (values: McpValues) => operate('mcp-save', async () => {
    if (!mcp.data || !environment.data) return;
    let environmentSaved = false;
    try {
      if (values.value) {
        const existing = environment.data.variables.find(variable => variable.name === values.tokenEnv);
        const savedEnvironment = await api<EnvironmentConfiguration>(existing ? `/api/global-settings/environment/${encodeURIComponent(values.tokenEnv)}` : '/api/global-settings/environment', {
          method: existing ? 'PUT' : 'POST', body: { version: mcpEnvironmentVersion, name: values.tokenEnv, value: values.value },
        });
        setMcpEnvironmentVersion(savedEnvironment.version);
        environmentSaved = true; setChecks({});
      }
      await api('/api/global-settings/mcp', { method: 'POST', timeoutMs: 90000,
        body: { version: mcpVersion, name: values.name, url: values.url, tokenEnv: values.tokenEnv } });
      closeMcp(); setChecks({}); message.success(t('globalMcpSaved'));
    } catch (error) {
      if (environmentSaved) message.warning(t('globalMcpPartialSave'));
      throw error;
    } finally { await refresh(); }
  });
  const check = (server: McpServer) => operate(`check:${server.name}`, async () => {
    const environmentVersion = environment.data?.version || 0;
    const mcpVersion = mcp.data?.version || '';
    const result = await api<ConnectionCheck>(`/api/global-settings/mcp/${encodeURIComponent(server.name)}/check`, { method: 'POST', timeoutMs: 90000 });
    setChecks(previous => ({ ...previous, [server.name]: { ...result, environmentVersion, mcpVersion } }));
  });
  const customMcp = mcp.data?.servers.find(server => server.name === selectedMcp && !server.editable);
  return <section id="view-global-settings" className="view active">
    <Alert type="info" title={t('globalSettingsScope')} description={t('globalSettingsScopeDetail')} />
    <div className="section-toolbar block-gap"><Typography.Text type="secondary">{t('globalSettingsPortable')}</Typography.Text>
      <Button onClick={() => void refresh()} loading={environment.isFetching || mcp.isFetching}>{t('connectorRefresh')}</Button></div>
    <Tabs items={[
      { key: 'environment', label: t('globalEnvironmentTab'), children: <>
        <div className="section-toolbar"><Typography.Text type="secondary">{t('globalValuesHidden')}</Typography.Text>
          <Button type="primary" disabled={Boolean(busy) || !environment.data || environment.isError} onClick={() => editVariable(null)}>{t('globalVariableAdd')}</Button></div>
        {environment.error && <Alert type="error" title={environment.error.message} />}
        <Table<EnvironmentVariable> rowKey="name" dataSource={environment.data?.variables || []} loading={environment.isPending} pagination={false}
          scroll={{ x: 620 }} columns={[
            { title: t('globalVariableName'), dataIndex: 'name', render: (name: string) => <code>{name}</code> },
            { title: t('globalVariableValue'), render: (_, variable) => <Tag>{t(variable.hasValue ? 'globalValueConfigured' : 'globalValueEmpty')}</Tag> },
            { title: t('globalUpdatedAt'), dataIndex: 'updatedAt', render: (value: string) => new Date(value).toLocaleString() },
            { title: t('globalActions'), render: (_, variable) => <Space>
              <Button disabled={Boolean(busy)} onClick={() => editVariable(variable)}>{t('edit')}</Button>
              <Button danger disabled={Boolean(busy)} onClick={() => setDeletingVariable({ ...variable, version: environment.data!.version })}>{t('delete')}</Button>
            </Space> },
          ]} />
      </> },
      { key: 'mcp', label: t('globalMcpTab'), children: <>
        <div className="section-toolbar"><Typography.Text type="secondary">{t('globalMcpShared')}</Typography.Text>
          <Button type="primary" disabled={Boolean(busy) || !mcp.data || !environment.data || mcp.isError || environment.isError}
            onClick={() => editMcp(null)}>{t('globalMcpAdd')}</Button></div>
        {mcp.error && <Alert type="error" title={mcp.error.message} />}
        <Typography.Paragraph type="secondary">{t('connectorScopeHint')}</Typography.Paragraph>
        <Table<McpServer> rowKey="name" dataSource={mcp.data?.servers || []} loading={mcp.isPending} pagination={false} scroll={{ x: 850 }} columns={[
          { title: t('globalMcpName'), dataIndex: 'name', render: (name: string) => <code>{name}</code> },
          { title: t('globalMcpUrl'), render: (_, server) => <Typography.Text code>{server.url || server.type}</Typography.Text> },
          { title: t('globalMcpCredential'), render: (_, server) => <Space direction="vertical">
            <span>{server.tokenEnv || t(server.credentialMode === 'helper' ? 'globalMcpHelper' : 'globalMcpExisting')}</span>
            <Tag>{t(server.credentialConfigured ? 'globalValueConfigured'
              : server.credentialMode === 'environment' ? 'globalMcpCredentialMissing' : 'connectorState_configured')}</Tag>
          </Space> },
          { title: t('globalMcpState'), render: (_, server) => {
            const result = checks[server.name];
            if (result && result.environmentVersion === environment.data?.version && result.mcpVersion === mcp.data?.version) {
              return <span role="status"><Tag color={result.state === 'healthy' ? 'success' : 'warning'}>{t(`connectorState_${result.state}`)}</Tag>
                {t(`connectorCode_${result.code}`)}</span>;
            }
            return <Tag>{t(server.enabled ? 'connectorState_unchecked' : 'connectorState_disabled')}</Tag>;
          } },
          { title: t('globalActions'), render: (_, server) => <Space>
            <Button disabled={Boolean(busy) || server.type !== 'http' || !server.enabled} loading={busy === `check:${server.name}`}
              onClick={() => void check(server)}>{t('connectorCheck')}</Button>
            <Button disabled={Boolean(busy) || !server.editable} onClick={() => editMcp(server)}>{t('edit')}</Button>
          </Space> },
        ]} />
        <Typography.Paragraph type="secondary" className="block-gap">{t('globalMcpCustomPreserved')}</Typography.Paragraph>
      </> },
    ]} />
    <Modal open={editingVariable !== undefined} title={t(editingVariable ? 'globalVariableEdit' : 'globalVariableAdd')}
      onCancel={() => { if (busy !== 'environment-save') closeVariable(); }}
      closable={busy !== 'environment-save'} cancelButtonProps={{ disabled: busy === 'environment-save' }}
      onOk={() => variableForm.submit()} okText={t('save')} cancelText={t('cancel')} confirmLoading={busy === 'environment-save'} destroyOnHidden>
      <Form name="global-environment" form={variableForm} layout="vertical" disabled={busy === 'environment-save'} onFinish={values => void saveVariable(values)}>
        <Form.Item name="name" label={t('globalVariableName')} rules={[{ required: true, pattern: /^[A-Za-z_][A-Za-z0-9_]{0,127}$/ }]}>
          <Input disabled={Boolean(editingVariable)} maxLength={128} placeholder="CONNECTION_TOKEN" autoComplete="off" />
        </Form.Item>
        <Form.Item name="value" label={t('globalVariableValue')} extra={t(editingVariable ? 'globalValueKeep' : 'globalValueLiteral')}>
          <Input.Password visibilityToggle={false} disabled={Boolean(clearValue)} autoComplete="new-password" maxLength={65536} />
        </Form.Item>
        {editingVariable && <Form.Item name="clearValue" valuePropName="checked"><Checkbox>{t('globalValueClear')}</Checkbox></Form.Item>}
      </Form>
    </Modal>
    <Modal open={Boolean(deletingVariable)} title={t('globalVariableDeleteConfirm', { name: deletingVariable?.name || '' })}
      onCancel={() => setDeletingVariable(null)} onOk={deleteVariable} okText={t('delete')} cancelText={t('cancel')}
      okButtonProps={{ danger: true }} confirmLoading={busy === 'environment-delete'}>
      {t('globalVariableDeleteHint')}
    </Modal>
    <Modal open={editingMcp !== undefined} title={t(editingMcp ? 'globalMcpEdit' : 'globalMcpAdd')}
      onCancel={() => { if (busy !== 'mcp-save') closeMcp(); }}
      closable={busy !== 'mcp-save'} cancelButtonProps={{ disabled: busy === 'mcp-save' }}
      onOk={() => mcpForm.submit()} okText={t('save')} cancelText={t('cancel')} confirmLoading={busy === 'mcp-save'}
      okButtonProps={{ disabled: Boolean(customMcp) }} destroyOnHidden>
      <Alert type="info" title={t('globalMcpShared')} description={t('globalMcpSetupHint')} />
      {customMcp && <Alert type="warning" title={t('globalMcpCustomPreserved')} />}
      <Form name="global-mcp" form={mcpForm} layout="vertical" disabled={busy === 'mcp-save'} onFinish={values => void saveMcp(values)} className="block-gap">
        <Form.Item name="name" label={t('globalMcpName')} rules={[{ required: true, pattern: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/ }]}>
          <Input maxLength={64} disabled={Boolean(editingMcp)} />
        </Form.Item>
        <Form.Item name="url" label={t('globalMcpUrl')} rules={[{ required: true }]}><Input maxLength={2048} /></Form.Item>
        <Form.Item name="tokenEnv" label={t('globalMcpTokenEnv')} rules={[{ required: true, pattern: /^[A-Za-z_][A-Za-z0-9_]{0,127}$/ }]}>
          <Input maxLength={128} />
        </Form.Item>
        <Form.Item name="value" label={t('globalMcpTokenValue')} extra={t('globalMcpTokenHint')}>
          <Input.Password visibilityToggle={false} autoComplete="new-password" maxLength={65536} />
        </Form.Item>
        <a href="https://agent-connector.agoralab.co/connection/tokens" target="_blank" rel="noopener noreferrer">{t('globalMcpTokenPage')}</a>
      </Form>
    </Modal>
  </section>;
}
