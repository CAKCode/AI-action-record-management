import { useRef, useState } from 'react';
import { Alert, App, Button, Modal, Space, Spin } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import { taskIdentityHeaders } from '../../api/task-operations';
import { queryClient } from '../../api/queries';
import { usePreferences } from '../../app/preferences';
import { formatBytes } from '../runtime/model';

interface MediaPreview { scope: 'task'; token: string; canDelete: boolean; fileCount: number; protectedFileCount?: number; bytes: number; reclaimableBytes: number; cleaning?: boolean; deletedFiles?: number }
interface CleanupResult { totalFiles: number; deletedFiles: number; failedFiles: number; reclaimedBytes: number }

export function TestMediaCleanup({ task, onClose }: {
  task: { id: string; name: string; createdAt: string; generationId?: string }; onClose: () => void;
}) {
  const { t } = usePreferences();
  const { message } = App.useApp();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const endpoint = `/api/sessions/${encodeURIComponent(task.id)}/test-media`;
  const headers = taskIdentityHeaders(task);
  const media = useQuery({ queryKey: ['task-test-media', task.id, task.createdAt, 'task'], staleTime: 0, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => api<MediaPreview>(`${endpoint}?scope=task`, { signal, headers }),
    refetchInterval: query => submitting || query.state.data?.cleaning ? 2000 : false,
  });
  const preview = media.data;
  const remove = async () => {
    if (inFlight.current || !preview?.fileCount || !preview.canDelete) return;
    inFlight.current = true;
    setSubmitting(true);
    setError('');
    try {
      const result = await api<CleanupResult>(endpoint, { method: 'DELETE', headers, timeoutMs: 15 * 60 * 1000, body: { scope: 'task', token: preview.token } });
      if (result.deletedFiles) message.success(t('testMediaDeleted', { count: result.deletedFiles, size: formatBytes(result.reclaimedBytes) }));
      if (result.failedFiles) setError(t('testMediaDeletePartial', { count: result.failedFiles }));
      await Promise.all([media.refetch(), queryClient.invalidateQueries({ queryKey: ['inventory'] })]);
    } catch (cause) {
      setError((cause as Error).message);
      await media.refetch();
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };
  return <Modal open title={`${t('testMediaCleanup')} · ${task.name}`} width={600} onCancel={() => { if (!inFlight.current) onClose(); }}
    closable={!submitting} mask={{ closable: false }} keyboard={!submitting}
    footer={<Space><Button disabled={submitting} onClick={onClose}>{t('close')}</Button>
      <Button danger type="primary" loading={submitting} disabled={!preview?.fileCount || !preview.canDelete || media.isFetching || Boolean(media.error)} onClick={() => void remove()}>
        {t('confirmAllTestMediaDelete')}
      </Button></Space>}>
    <p>{t('testMediaCleanupHint')}</p>
    {error && <Alert type="error" title={error} />}
    {media.error && <Alert type="error" title={media.error.message} />}
    {media.isPending && <Spin />}
    {preview && <>
      {Boolean(preview.protectedFileCount) && <Alert type="info" title={t('testMediaSharedRetained', { count: preview.protectedFileCount! })} />}
      <div className="test-media-summary"><strong>{t('testMediaTaskSummary', { count: preview.fileCount, size: formatBytes(preview.reclaimableBytes) })}</strong>
        <Button size="small" disabled={submitting || media.isFetching} onClick={() => { setError(''); void media.refetch(); }}>{t('refreshReleaseCycles')}</Button></div>
      {preview.cleaning ? <Alert type="info" title={t('testMediaCleaning', { deleted: preview.deletedFiles || 0, remaining: preview.fileCount })} />
        : !preview.canDelete && <Alert type="info" title={t('testMediaBusy')} />}
      {preview.fileCount ? <Alert type="warning" title={t('testMediaDeleteImpact')} /> : <p>{t('testMediaEmpty')}</p>}
    </>}
  </Modal>;
}
