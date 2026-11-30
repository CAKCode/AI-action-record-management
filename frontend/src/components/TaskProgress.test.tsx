import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { PreferencesProvider } from '../app/preferences';
import { TaskProgress } from './TaskProgress';
import type { Task } from '../api/types';

const task: Task = { id: 'progress', name: 'Progress', createdAt: '2026-11-24T00:00:00.000Z', status: 'running', version: 1 };

test('collected totals show an empty progress bar before HTML exists and keep pending reports separate from errors', () => {
  render(<PreferencesProvider><TaskProgress task={{ ...task, testProgress: { runs: { initial: {
    available: true, resultKnown: false, total: 100, completed: 0, status: 'unknown',
  } }, liveProgress: { status: 'pending', pendingReports: 2, code: 'LIVE_PROGRESS_WAITING_FOR_REPORTS' } } }} /></PreferencesProvider>);
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('0');
  expect(screen.getByRole('progressbar').getAttribute('aria-valuemax')).toBe('100');
  expect(screen.getByText('0/100 已完成')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('2 份报告待生成');
  expect(screen.getByRole('status').textContent).not.toContain('不可读');
});

test('rendered progress distinguishes unknown collection from executed results', () => {
  const { rerender } = render(<PreferencesProvider><TaskProgress task={{ ...task, testProgress: { runs: { initial: { available: true, totalKnown: false, completed: 27 } } } }} /></PreferencesProvider>);
  expect(screen.getByText('已完成 27 个，总数待采集')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  rerender(<PreferencesProvider><TaskProgress task={{ ...task, testProgress: { runs: { initial: { available: true, totalKnown: true, total: 100, completed: 27, passed: 25, failed: 2, percent: 27 } } } }} /></PreferencesProvider>);
  expect(screen.getByText('27/100 已完成')).toBeTruthy();
  expect(screen.getByText('Pass 25')).toBeTruthy(); expect(screen.getByText('Fail 2')).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('27');
});


test('mixed outcomes remain separately colored during updates and after completion', () => {
  const run = { available: true, totalKnown: true, total: 100, completed: 40, passed: 20, failed: 10, skipped: 10 };
  const { container, rerender } = render(<PreferencesProvider><TaskProgress task={{ ...task, testProgress: { runs: { initial: run } } }} /></PreferencesProvider>);
  const track = () => container.querySelector<HTMLElement>('.ant-progress-track')!;
  expect(track().style.width).toBe('40%');
  expect(track().style.background).toBe('linear-gradient(to right, rgb(72, 214, 173) 0%, rgb(72, 214, 173) 50%, rgb(239, 119, 109) 50%, rgb(239, 119, 109) 75%, rgb(203, 166, 247) 75%, rgb(203, 166, 247) 100%)');
  rerender(<PreferencesProvider><TaskProgress task={{ ...task, testProgress: { runs: { initial: { ...run, status: 'completed', completed: 100, passed: 80, failed: 15, skipped: 5 } } } }} /></PreferencesProvider>);
  expect(track().style.width).toBe('100%');
  expect(track().style.background).toBe('linear-gradient(to right, rgb(72, 214, 173) 0%, rgb(72, 214, 173) 80%, rgb(239, 119, 109) 80%, rgb(239, 119, 109) 95%, rgb(203, 166, 247) 95%, rgb(203, 166, 247) 100%)');
  expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toContain('Fail 15; Skip 5');
});

test.each([
  ['passed', 'rgb(72, 214, 173)'], ['failed', 'rgb(239, 119, 109)'], ['skipped', 'rgb(203, 166, 247)'],
] as const)('an all-%s run uses its outcome color at 100%%', (outcome, color) => {
  const { container } = render(<PreferencesProvider><TaskProgress task={{ ...task, testProgress: { runs: { initial: {
    available: true, status: 'completed', total: 10, completed: 10, passed: 0, failed: 0, skipped: 0, [outcome]: 10,
  } } } }} /></PreferencesProvider>);
  const track = container.querySelector<HTMLElement>('.ant-progress-track')!;
  expect(track.style.width).toBe('100%');
  expect(track.style.background).toBe(`linear-gradient(to right, ${color} 0%, ${color} 100%)`);
});

test('empty progress stays empty and initial/rerun totals stay independent', () => {
  const { container } = render(<PreferencesProvider><TaskProgress task={{ ...task, testProgress: { runs: {
    initial: { available: true, total: 100, completed: 0, passed: 0, failed: 0, skipped: 0 },
    rerun1: { available: true, total: 10, completed: 2, passed: 1, failed: 1, skipped: 0 },
  } } }} /></PreferencesProvider>);
  const tracks = container.querySelectorAll<HTMLElement>('.ant-progress-track');
  expect(tracks[0].style.width).toBe('0%'); expect(tracks[1].style.width).toBe('20%');
  expect(screen.getAllByRole('progressbar').map(bar => bar.getAttribute('aria-valuenow'))).toEqual(['0', '2']);
  expect(tracks[0].style.background).not.toContain('NaN');
});

test('planned rounds show their own denominators including the second business rerun', () => {
  const rounds=[{id:'initial',key:'initial',kind:'initial',number:0,progress:{available:true,total:3,completed:3,passed:1,failed:2}},
    {id:'first',key:'arbitrary-key',kind:'rerun',number:1,progress:{available:true,total:2,completed:2,passed:2}},
    {id:'second',key:'another-key',kind:'rerun',number:2,progress:{available:true,total:1,completed:0,resultKnown:false}}];
  render(<PreferencesProvider><TaskProgress task={{...task,testProgress:{rounds}}} /></PreferencesProvider>);
  expect(screen.getByText('失败重跑 rerun-2')).toBeTruthy();
  expect(screen.getAllByRole('progressbar').map(bar=>bar.getAttribute('aria-valuemax'))).toEqual(['3','2','1']);
});
