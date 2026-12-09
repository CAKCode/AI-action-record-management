import type { ReactNode } from 'react';
import { useRef, useState } from 'react';
import { Alert, App, Button, Input, Modal, Spin, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import type { TaskStatus, Task } from '../api/types';
import { usePreferences } from '../app/preferences';
import { useTaskActions } from '../features/tasks/actions';
import { TestMediaCleanup } from '../features/tasks/TestMediaCleanup';
import { formatBytes, hasUnrecoveredError, packageStatus } from '../features/runtime/model';
import type { ProtectionPackage } from '../features/runtime/model';
import { TaskStatus as Status } from '../components/TaskStatus';

interface InventorySession {
  sessionId: string; category: string; taskId?: string; taskStatus?: string; safe?: boolean; reclaimable?: boolean;
  bytes?: number; lastRunAt?: string; error?: string; resources?: Record<string, boolean>; cleanupJob?: { status?: string };
}
interface TaskStorage { taskId: string; taskCreatedAt: string; name: string; taskStatus: TaskStatus; runtimeBytes?: number; archiveBytes?: number; otherBytes?: number; totalBytes?: number; canDelete?: boolean; deletionBlockedReason?: string; unreadableEntries?: number }
interface Inventory { summary: { total?: number; reclaimable?: number; totalBytes?: number; reclaimableBytes?: number; taskBytes?: number; combinedBytes?: number; scannedAt?: string; categories?: Record<string, number> }; tasks: TaskStorage[]; sessions: InventorySession[];
  fileCleanups?: { id: string; taskId: string; paused?: boolean; remainingEntries: number; reclaimedBytes: number; lastError: string }[] }
interface Health {
  storage?: { ok?: boolean; quickCheck?: string };
  state?: { ok?: boolean; violations?: Record<string, number> };
  runtime?: { storageCapacity?: { ok?: boolean; targets?: { availablePercent?: number; availableBytes?: number }[] } };
  backups?: ProtectionPackage; recoveryCheckpoints?: ProtectionPackage;
  externalLogArchives?: { ok?: boolean; failures?: number; failed?: number; verificationFailed?: number; archiving?: number; verifying?: number; archived?: number; total?: number; lastVerifiedAt?: string };
}

function ProtectionCard({ index, title, status, details }: { index: number; title: string; status: string; details: [string, ReactNode][] }) {
  const { t } = usePreferences();
  const kind = status === 'protectionHealthy' ? '' : status === 'protectionDegraded' ? 'error' : status === 'protectionPending' ? 'pending' : 'warning';
  return <article className={`protection-card ${kind}`}><div className="protection-head"><span className="protection-index">{String(index).padStart(2, '0')}</span><h3>{t(title)}</h3><span className="protection-state">{t(status)}</span></div>
    <dl>{details.map(([label, value]) => <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}</dl>
  </article>;
}

function PackageCard({ title, value, count, unreadable, index }: { title: string; value?: ProtectionPackage; count: 'backupCount' | 'checkpointCount'; unreadable: 'unreadableBackupCount' | 'unreadableCheckpointCount'; index: number }) {
  const { t } = usePreferences();
  const status = packageStatus(value, count, unreadable);
  const auditPending = Number(value?.unrecordedAuditEventCount || 0);
  const details: [string, ReactNode][] = [
    ['lastSuccess', value?.lastSuccessAt || '-'], ['nextRun', value?.inProgress ? t('protectionInProgress') : value?.nextRunAt || '-'],
    ['packageRetention', `${value?.[count] || 0} / ${value?.retention || 0}${value?.retentionExcessCount ? ` · ${t('rotationPendingDetail', { count: value.retentionExcessCount })}` : ''}`],
    ['auditContinuity', auditPending || value?.auditQueueDurable === false ? `${t('auditPending', { count: auditPending })} ${value?.lastOutboxError || value?.lastAuditError || ''}` : t('auditHealthy')],
  ];
  if (value?.[unreadable]) details.push(['unreadablePackages', value[unreadable]]);
  if (hasUnrecoveredError(value)) details.push(['schedulerError', value?.lastError]);
  return <ProtectionCard index={index} title={title} status={status} details={details} />;
}

export function RuntimePage() {
  const { t } = usePreferences();
  const { message } = App.useApp();
  const actions = useTaskActions();
  const [reclaiming, setReclaiming] = useState<InventorySession | null>(null);
  const [mediaTask, setMediaTask] = useState<TaskStorage | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const failures = useRef(0);
  const inventory = useQuery({ queryKey: ['inventory'], queryFn: ({ signal }) => api<Inventory>('/api/runtime/bridge-sessions', { signal, timeoutMs: 120000 }),
    refetchInterval: query => query.state.data?.fileCleanups?.some(job => !job.paused)
      || query.state.data?.sessions?.some(session => session.category === 'cleanup_queued') ? 30000 : false });
  const health = useQuery({ queryKey: ['protection'], retry: false,
    queryFn: async ({ signal }) => {
      try { const value = await api<Health>('/api/health', { signal, timeoutMs: 120000, acceptedStatuses: [503] }); failures.current = 0; return value; }
      catch (error) { if ((error as Error).name !== 'AbortError') failures.current++; throw error; }
    },
    refetchInterval: query => query.state.error ? Math.min(30000, 2000 * 2 ** Math.min(4, failures.current - 1))
      : query.state.data?.backups?.inProgress || query.state.data?.recoveryCheckpoints?.inProgress
        || Number(query.state.data?.externalLogArchives?.archiving || 0) + Number(query.state.data?.externalLogArchives?.verifying || 0) > 0 ? 2000 : 30000,
  });
  const data = inventory.data;
  const status = health.data;
  const storageHealthy = status?.storage?.ok === true && status?.state?.ok === true && status?.runtime?.storageCapacity?.ok !== false;
  const violations = Object.values(status?.state?.violations || {}).reduce((sum, value) => sum + Number(value || 0), 0);
  const capacity = [...(status?.runtime?.storageCapacity?.targets || [])].filter(target => Number.isFinite(target.availablePercent)).sort((left, right) => Number(left.availablePercent) - Number(right.availablePercent))[0];
  const archive = status?.externalLogArchives;
  const archiveFailures = Number(archive?.failures ?? Math.max(Number(archive?.failed || 0), Number(archive?.verificationFailed || 0)));
  const archiveStatus = !archive ? 'protectionPending' : archiveFailures || archive.ok === false ? 'protectionDegraded'
    : Number(archive?.archiving || 0) + Number(archive?.verifying || 0) > 0 ? 'protectionInProgress' : 'protectionHealthy';
  const refresh = () => Promise.all([inventory.refetch(), health.refetch()]);
  const reclaim = async () => {
    if (!reclaiming || submitting || confirmation !== reclaiming.sessionId) return;
    const id = reclaiming.sessionId;
    setSubmitting(true);
    try {
      const result = await api<{ job?: { status?: string } }>(`/api/runtime/bridge-sessions/${encodeURIComponent(id)}/reclaim`, {
        method: 'DELETE', body: { confirmationSessionId: id },
      });
      setReclaiming(null); message.success(t(result.job?.status === 'completed' ? 'bridgeReclaimCompleted' : 'bridgeReclaimQueued'));
      await inventory.refetch();
    } catch (error) {
      if (error instanceof ApiError && error.name === 'RequestTimeoutError') {
        try {
          const current = await api<Inventory>('/api/runtime/bridge-sessions');
          const session = current.sessions.find(value => value.sessionId === id);
          if (!session || session.cleanupJob) { setReclaiming(null); message.success(t('bridgeReclaimQueued')); return; }
        } catch { /* An unknown outcome requires preserving the confirmation. */ }
        message.error(t('bridgeReclaimOutcomeUnknown'));
      } else {
        message.error((error as Error).message);
        const observed = await inventory.refetch();
        if (!observed.data?.sessions.find(value => value.sessionId === id)?.reclaimable) setReclaiming(null);
      }
    } finally { setSubmitting(false); }
  };
  return <section id="view-runtime" className="view active">
    {Boolean(data?.fileCleanups?.length) && <section className="workspace-section">
      <Typography.Title level={4}>{t('fileCleanupPending')}</Typography.Title>
      {data?.fileCleanups?.map(job => <Alert key={job.id} className="block-gap" type={job.lastError ? 'warning' : 'info'}
        title={`${job.taskId || job.id} · ${t('fileCleanupReleased', { size: formatBytes(job.reclaimedBytes), count: job.remainingEntries })}`}
        description={job.paused ? t('fileCleanupPaused') : job.lastError || undefined}
        action={<Button size="small" disabled={submitting || !/^[a-f0-9-]{36}$/.test(job.id)} onClick={() => {
          setSubmitting(true);
          void api(`/api/runtime/file-cleanups/${encodeURIComponent(job.id)}/${job.paused ? 'resume' : 'pause'}`, { method: 'POST' })
            .then(() => inventory.refetch()).catch(error => message.error(error.message)).finally(() => setSubmitting(false));
        }}>{t(job.paused ? 'resumeFileCleanup' : 'pauseFileCleanup')}</Button>} />)}
    </section>}
    <div className="summary-band inventory-summary-band"><div className="summary-copy"><span className="section-label">{t('storageInventoryLabel')}</span><h2>{t('storageInventoryHeadline')}</h2>
      <p>{data?.summary.scannedAt ? t('inventoryScanned', { time: data.summary.scannedAt }) : t('inventoryNotScanned')}</p></div>
      <div className="metric-grid" id="bridgeInventoryMetrics">{([
        ['inventoryTotal', data?.summary.total], ['inventoryReclaimable', data?.summary.reclaimable], ['inventoryBytes', formatBytes(data?.summary.totalBytes)],
        ['reclaimableRuntimeBytes', formatBytes(data?.summary.reclaimableBytes)], ['platformTaskStorage', formatBytes(data?.summary.taskBytes)], ['combinedStorage', formatBytes(data?.summary.combinedBytes)],
      ] as const).map(([key, value]) => <div className="metric" key={key}><span>{t(key)}</span><strong>{data ? value ?? 0 : '-'}</strong></div>)}</div>
    </div>
    {inventory.error && <Alert type="error" title={inventory.error.message} />}
    <section className="task-storage-section"><div className="section-head"><div><span className="section-label">{t('taskStorageLabel')}</span><h2>{t('taskStorageHeading')}</h2><p className="inline-note">{t('taskStorageNote')}</p></div></div>
      <div className="task-storage-list">{inventory.isPending && <div className="inventory-loading"><Spin /></div>}
        {(data?.tasks || []).map(task => <article className="task-storage-row" key={`${task.taskId}:${task.taskCreatedAt}`}>
          <div className="task-storage-identity"><button className="task-title-button" onClick={() => actions.openTask(task.taskId)}>{task.name || task.taskId}</button><code>{task.taskId}</code>
            <Status task={{ id: task.taskId, name: task.name, createdAt: task.taskCreatedAt, version: 0, status: task.taskStatus }} />{Boolean(task.unreadableEntries) && <small>{t('storageEstimatePartial')}</small>}
          </div>
          <dl className="task-storage-measurements">{(['runtimeBytes', 'archiveBytes', 'otherBytes', 'totalBytes'] as const).map((key, index) => <div key={key}><dt>{t(['inventoryBytes', 'archivedStorage', 'otherTaskStorage', 'combinedStorage'][index])}</dt><dd>{formatBytes(task[key])}</dd></div>)}</dl>
          <div className="task-storage-actions">{task.canDelete ? <div className="task-storage-action-buttons">
            <Button size="small" onClick={() => setMediaTask(task)}>{t('testMediaCleanup')}</Button>
            <Button size="small" danger onClick={() => void api<Task>(`/api/sessions/${encodeURIComponent(task.taskId)}`).then(value => {
            if (task.taskCreatedAt && value.createdAt !== task.taskCreatedAt) throw new Error(t('taskChangedRefresh'));
            return actions.operate(value, 'delete');
          }).catch(error => message.error(error.message))}>{t('deleteTaskArtifacts')}</Button>
          </div> : t(task.deletionBlockedReason === 'archiving' ? 'deleteAfterArchive' : 'deleteAfterStop')}</div>
        </article>)}{!inventory.isPending && !data?.tasks.length && <div className="empty-state">{t('noTaskStorage')}</div>}
      </div>
    </section>
    <section className="protection-section"><div className="section-head"><div><span className="section-label">{t('dataProtection')}</span><h2>{t('dataProtectionHeading')}</h2></div></div>
      {health.error && <Alert type="error" title={t('protectionRefreshFailed', { error: health.error.message })} />}
      <div className="protection-grid">
        <ProtectionCard index={1} title="platformStorage" status={!status ? 'protectionPending' : storageHealthy ? 'protectionHealthy' : 'protectionDegraded'} details={[
          ['sqliteCheck', status?.storage?.quickCheck || '-'], ['stateInvariants', violations ? t('invariantIssues', { count: violations }) : t('protectionHealthy')],
          ['storageHeadroom', capacity ? t('storageAvailable', { percent: capacity.availablePercent, bytes: formatBytes(capacity.availableBytes) }) : '-'],
        ]} />
        <PackageCard index={2} title="databaseBackup" value={status?.backups} count="backupCount" unreadable="unreadableBackupCount" />
        <PackageCard index={3} title="recoveryCheckpoint" value={status?.recoveryCheckpoints} count="checkpointCount" unreadable="unreadableCheckpointCount" />
        <ProtectionCard index={4} title="terminalLogArchive" status={archiveStatus} details={[
          ['archiveCoverage', t('archiveCoverageDetail', { archived: archive?.archived || 0, total: archive?.total || 0 })], ['archiveLastVerified', archive?.lastVerifiedAt || t('protectionPending')],
          ['archiveFailures', archiveFailures ? t('archiveFailureDetail', { count: archiveFailures }) : t('protectionHealthy')],
        ]} />
      </div>
    </section>
    <div className="section-toolbar inventory-toolbar"><div className="inline-note">{t('nativeRuntime')}</div><Button loading={inventory.isFetching || health.isFetching} onClick={() => void refresh()}>{t('refreshInventory')}</Button></div>
    <div className="inventory-list">{(data?.sessions || []).map(session => {
      const category = session.category.replaceAll('_', '-');
      const label = ({ task_owned: 'bridgeCategoryTaskOwned', completed_retained: 'bridgeCategoryCompletedRetained', orphan: 'bridgeCategoryOrphan', cleanup_queued: 'bridgeCategoryCleanupQueued', cleanup_inconsistent: 'bridgeCategoryCleanupInconsistent' } as Record<string, string>)[session.category] || 'bridgeCategoryUnsafe';
      return <article className={`inventory-row ${category}${session.safe ? '' : ' unsafe'}`} key={session.sessionId}>
        <div className="inventory-identity"><span className="inventory-safety" /><div><code>{session.sessionId}</code><span className={`inventory-category ${category}`}>{t(label)}</span>{session.error && <span className="inventory-error">{session.error}</span>}</div></div>
        <div className="inventory-owner"><span className="inventory-label">{t('taskOwner')}</span><strong>{session.taskId || t('noTaskOwner')}</strong>{session.taskStatus && <span className={`status-badge ${session.taskStatus}`}>{t(session.taskStatus)}</span>}</div>
        <div className="inventory-resources">{Object.entries({ record: 'resourceRecord', codexHome: 'resourceCodexHome', workspace: 'resourceWorkspace', chatfile: 'resourceChatfile', workspaceLock: 'resourceWorkspaceLock', sessionRunLock: 'resourceSessionRunLock' }).map(([key, label]) => <span className={`inventory-resource${session.resources?.[key] ? '' : ' missing'}`} key={key} title={t(session.resources?.[key] ? 'resourcePresent' : 'resourceMissing')}><i />{t(label)}</span>)}</div>
        <div className="inventory-usage"><strong>{formatBytes(session.bytes)}</strong><span><b>{t('lastRun')}</b>{session.lastRunAt || t('neverRun')}</span></div>
        <div className="inventory-action">{session.reclaimable && <Button size="small" disabled={submitting} onClick={() => { setReclaiming(session); setConfirmation(''); }}>{t('reclaimRuntimeOnly')}</Button>}</div>
      </article>;
    })}{!inventory.isPending && !data?.sessions.length && <div className="empty-state">{t('noBridgeSessions')}</div>}</div>
    <Modal open={Boolean(reclaiming)} title={t('confirmRuntimeReclaim')} onCancel={() => !submitting && setReclaiming(null)} onOk={() => void reclaim()} confirmLoading={submitting}
      okButtonProps={{ danger: true, disabled: !reclaiming || confirmation !== reclaiming.sessionId }} okText={t('reclaimRuntime')} cancelText={t('cancel')}>
      <Alert type="warning" title={t('runtimeReclaimWarning')} className="block-gap" />
      <Typography.Paragraph><Typography.Text code>{reclaiming?.sessionId}</Typography.Text></Typography.Paragraph>
      <Input aria-label={t('typeSessionId')} placeholder={t('sessionIdConfirmation')} maxLength={64} autoComplete="off" disabled={submitting} value={confirmation} onChange={event => setConfirmation(event.target.value)} />
    </Modal>
    {mediaTask && <TestMediaCleanup task={{ id: mediaTask.taskId, name: mediaTask.name || mediaTask.taskId,
      createdAt: mediaTask.taskCreatedAt }} onClose={() => setMediaTask(null)} />}
  </section>;
}
