import { memo, useCallback, useMemo, useState } from 'react';
import { Line } from '@ant-design/plots';
import type { LineConfig } from '@ant-design/plots';
import { usePreferences } from '../../app/preferences';
import type { TrendPoint } from './trend';

const SERIES = [['total', 'Total', '#89b4fa'], ['passed', 'Pass', '#9be7d7'], ['failed', 'Fail', '#f38ba8'], ['error', 'Error', '#fab387']] as const;

export const TrendChart = memo(function TrendChart({ trend }: { trend: TrendPoint[] }) {
  const { t, locale } = usePreferences();
  const [visibleSeries, setVisibleSeries] = useState<string[]>(() => SERIES.map(([, label]) => label));
  const onReady = useCallback<NonNullable<LineConfig['onReady']>>(plot => {
    plot.chart.on('legend:filter', (event: {nativeEvent?: unknown;data:{channel:string;values:string[]}}) => {
      if (event.nativeEvent && event.data.channel === 'color') setVisibleSeries([...event.data.values]);
    });
    plot.chart.on('legend:focus', (event: {nativeEvent?: unknown;data:{channel:string;value:string}}) => {
      if (event.nativeEvent && event.data.channel === 'color') setVisibleSeries([event.data.value]);
    });
    plot.chart.on('legend:reset', (event: {nativeEvent?: unknown}) => {
      if (event.nativeEvent) setVisibleSeries(SERIES.map(([, label]) => label));
    });
  }, []);
  const config = useMemo<LineConfig>(() => ({
    data: trend.flatMap((point, index) => SERIES.map(([key, series]) => ({ run: String(index + 1), series,
      value: point.finalCounts?.[key] ?? null,
      taskName: point.name || point.taskId }))),
    xField: 'run', yField: 'value', colorField: 'series', height: 320, autoFit: true,
    theme: 'classicDark', animate: false,
    legend: { color: { defaultSelect: visibleSeries,position:'top',colPadding:24,rowPadding:10,
      itemMarker:'line',itemMarkerSize:16,itemMarkerLineWidth:3,itemLabelFontSize:12,itemLabelFill:'#c4cece' } },
    onReady,
    scale: { x: { domain: trend.map((_point,index) => String(index + 1)) },
      color: { domain: SERIES.map(([,label]) => label), range: SERIES.map(([, ,color]) => color) }, y: { domainMin: 0 } },
    axis: { x: { title: false, line:false,tick:false,labelAutoRotate:false,labelAutoHide:true,labelFill:'#9aa9a8',labelOpacity:1,labelFontSize:11,labelLineHeight:16,labelSpacing:12,labelFormatter: (value: string) => {
      const point = trend[Number(value) - 1], at = Date.parse(point?.scheduledFor || '');
      const day = Number.isFinite(at) ? new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {month:'2-digit',day:'2-digit'}).format(at) : '';
      return `${day}${day?'\n':''}#${value}`;
    } }, y: { title:false,line:false,tick:false,tickCount:5,labelFill:'#9aa9a8',labelOpacity:1,labelFontSize:11,
      labelFormatter:(value: number) => Number(value).toLocaleString(locale === 'zh'?'zh-CN':'en-US'),grid:true,gridStroke:'#2b3539',gridLineDash:[3,5] } },
    style: { lineWidth:2.5,lineCap:'round',lineJoin:'round',connect:true },
    point: { sizeField:4,shapeField:'point',style:{stroke:'#151b1e',lineWidth:2} },
    interaction: {tooltip:{shared:true,crosshairs:true,marker:true,crosshairsLineDash:[3,4],crosshairsStroke:'#64787d',css:{
      '.g2-tooltip':{background:'#192125',color:'#dbe4e5',border:'1px solid #344147',borderRadius:'10px',boxShadow:'0 12px 32px rgba(0,0,0,.3)',padding:'12px 16px'},
      '.g2-tooltip-title':{fontWeight:600,marginBottom:'10px'},
    }}},
    tooltip: { title: 'taskName', items: [(point: {series:string;value:number|null}) => ({name:point.series,value:point.value == null ? '-' : point.value.toLocaleString()})] },
  }), [trend, locale, onReady, visibleSeries, t]);
  return <div role="img" aria-label={t('finalTrend')} className="analysis-chart release-analysis-chart"><Line {...config} /></div>;
});
