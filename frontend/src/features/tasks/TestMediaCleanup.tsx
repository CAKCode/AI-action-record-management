import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Modal, Space, Spin } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import { clientKey, taskIdentityHeaders } from '../../api/task-operations';
import { queryClient } from '../../api/queries';
import { usePreferences } from '../../app/preferences';
import { formatBytes } from '../runtime/model';

interface CleanupJob { id: string; status: string; prepared: boolean; totalFiles: number; deletedFiles: number; failedFiles: number; remainingFiles: number; reclaimedBytes: number; remainingBytes: number; error: string; updatedAt: string }
interface MediaPreview { scope: 'task'; token: string; canDelete: boolean; fileCount: number; protectedFileCount?: number; bytes: number; reclaimableBytes: number; cleaning?: boolean; deletedFiles?: number; job?: CleanupJob }
interface CleanupResult { totalFiles: number; deletedFiles: number; failedFiles: number; reclaimedBytes: number }

export function TestMediaCleanup({ task, onClose }: {
  task: { id: string; name: string; createdAt: string; generationId?: string }; onClose: () => void;
}) {
  const { t } = usePreferences();
  const { message } = App.useApp();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [selectedJob, setSelectedJob] = useState('');
  const inFlight = useRef(false);
  const intent = useRef({ token: '', key: '' });
  const notified = useRef('');
  const endpoint = `/api/sessions/${encodeURIComponent(task.id)}/test-media`;
  const headers = taskIdentityHeaders(task);
  const media = useQuery({ queryKey: ['task-test-media', task.id, task.createdAt, 'task'], staleTime: 0, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => api<MediaPreview>(`${endpoint}?scope=task`, { signal, headers }),
    refetchInterval: query => !query.state.data?.job && (submitting || query.state.data?.cleaning) ? 2000 : false,
  });
  const preview = media.data;
  const previewJobId = preview?.job?.id || '';
  useEffect(() => { if (previewJobId) setSelectedJob(previewJobId); }, [previewJobId]);
  const jobId = previewJobId || selectedJob;
  const jobKey = ['task-media-job', task.id, task.createdAt, jobId];
  const progress = useQuery({ queryKey: jobKey, enabled: Boolean(jobId),
    queryFn: ({ signal }) => api<{ job: CleanupJob }>(`${endpoint}/jobs/${encodeURIComponent(jobId)}`, { signal, headers }),
    refetchInterval: query => ['completed', 'cancelled', 'failed'].includes(query.state.data?.job.status || '')
      ? false : ['blocked', 'paused'].includes(query.state.data?.job.status || '') ? 5000 : 1000 });
  const job = progress.data?.job || preview?.job;
  const terminal = Boolean(job && ['completed', 'cancelled', 'failed'].includes(job.status));
  const active = Boolean(job && !terminal);
  const refresh = async () => {
    setError('');
    await Promise.all([media.refetch(), ...(jobId ? [progress.refetch()] : [])]);
  };
  useEffect(() => {
    if (!job || !terminal || notified.current === job.id) return;
    notified.current = job.id;
    if (job.status === 'completed' && job.deletedFiles) message.success(t('testMediaDeleted', { count: job.deletedFiles, size: formatBytes(job.reclaimedBytes) }));
    if (job.failedFiles) setError(t('testMediaDeletePartial', { count: job.failedFiles }));
    if (job.error) setError(job.error);
    void media.refetch();
    void queryClient.invalidateQueries({ queryKey: ['inventory'] });
  }, [job, terminal, message, t, media.refetch]);
  const remove = async () => {
    if (inFlight.current || !preview?.fileCount || !preview.canDelete) return;
    inFlight.current = true;
    setSubmitting(true);
    setError('');
    try {
      if (intent.current.token !== preview.token) intent.current = { token: preview.token, key: clientKey('web-media-') };
      const result = await api<CleanupResult & { job?: CleanupJob }>(endpoint, { method: 'DELETE',
        headers: { ...headers, Prefer: 'respond-async', 'Idempotency-Key': intent.current.key }, body: { scope: 'task', token: preview.token } });
      intent.current = { token: '', key: '' };
      if (result.job) {
        setSelectedJob(result.job.id);
        queryClient.setQueryData(['task-media-job', task.id, task.createdAt, result.job.id], { job: result.job });
        await media.refetch();
        return;
      }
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
  const control = async (action: 'pause' | 'resume' | 'cancel') => {
    if (!job || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const result = await api<{ job: CleanupJob }>(`${endpoint}/jobs/${encodeURIComponent(job.id)}/${action}`, { method: 'POST', headers });
      queryClient.setQueryData(jobKey, result);
      await media.refetch();
    } catch (cause) { setError((cause as Error).message); }
    finally { setSubmitting(false); }
  };
  return <Modal open title={`${t('testMediaCleanup')} · ${task.name}`} width={600} onCancel={() => { if (!inFlight.current) onClose(); }}
    closable={!submitting} mask={{ closable: false }} keyboard={!submitting}
    footer={<Space><Button disabled={submitting} onClick={onClose}>{t('close')}</Button>
      {active && <><Button disabled={submitting || ['pausing', 'cancelling'].includes(job!.status)}
        onClick={() => void control(['paused', 'blocked'].includes(job!.status) ? 'resume' : 'pause')}>
        {t(['paused', 'blocked'].includes(job!.status) ? 'resumeMediaCleanup' : 'pauseMediaCleanup')}</Button>
        <Button danger disabled={submitting || job!.status === 'cancelling'} onClick={() => void control('cancel')}>{t('cancelMediaCleanup')}</Button></>}
      <Button danger type="primary" loading={submitting} disabled={active || !preview?.fileCount || !preview.canDelete || media.isFetching || Boolean(media.error)} onClick={() => void remove()}>
        {t('confirmAllTestMediaDelete')}
      </Button></Space>}>
    <p>{t('testMediaCleanupHint')}</p>
    {error && <Alert type="error" title={error} />}
    {progress.error && <Alert type="error" title={progress.error.message} />}
    {media.error && <Alert type="error" title={media.error.message} />}
    {media.isPending && <Spin />}
    {preview && <>
      {Boolean(preview.protectedFileCount) && <Alert type="info" title={t('testMediaSharedRetained', { count: preview.protectedFileCount! })} />}
      <div className="test-media-summary"><strong>{t('testMediaTaskSummary', { count: preview.fileCount, size: formatBytes(preview.reclaimableBytes) })}</strong>
        <Button size="small" disabled={submitting || media.isFetching || progress.isFetching} onClick={() => void refresh()}>{t('refreshReleaseCycles')}</Button></div>
      {active ? <Alert type={job!.status === 'blocked' ? 'warning' : 'info'}
        title={t(`mediaCleanup_${job!.status}`)} description={job!.error || (job!.prepared
          ? t('testMediaCleaning', { deleted: job!.deletedFiles, remaining: job!.remainingFiles }) : t('mediaCleanupPreparing'))} />
        : preview.cleaning && !terminal ? <Alert type="info" title={t('testMediaCleaning', { deleted: preview.deletedFiles || 0, remaining: preview.fileCount })} />
        : !preview.canDelete && <Alert type="info" title={t('testMediaBusy')} />}
      {active && <p>{t('mediaCleanupBackgroundHint')}</p>}
      {preview.fileCount ? <Alert type="warning" title={t('testMediaDeleteImpact')} /> : !active && <p>{t('testMediaEmpty')}</p>}
    </>}
  </Modal>;
}
