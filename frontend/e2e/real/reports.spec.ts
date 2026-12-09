import { test, expect } from './fixtures';

test('13 real archived reports drive separate Feature and regression charts including partial Tasks', async ({ page, platform }) => {
  const cycle = await platform.seed<any>(`const fixture=require('./test/fixtures/platform-e2e-data.cjs');const cycle=store.createReleaseCycle({id:'e2e-chart',name:'E2E 图表',releaseKey:'v-chart',taskTemplate:{name:'Chart',objective:'Chart',workingDir:process.env.CODEX_TASK_WORKSPACE_ROOTS,workspaceMode:'shared'}});
    for(const [id,type] of [['e2e-chart-complete','regression'],['e2e-chart-partial','regression'],['e2e-chart-feature','feature']]){
      store.saveSession(id,{name:id,objective:'Result',workingDir:process.env.CODEX_TASK_WORKSPACE_ROOTS,testType:type});store.linkTaskToReleaseCycle(id,cycle.id);
      let options={};if(id.endsWith('partial')){const round=store.planTaskTestRound(id,{key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:2},{key:'gw53',targetCount:1}]});options.stepRunId=round.groups[0].id;}
      await fixture.publishResult(id,options);
    }return cycle;`);
  await platform.login(page);
  await page.goto(`/#/release-cycles?cycle=${cycle.id}`);
  const analysis = page.locator('.release-analysis-card');
  await expect(analysis.locator('canvas')).toHaveCount(1);
  const result = await (await page.request.get(`/api/release-cycles/${cycle.id}/analysis?testType=all`)).json();
  expect(result.groups.regression.tasks).toHaveLength(2);
  const partial = result.groups.regression.tasks.find((value: any) => value.taskId === 'e2e-chart-partial');
  expect(partial.finalComplete).toBe(false);
  expect(partial.finalCounts).toMatchObject({ total: 3, passed: 1, failed: 1 });
  await analysis.locator('.analysis-task-details > summary').click();
  await expect(analysis.locator('tbody tr')).toHaveCount(2);
  await expect(analysis.locator('tbody')).toContainText('e2e-chart-partial');
  await analysis.locator('.ant-segmented-item').filter({ hasText: 'Feature' }).click();
  await expect(analysis.locator('tbody tr')).toHaveCount(1);
  await expect(analysis.locator('tbody')).toContainText('e2e-chart-feature');
});

test('14-15 real initial and rerun groups stay in one card per round and timeline omits duplicate HTML', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-rounds', { name: '<img src=x onerror="window.e2eInjected=true">' });
  await platform.seed(`const fixture=require('./test/fixtures/platform-e2e-data.cjs');const initial=store.planTaskTestRound(${JSON.stringify(task.id)},{key:'initial',kind:'initial',groups:[{key:'normal',label:'GW51',targetCount:2},{key:'mirror',label:'Mirror',targetCount:0}]});
    const normal=initial.groups.find(group=>group.key==='normal');await fixture.publishResult(${JSON.stringify(task.id)},{key:'initial',stepRunId:normal.id,outcomes:{test_a:'Passed',test_b:'Failed'}});
    const rerun=store.planTaskTestRound(${JSON.stringify(task.id)},{key:'rerun-1',kind:'rerun',sourceRoundId:initial.id,groups:[{key:'normal',label:'GW51',targetCount:1,sourceRunId:normal.id,nodeids:['test_b']}]});
    return fixture.publishResult(${JSON.stringify(task.id)},{key:'rerun-1',stepRunId:rerun.groups[0].id,outcomes:{test_b:'Passed'}});`);
  await platform.login(page);
  await page.goto(`/#/tasks?task=${task.id}&tab=business-summary`);
  const content = page.getByTestId('report-content');
  await expect(content.locator('.business-regression-list > .business-round-group')).toHaveCount(2);
  const summary = await (await page.request.get(`/api/sessions/${task.id}/pytest-summary`)).json();
  expect(summary.final).toMatchObject({ total: 2, passed: 2, failed: 0 });
  expect(summary.rounds).toHaveLength(2);
  const empty = content.locator('.business-round-entry').filter({ hasText: 'Mirror' });
  await expect(empty).toContainText('无需执行');
  expect(await page.evaluate(() => (window as any).e2eInjected)).toBeUndefined();
  await page.getByRole('tab', { name: '业务轨迹', exact: true }).click();
  await expect(content.locator('.business-timeline-page')).toBeVisible();
  await expect(content.locator('a[href*="/api/"]')).toHaveCount(0);
  await expect(content.locator('script')).toHaveCount(0);
  await page.reload();
  await expect(content.locator('.business-timeline-page')).toBeVisible();
});

test('16 real Agent command attribution persists against the frozen Skill snapshot', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-attribution');
  await platform.login(page);
  await page.request.post(`/api/sessions/${task.id}/run`, { data: {} });
  await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}`)).json()).status).toBe('waiting_review');
  const original = await (await page.request.get(`/api/sessions/${task.id}/skill-usage`)).json();
  await page.goto(`/#/tasks?task=${task.id}&tab=agent-records`);
  const content = page.getByTestId('report-content');
  await expect(content).toContainText('E2E local command');
  await content.getByRole('button', { name: '修正归因', exact: true }).click();
  const correction = page.getByRole('dialog', { name: '修正归因', exact: true });
  await correction.getByRole('checkbox', { name: /e2e-test/ }).check();
  await correction.getByRole('textbox').fill('E2E verified attribution');
  await correction.locator('.ant-modal-footer button').last().click();
  await expect(correction).toBeHidden();
  const execution = (await (await page.request.get(`/api/sessions/${task.id}/executions`)).json())[0];
  expect(execution.skills.some((value: any) => value.skillId === 'e2e-test')).toBe(true);
  await platform.seed(`fs.appendFileSync(path.join(process.env.SOURCE_CODEX_HOME,'skills/e2e-test/SKILL.md'),${JSON.stringify('\nUpdated after snapshot')});`);
  await page.request.post('/api/runtime/sync');
  const retained = await (await page.request.get(`/api/sessions/${task.id}/skill-usage`)).json();
  expect(retained.skills.find((value: any) => value.id === 'e2e-test').contentHash).toBe(original.skills.find((value: any) => value.id === 'e2e-test').contentHash);
  await page.reload();
  await expect(content).toContainText('E2E verified attribution');
});
