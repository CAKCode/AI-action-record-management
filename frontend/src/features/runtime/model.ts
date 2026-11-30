export interface ProtectionPackage {
  lastError?: string; lastErrorAt?: string; lastSuccessAt?: string; inProgress?: boolean; retentionExcessCount?: number;
  unrecordedAuditEventCount?: number; auditQueueDurable?: boolean; lastOutboxError?: string; lastAuditError?: string;
  backupCount?: number; unreadableBackupCount?: number; checkpointCount?: number; unreadableCheckpointCount?: number;
  retention?: number; nextRunAt?: string;
}
export function hasUnrecoveredError(value?: ProtectionPackage) {
  if (!value?.lastError) return false;
  const failed = Date.parse(value.lastErrorAt || '');
  const succeeded = Date.parse(value.lastSuccessAt || '');
  return !Number.isFinite(failed) || !Number.isFinite(succeeded) || failed >= succeeded;
}
export function packageStatus(value: ProtectionPackage | undefined, count: 'backupCount' | 'checkpointCount', unreadable: 'unreadableBackupCount' | 'unreadableCheckpointCount') {
  if (hasUnrecoveredError(value) || Number(value?.[unreadable] || 0) > 0 || Number(value?.unrecordedAuditEventCount || 0) > 0 || value?.auditQueueDurable === false) return 'protectionDegraded';
  if (value?.inProgress) return 'protectionInProgress';
  if (Number(value?.retentionExcessCount || 0) > 0) return 'protectionRotationPending';
  return !value?.lastSuccessAt || !Number(value?.[count] || 0) ? 'protectionPending' : 'protectionHealthy';
}
export function formatBytes(value?: number) {
  const bytes = Number(value || 0);
  if (bytes < 1024) return `${bytes} B`;
  const unit = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toFixed(unit > 1 ? 1 : 0)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`;
}
