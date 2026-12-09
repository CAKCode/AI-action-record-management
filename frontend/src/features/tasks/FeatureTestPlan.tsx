import { useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, Space, Spin, Tag } from 'antd';
import { usePreferences } from '../../app/preferences';
import { useFeaturePlan } from './feature-plan';
import type { FeaturePoint, FeatureRequirement, PlannedFeatureCase } from './feature-plan';
import { FeatureCaseList } from './FeatureCaseList';
interface Topic { id: string; title: string; color: string; children: Topic[]; requirement?: FeatureRequirement; point?: FeaturePoint; plannedCase?: PlannedFeatureCase }
interface Positioned { topic: Topic; x: number; y: number }
const colors = ['#54d6ac', '#79b2f2', '#e7b674', '#c6a0ec', '#e695a6', '#84c8c3'];

export function FeatureTestPlan({ artifactUrl, thumbnail = false }: { artifactUrl: string; thumbnail?: boolean }) {
  const { t } = usePreferences();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<Topic | null>(null);
  const [search, setSearch] = useState('');
  const [zoom, setZoom] = useState(0.85);
  const viewport = useRef<HTMLDivElement>(null);
  const query = useFeaturePlan(artifactUrl);
  const root = useMemo<Topic | null>(() => query.data ? { id: 'root', title: query.data.title, color: colors[0],
    children: query.data.requirements.map((requirement, index) => ({
      id: `requirement:${requirement.id}`, title: `${requirement.id} ${requirement.title}`, color: colors[index % colors.length], requirement,
      children: requirement.points.map(point => ({ id: `point:${point.id}`, title: `${point.id} ${point.title}`,
        color: colors[index % colors.length], point, requirement,
        children: (query.data?.cases || []).filter(item => item.pointIds.includes(point.id)).map(item => ({
          id: `case:${point.id}:${item.id}`, title: `${item.id} ${item.title}${item.functionName ? ' · ' + item.functionName : ''}`,
          color: colors[index % colors.length], plannedCase: item, requirement, children: [],
        })) })),
    })) } : null, [query.data]);
  const layout = useMemo(() => {
    const nodes: Positioned[] = [], edges: { parent: Positioned; child: Positioned }[] = [];
    let leaves = 0, depth = 0;
    const visit = (topic: Topic, level: number): Positioned => {
      depth = Math.max(depth, level);
      const children = collapsed.has(topic.id) && !search ? [] : topic.children.map(child => visit(child, level + 1));
      const node = { topic, x: 28 + level * 310, y: children.length
        ? (children[0].y + children[children.length - 1].y) / 2 : 32 + leaves++ * 86 };
      nodes.push(node); children.forEach(child => edges.push({ parent: node, child }));
      return node;
    };
    if (root) visit(root, 0);
    return { nodes, edges, width: (depth + 1) * 310, height: Math.max(380, leaves * 86 + 70) };
  }, [root, collapsed, search]);
  if (!query.validUrl) return <Alert type="error" title={t('featurePlanInvalidUrl')} />;
  if (query.error) return <Alert type="error" title={query.error.message} />;
  if (!query.data || !root) return <Spin />;
  const plan = query.data;
  const detail = selected?.plannedCase || selected?.point;
  const toggle = (topic: Topic) => {
    setSelected(topic);
    if (topic.children.length) setCollapsed(previous => {
      const next = new Set(previous); if (next.has(topic.id)) next.delete(topic.id); else next.add(topic.id); return next;
    });
  };
  const drawing = <g transform={thumbnail ? undefined : `scale(${zoom})`}>
    {layout.edges.map(({ parent, child }) => <path key={`${parent.topic.id}:${child.topic.id}`}
      d={`M${parent.x + 260},${parent.y + 30} C${parent.x + 284},${parent.y + 30} ${child.x - 28},${child.y + 30} ${child.x},${child.y + 30}`}
      fill="none" stroke={child.topic.color} strokeWidth="2" />)}
    {layout.nodes.map(({ topic, x, y }) => {
      const match = Boolean(search.trim() && `${topic.title} ${(topic.plannedCase || topic.point)?.expected.join(' ') || ''}`.toLowerCase().includes(search.toLowerCase()));
      return <g key={topic.id} role={thumbnail ? undefined : 'button'} tabIndex={thumbnail ? undefined : 0} aria-label={topic.title}
        aria-expanded={!thumbnail && topic.children.length ? !collapsed.has(topic.id) || Boolean(search) : undefined}
        onClick={thumbnail ? undefined : () => toggle(topic)} onKeyDown={thumbnail ? undefined : event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(topic); }
        }}>
        <rect x={x} y={y} width="260" height="60" rx="10" fill={match ? '#66501f' : selected?.id === topic.id ? '#283e3a' : '#1a2529'}
          stroke={match ? '#f4c766' : topic.color} strokeWidth={selected?.id === topic.id ? 3 : 1.5} />
        <foreignObject x={x + 12} y={y + 7} width="236" height="46"><div className="feature-plan-topic">{topic.title}</div></foreignObject>
        {!thumbnail && topic.children.length > 0 && <text x={x + 260} y={y + 35} className="feature-plan-toggle" textAnchor="middle">{collapsed.has(topic.id) && !search ? '+' : '−'}</text>}
      </g>;
    })}
  </g>;
  if (thumbnail) {
    const height = Math.min(layout.height, 520);
    const rootNode = layout.nodes.find(node => node.topic.id === 'root')!;
    // Show the actual map around its root; large plans stay legible in the small card.
    const top = Math.max(0, Math.min(layout.height - height, rootNode.y + 30 - height / 2));
    return <svg viewBox={`0 ${top} ${layout.width} ${height}`} role="img" aria-label={t('featurePlanMap')}>{drawing}</svg>;
  }
  return <section className="feature-plan-viewer" data-testid="feature-plan-viewer">
    <div className="feature-plan-toolbar"><div><strong>{plan.title}</strong><div className="inline-note">{plan.source.title} · {plan.version} · {plan.business}</div>
      {plan.cases && <div className="inline-note">{plan.cases.length} {t('featureDesignedCases')} · {t('featurePlannedNamesHint')}</div>}</div>
      <Space wrap><Input aria-label={t('featurePlanSearch')} placeholder={t('featurePlanSearch')} value={search} allowClear onChange={event => setSearch(event.target.value)} />
        <Button onClick={() => setZoom(value => Math.max(0.25, value - 0.15))} aria-label={t('featurePlanZoomOut')}>−</Button>
        <Button onClick={() => setZoom(value => Math.min(2, value + 0.15))} aria-label={t('featurePlanZoomIn')}>+</Button>
        <Button onClick={() => setZoom(Math.min(1, (viewport.current?.clientWidth || 900) / layout.width,
          (viewport.current?.clientHeight || 600) / layout.height))}>{t('featurePlanFit')}</Button>
        <Button onClick={() => setCollapsed(new Set())}>{t('featurePlanExpand')}</Button>
        <Button onClick={() => setCollapsed(new Set(root.children.map(topic => topic.id)))}>{t('featurePlanCollapse')}</Button>
        <a className="button secondary small" href={artifactUrl} download="feature-test-plan.json">{t('featurePlanDownload')}</a>
      </Space></div>
    <div className="feature-plan-layout"><div className="feature-plan-canvas" ref={viewport}>
      <svg width={layout.width * zoom} height={layout.height * zoom} role="img" aria-label={t('featurePlanMap')}>
        {drawing}
      </svg>
    </div><aside className="feature-plan-inspector">
      <h3>{selected?.title || t('featurePlanDetails')}</h3>
      {detail ? <>
        {selected?.point && <Space wrap><Tag>{selected.point.priority}</Tag><Tag>{selected.point.kind}</Tag><Tag>{selected.point.coverage}</Tag></Space>}
        {selected?.plannedCase && <><Tag>{t('featureCaseStrategy_' + selected.plannedCase.strategy)}</Tag>
          <h4>{t('featurePlannedTarget')}</h4><p><code>{[selected.plannedCase.filePath, selected.plannedCase.className, selected.plannedCase.functionName].filter(Boolean).join('::') || '—'}</code></p>
          <p className="inline-note">{t('featurePlannedNamesHint')}</p></>}
        <h4>{t('featurePlanPreconditions')}</h4><p>{detail.preconditions || '—'}</p>
        <h4>{t('featurePlanInputs')}</h4><p>{detail.inputs || '—'}</p>
        <h4>{t('featurePlanSteps')}</h4><ol>{detail.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
        <h4>{t('featurePlanExpected')}</h4><ol>{detail.expected.map((expected, index) => <li key={index}>{expected}</li>)}</ol>
        <h4>{t('featurePlanExistingCases')}</h4>{(selected?.plannedCase?.existingNodeids || selected?.point?.existingCases || []).map(nodeid => <p key={nodeid}><code>{nodeid}</code></p>)}
        {selected?.plannedCase && <><h4>{t('featureCaseCleanup')}</h4><p>{selected.plannedCase.cleanup}</p>
          <h4>{t('featureCaseCollectionRoot')}</h4><p><code>{selected.plannedCase.collectionRoot || '.'}</code></p>
          {selected.plannedCase.gapReason && <p>{selected.plannedCase.gapReason}</p>}</>}
        {selected?.point && plan.cases && <><h4>{t('featureCaseName')}</h4>{plan.cases.filter(item => item.pointIds.includes(selected.point!.id)).map(item => <p key={item.id}>
          {item.id} {item.title}<br /><code>{item.functionName || t('featureCaseStrategy_' + item.strategy)}</code></p>)}</>}
      </> : <p>{selected?.requirement?.description || t('featurePlanSelectPoint')}</p>}
      {selected?.requirement && <><h4>{t('featurePlanLocator')}</h4><p>{selected.requirement.locator}</p></>}
      <h4>{t('featurePlanSource')}</h4><p>{plan.source.location}</p><p>{plan.source.revision || plan.source.sha256}</p>
    </aside></div>
  </section>;
}

export function FeatureTestPlanPage() {
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  const artifact = query.get('artifact') || '';
  return query.get('view') === 'cases' ? <FeatureCaseList key={artifact} artifactUrl={artifact} />
    : <FeatureTestPlan key={artifact} artifactUrl={artifact} />;
}
