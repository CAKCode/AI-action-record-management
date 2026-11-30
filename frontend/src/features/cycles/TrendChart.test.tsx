import { act, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import type { LineConfig } from '@ant-design/plots';
import { TrendChart } from './TrendChart';

const { capture } = vi.hoisted(() => ({capture:vi.fn()}));
vi.mock('@ant-design/plots', () => ({Line:(props: LineConfig) => { capture(props); return <div />; }}));
vi.mock('../../app/preferences', () => ({usePreferences:() => ({t:(key: string) => key,locale:'zh'})}));

const point = {taskId:'daily',finalComplete:true,finalCounts:{total:10,passed:8,failed:1,error:1}};
const currentConfig = () => capture.mock.lastCall![0] as LineConfig;

function legendEvents() {
  const handlers = new Map<string, (event: unknown) => void>();
  currentConfig().onReady?.({chart:{on:(name: string, handler: (event: unknown) => void) => handlers.set(name,handler)}});
  return (name: string, event: unknown) => act(() => handlers.get(name)!(event));
}

test('hidden chart series stay hidden after fresh polling data arrives', () => {
  const view = render(<TrendChart trend={[point]} />);
  const emit = legendEvents();
  emit('legend:filter', {type:'click',nativeEvent:true,data:{channel:'color',values:['Total','Fail','Error']}});
  view.rerender(<TrendChart trend={[{...point,finalCounts:{...point.finalCounts,passed:7,failed:2}}]} />);
  expect(currentConfig().legend).toMatchObject({color:{defaultSelect:['Total','Fail','Error']}});
});

test('legend focus and reset both survive subsequent data updates', () => {
  const view = render(<TrendChart trend={[point]} />);
  const emit = legendEvents();
  emit('legend:focus', {type:'click',nativeEvent:true,data:{channel:'color',value:'Fail'}});
  view.rerender(<TrendChart trend={[{...point,name:'updated'}]} />);
  expect(currentConfig().legend).toMatchObject({color:{defaultSelect:['Fail']}});
  emit('legend:reset', {type:'click',nativeEvent:true});
  view.rerender(<TrendChart trend={[{...point,name:'updated again'}]} />);
  expect(currentConfig().legend).toMatchObject({color:{defaultSelect:['Total','Pass','Fail','Error']}});
});

test('chart initialization events cannot undo the user selection', () => {
  const view = render(<TrendChart trend={[point]} />);
  const emit = legendEvents();
  emit('legend:filter', {type:'click',nativeEvent:true,data:{channel:'color',values:[]}});
  emit('legend:filter', {data:{channel:'color',values:['Total','Pass','Fail','Error']}});
  view.rerender(<TrendChart trend={[{...point,name:'polled'}]} />);
  expect(currentConfig().legend).toMatchObject({color:{defaultSelect:[]}});
});

test('each Task with observed results has data points even before its results are complete', () => {
  const incomplete = {...point,taskId:'incomplete',seriesRunSequence:2,finalComplete:false};
  render(<TrendChart trend={[point,incomplete,{...point,taskId:'next',seriesRunSequence:3}]} />);
  const data = currentConfig().data as {run:string;value:number|null}[];
  expect(data.filter(item=>item.run==='2')).toHaveLength(4);
  expect(data.filter(item=>item.run==='2').map(item=>item.value)).toEqual([10,8,1,1]);
  expect(currentConfig().scale).toMatchObject({x:{domain:['1','2','3']}});
});

test('a Task without observed results keeps its slot without inventing zero counts', () => {
  render(<TrendChart trend={[point,{...point,taskId:'missing',finalComplete:false,finalCounts:null}]} />);
  const data = currentConfig().data as {run:string;value:number|null}[];
  expect(data.filter(item=>item.run==='2').map(item=>item.value)).toEqual([null,null,null,null]);
});
