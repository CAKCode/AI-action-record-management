import {test,expect} from '@playwright/test';
import {makeTask,mockWorkbench} from './fixtures';

test('Unicode credentials authenticate through the bootstrap before loading the workbench',async({page})=>{
  let authenticated=false;
  const expected=`Basic ${Buffer.from('用户é:密码🔑','utf8').toString('base64')}`;
  const fixture=await mockWorkbench(page,async(route,request)=>{
    if(request.path!=='/api/auth/session')return false;
    if(request.method==='POST')authenticated=request.headers.authorization===expected;
    await route.fulfill({contentType:'application/json',headers:{'x-codex-auth-required':'1'},body:JSON.stringify({ok:authenticated})});
    return true;
  });
  await page.goto('/');
  await page.locator('#bootLogin input[name=user]').fill('用户é');
  await page.locator('#bootLogin input[name=pass]').fill('密码🔑');
  await page.locator('#bootLogin button').click();
  await expect(page.getByRole('heading',{name:'持久任务总览',exact:true})).toBeVisible();
  expect(authenticated).toBe(true);expect(fixture.errors).toEqual([]);
});

test('Tasks after row 500 remain reachable and server filtering can find an older business immediately',async({page})=>{
  test.setTimeout(60000);
  const tasks=Array.from({length:501},(_,index)=>makeTask({id:`paged-${index}`,name:`分页任务 ${index}`,
    project:index===500?'older-business':'newer-business',tags:[],createdAt:new Date(Date.UTC(2030,0,1)-index*1000).toISOString()}));
  const fixture=await mockWorkbench(page,async(route,request)=>{
    const json=(value:unknown)=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if(request.path.startsWith('/api/dashboard?')){
      await json({sessions:tasks.slice(0,100),stats:{currentSessions:501},runtime:{ready:true},recentAudit:[],
        taskCatalog:{projects:['newer-business','older-business'],tags:[],businesses:[
          {project:'newer-business',current:500,waiting:500,failed:0,active:0,cycles:0},
          {project:'older-business',current:1,waiting:1,failed:0,active:0,cycles:0}]}});return true;
    }
    if(request.path.startsWith('/api/sessions?')){
      const query=new URL('http://fixture'+request.path).searchParams;
      const matching=tasks.filter(task=>!query.get('project')||task.project===query.get('project'));
      const offset=Number(query.get('offset')||0);
      await json(matching.slice(offset,offset+100));return true;
    }
    return false;
  });
  await page.goto('/#/tasks');
  await expect(page.getByRole('button',{name:'分页任务 0',exact:true})).toBeVisible();
  for(let index=1;index<=5;index++){
    await page.getByRole('button',{name:'加载更多',exact:true}).click();
    await expect(page.getByRole('button',{name:`分页任务 ${Math.min(index*100,500)}`,exact:true})).toBeVisible();
  }
  await expect(page.getByRole('button',{name:'加载更多',exact:true})).toHaveCount(0);
  await page.getByRole('link',{name:'older-business 1',exact:true}).click();
  await expect(page.locator('#view-business')).toBeVisible();
  await expect(page.getByRole('button',{name:'分页任务 500',exact:true})).toBeVisible();
  await expect.poll(()=>fixture.requests.some(request=>request.path.includes('project=older-business'))).toBe(true);
  expect(fixture.errors).toEqual([]);
});
