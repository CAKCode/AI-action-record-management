import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useEffect, useState } from 'react';
import { AuthGate } from './AuthGate';
import { probeSession } from '../api/client';

const response = (value: unknown, required = '1') => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'x-codex-auth-required': required } });
beforeEach(() => sessionStorage.clear());
afterEach(() => vi.unstubAllGlobals());

test('local no-auth deployments do not require a cookie session', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ ok: false }, '0')));
  expect(await probeSession()).toEqual({ authenticated: true, required: false });
});

test('reauthentication preserves the mounted workbench and unsent drafts', async () => {
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(response({ ok: true })));
  vi.stubGlobal('fetch', fetch);
  let mounts = 0, unmounts = 0;
  function Draft() {
    const [value, setValue] = useState('');
    useEffect(() => { mounts += 1; return () => { unmounts += 1; }; }, []);
    return <input aria-label="unsent task draft" value={value} onChange={event => setValue(event.target.value)} />;
  }
  render(<AuthGate><Draft /></AuthGate>);
  const draft = await screen.findByLabelText('unsent task draft');
  fireEvent.change(draft, { target: { value: '继续原来的测试步骤' } });
  act(() => window.dispatchEvent(new CustomEvent('workbench:auth-required')));
  expect((draft as HTMLInputElement).value).toBe('继续原来的测试步骤');
  fireEvent.change(screen.getByLabelText('用户名 / Username'), { target: { value: 'tester' } });
  fireEvent.change(screen.getByLabelText('密码 / Password'), { target: { value: 'password' } });
  fireEvent.click(screen.getByRole('button', { name: '登录 / Sign in' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect((draft as HTMLInputElement).value).toBe('继续原来的测试步骤');
  expect(mounts).toBe(1); expect(unmounts).toBe(0);
  expect(fetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(true);
});
