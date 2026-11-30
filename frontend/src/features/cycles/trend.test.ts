import { expect, test } from 'vitest';
import { cycleTrend } from './trend';

test('charts use final Task counts and ignore different initial and rerun results', () => {
  const point = { status:'waiting_review', taskId:'daily', scheduledFor:'2026-11-25', finalCounts:{total:8536,passed:7147,failed:265,error:1},finalComplete:true };
  const analysis = {trend:[point],groups:{regression:{tasks:[point]}}};
  expect(cycleTrend(analysis)).toEqual([{...point,testType:'regression'}]);
  expect(cycleTrend(analysis)[0].finalCounts).toEqual({total:8536,passed:7147,failed:265,error:1});
});

test('unfinished Tasks keep their observed counts while missing results remain unavailable', () => {
  const points = cycleTrend({trend:[
    {status:'waiting_review',taskId:'missing'},
    {status:'waiting_review',taskId:'unfinished',finalCounts:{total:10,passed:8,failed:1,error:1},finalComplete:false},
    {status:'waiting_review',taskId:'complete',finalCounts:{total:10,passed:0,failed:9,error:1},finalComplete:true},
  ]});
  expect(points).toHaveLength(3);
  expect(points.find(point=>point.taskId==='unfinished')).toMatchObject({finalCounts:{total:10,passed:8,failed:1,error:1},finalComplete:false});
  expect(points.find(point=>point.taskId==='missing')).toMatchObject({finalCounts:null,finalComplete:false});
  expect(points.find(point=>point.taskId==='complete')?.finalCounts?.passed).toBe(0);
});

test('Feature and regression remain separate and dates sort consistently', () => {
  expect(cycleTrend({groups:{feature:{tasks:[{status:'waiting_review',taskId:'feature',scheduledFor:'2026-11-24',finalCounts:{total:1,passed:1,failed:0,error:0},finalComplete:true}]},
    regression:{tasks:[{status:'waiting_review',taskId:'regression',scheduledFor:'2026-11-25',finalCounts:{total:1,passed:0,failed:1,error:0},finalComplete:true}]}}})
    .map(point=>point.testType)).toEqual(['feature','regression']);
});

test('Tasks awaiting review and stopped Tasks with observed counts enter the chart', () => {
  const counts = {total:10,passed:8,failed:1,error:1};
  const excluded = ['running','completed','failed','interrupted','queued','recovering','stopping','waiting_input','waiting_scheduled','idle',undefined];
  const tasks = [
    {taskId:'review',status:'waiting_review',finalCounts:counts,finalComplete:true},
    {taskId:'review-partial',status:'waiting_review',finalCounts:counts,finalComplete:false},
    {taskId:'stopped',status:'stopped',finalCounts:counts,finalComplete:false},
    {taskId:'stopped-no-results',status:'stopped',finalCounts:null,finalComplete:false},
    ...excluded.map(status=>({taskId:`excluded-${status}`,status,finalCounts:counts,finalComplete:true})),
  ];
  const points = cycleTrend({trend:tasks,groups:{regression:{tasks}}});
  expect(points.map(point=>point.taskId)).toEqual(['review','review-partial','stopped']);
  expect(points[1].finalComplete).toBe(false);
});

test('the chart preserves final counts supplied by the server for incomplete reports', () => {
  const counts = { total: 8631, passed: 6975, failed: 859, error: 1, unknown: 0 };
  const point = { taskId: 'daily', status: 'waiting_review', finalComplete: false, finalCounts: counts };
  expect(cycleTrend({ trend: [point] })[0].finalCounts).toEqual(counts);
});
