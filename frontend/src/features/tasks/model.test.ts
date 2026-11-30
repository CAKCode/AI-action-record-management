import { describe, expect, test } from 'vitest';
import type { Task } from '../../api/types';
import { chooseNewestTask, compareNames, dashboardPollDelay, filterTasks, mergeTaskSnapshot, progressView, sortTasks } from './model';

const task = (changes: Partial<Task> = {}): Task => ({ id: 'alpha', name: 'Alpha', createdAt: '2026-11-24T00:00:00.000Z', status: 'waiting_review', version: 1, ...changes });

describe('HTTP and WebSocket task reconciliation', () => {
  test('an older dashboard cannot roll back a newer CLI event', () => {
    const original = task({ version: 2 });
    const latest = task({ version: 5, status: 'running' });
    const result = mergeTaskSnapshot([latest], [task({ version: 3 })], new Map([[original.id, original]]));
    expect(result).toEqual([latest]);
  });
  test('a deletion while a request is in flight cannot be resurrected', () => {
    const original = task();
    expect(mergeTaskSnapshot([], [original], new Map([[original.id, original]]))).toEqual([]);
  });
  test('new generations remain authoritative even with a smaller version', () => {
    const previous = task({ version: 999 });
    const replacement = task({ createdAt: '2026-11-24T02:00:00.000Z', version: 1 });
    expect(chooseNewestTask(previous, replacement)).toBe(replacement);
    expect(chooseNewestTask(replacement, previous)).toBe(replacement);
    expect(mergeTaskSnapshot([], [replacement], new Map([[previous.id, previous]]))).toEqual([replacement]);
  });
  test('fresh deletion is accepted while locally new or updated tasks remain visible', () => {
    const old = task();
    const added = task({ id: 'new' });
    expect(mergeTaskSnapshot([old], [], new Map([[old.id, old]]))).toEqual([]);
    expect(mergeTaskSnapshot([old, added], [], new Map([[old.id, old]]))).toEqual([added]);
    expect(mergeTaskSnapshot([task({ version: 2 })], [], new Map([[old.id, old]]))).toHaveLength(1);
  });
});

describe('task lists and real progress', () => {
  test('classification filters compose and history stays separate', () => {
    const values = [task({ project: 'recording', tags: ['smoke'], testType: 'feature' }), task({ id: 'beta', status: 'completed', project: 'recording' }), task({ id: 'gamma', status: 'running', project: 'player' })];
    expect(filterTasks(values, { status: 'current', project: 'recording', tag: 'smoke', testType: 'feature', origin: 'standalone' }).map(value => value.id)).toEqual(['alpha']);
    expect(filterTasks(values, { status: 'history', project: '', tag: '', testType: '', origin: '' }).map(value => value.id)).toEqual(['beta']);
    expect(filterTasks(values, { status: 'running', project: '', tag: '', testType: '', origin: '' }).map(value => value.id)).toEqual(['gamma']);
  });
  test('created time is primary and semantic version breaks ties', () => {
    const values = [task({ id: 'older', name: 'v99.0.0' }), task({ id: 'newer', createdAt: '2026-11-24T02:00:00.000Z', name: 'v1.0.0' }), task({ id: 'higher', name: 'v100.0.0' })];
    expect(sortTasks(values).map(value => value.id)).toEqual(['newer', 'higher', 'older']);
    expect(values[0].id).toBe('older');
  });
  test('overlapping pages render one card per Task with the newest generation and revision', () => {
    const older = task({ id: 'duplicate', version: 4 });
    const updated = task({ id: 'duplicate', version: 5, status: 'running' });
    const replacement = task({ id: 'duplicate', createdAt: '2026-11-24T02:00:00.000Z', version: 1 });
    expect(sortTasks([older, updated, older])).toEqual([updated]);
    expect(sortTasks([replacement, older, updated])).toEqual([replacement]);
  });
  test('business names and Task ID ties do not depend on the browser locale', () => {
    expect(['qa/callcenter', 'QA/CallCenter', '中文业务', 'cloudRecord'].sort(compareNames))
      .toEqual(['QA/CallCenter', 'cloudRecord', 'qa/callcenter', '中文业务']);
    expect(sortTasks([task({ id: 'a-b' }), task({ id: 'a.b' })]).map(value => value.id)).toEqual(['a-b', 'a.b']);
  });
  test('unknown totals and incomplete results cannot masquerade as percentages', () => {
    expect(progressView({ available: true, totalKnown: false, completed: 27 })).toEqual({ kind: 'total-unknown', completed: 27 });
    expect(progressView({ available: true, total: 100, completed: 27, complete: false })).toEqual({ kind: 'incomplete', total: 100, completed: 27 });
    expect(progressView({ available: true, total: 100, resultKnown: false })).toEqual({ kind: 'result-unknown', total: 100 });
    expect(progressView({ available: true, total: 100, completed: 27, percent: 27 })).toMatchObject({ kind: 'known', completed: 27, total: 100, percent: 27 });
  });
  test('polling follows active work and pending case collection', () => {
    expect(dashboardPollDelay([task({ status: 'running' })])).toBe(2000);
    expect(dashboardPollDelay([task({ activeExternalAttempts: 1 })])).toBe(2000);
    expect(dashboardPollDelay([task({ testProgress: { runs: { initial: { available: true, status: 'running' } } } })])).toBe(5000);
    expect(dashboardPollDelay([task()])).toBe(10000);
  });
});
