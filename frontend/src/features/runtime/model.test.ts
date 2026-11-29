import { expect, test } from 'vitest';
import { hasUnrecoveredError, packageStatus } from './model';

test('an old backup failure stops degrading protection only after a newer successful backup', () => {
  expect(hasUnrecoveredError({ lastError: 'failed', lastErrorAt: '2026-11-24T00:00:00Z', lastSuccessAt: '2026-11-24T01:00:00Z' })).toBe(false);
  expect(hasUnrecoveredError({ lastError: 'failed', lastErrorAt: '2026-11-24T01:00:00Z', lastSuccessAt: '2026-11-24T00:00:00Z' })).toBe(true);
  expect(hasUnrecoveredError({ lastError: 'failed', lastErrorAt: 'invalid', lastSuccessAt: '2026-11-24T00:00:00Z' })).toBe(true);
});

test('unreadable packages and non-durable audit evidence override otherwise healthy backup counts', () => {
  const healthy = { lastSuccessAt: '2026-11-24T00:00:00Z', backupCount: 1 };
  expect(packageStatus(healthy, 'backupCount', 'unreadableBackupCount')).toBe('protectionHealthy');
  expect(packageStatus({ ...healthy, unreadableBackupCount: 1 }, 'backupCount', 'unreadableBackupCount')).toBe('protectionDegraded');
  expect(packageStatus({ ...healthy, auditQueueDurable: false }, 'backupCount', 'unreadableBackupCount')).toBe('protectionDegraded');
  expect(packageStatus({ ...healthy, unrecordedAuditEventCount: 1 }, 'backupCount', 'unreadableBackupCount')).toBe('protectionDegraded');
});

test('protection distinguishes missing evidence, active work and pending retention rotation', () => {
  expect(packageStatus(undefined, 'checkpointCount', 'unreadableCheckpointCount')).toBe('protectionPending');
  expect(packageStatus({ inProgress: true }, 'checkpointCount', 'unreadableCheckpointCount')).toBe('protectionInProgress');
  expect(packageStatus({ retentionExcessCount: 1 }, 'checkpointCount', 'unreadableCheckpointCount')).toBe('protectionRotationPending');
});
