import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Button, Card, Form, Input, Modal, Spin } from 'antd';
import { onlineManager } from '@tanstack/react-query';
import { api, ApiError, authHeader, probeSession, saveCredentials } from '../api/client';
import { queryClient } from '../api/queries';

export function AuthGate({ children }: { children: ReactNode }) {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [mounted, setMounted] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    probeSession(controller.signal).then(value => { setAuthenticated(value.authenticated); if (value.authenticated) { setMounted(true); onlineManager.setOnline(true); } })
      .catch(failure => { if (failure.name !== 'AbortError') { setAuthenticated(false); if (!(failure instanceof ApiError && failure.status === 401)) setError(failure.message); } });
    const required = () => { setAuthenticated(false); onlineManager.setOnline(false); };
    window.addEventListener('workbench:auth-required', required);
    return () => { controller.abort(); window.removeEventListener('workbench:auth-required', required); };
  }, []);
  const login = async (values: { user: string; pass: string }) => {
    setBusy(true); setError(''); saveCredentials(values);
    try {
      await api('/api/auth/session', { method: 'POST', headers: { Authorization: authHeader(values) } });
      setMounted(true); setAuthenticated(true); onlineManager.setOnline(true);
      await queryClient.invalidateQueries();
    } catch (failure) { saveCredentials(null); setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const title = <span className="auth-heading"><img className="brand-mark" src="/brand-icon.svg" width={32} height={32} alt="" /><span>AI质量平台</span></span>;
  const form = <Form layout="vertical" onFinish={login}>
      <Form.Item name="user" label="用户名 / Username" rules={[{ required: true }]}><Input autoComplete="username" autoFocus /></Form.Item>
      <Form.Item name="pass" label="密码 / Password" rules={[{ required: true }]}><Input.Password autoComplete="current-password" /></Form.Item>
      {error && <Alert type="error" title={error} className="block-gap" />}
      <Button type="primary" htmlType="submit" block loading={busy}>登录 / Sign in</Button>
    </Form>;
  return <>
    {mounted && children}
    {!mounted && authenticated === null && <div className="auth-screen"><Spin size="large" /></div>}
    {!authenticated && authenticated !== null && (mounted
      ? <Modal open title={title} closable={false} keyboard={false} maskClosable={false} footer={null}>{form}</Modal>
      : <div className="auth-screen"><Card title={title} className="auth-card">{form}</Card></div>)}
  </>;
}
