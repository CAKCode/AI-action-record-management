import { lazy, Suspense, useState } from 'react';
import { Alert, Button, Modal, Spin, Steps, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { Task } from '../../api/types';
import { api } from '../../api/client';
import { taskIdentityHeaders } from '../../api/task-operations';
import { usePreferences } from '../../app/preferences';
const FeatureTestPlan = lazy(() => import('./FeatureTestPlan').then(module => ({ default: module.FeatureTestPlan })));
const FeatureCaseList = lazy(() => import('./FeatureCaseList').then(module => ({ default: module.FeatureCaseList })));
interface Artifact { url: string; previewUrl?: string; fileName: string }
interface Stage { key: string; status: string; evidence?: { artifact?: Artifact; commit?: string; remoteCommit?: string } }
interface Workflow { revision: number; configuration: { version: string; business: string; branch: string; source: { title: string; location: string } } | null;
  baseline: { baseBranch: string; baseCommit: string } | null; stages: Stage[] }
const labels: Record<string, string> = { analysis: 'featureStageAnalysis', 'case-design': 'featureStageDesign', 'test-plan': 'featureStagePlan',
  cases: 'featureStageCases', review: 'featureStageReview', validation: 'featureStageValidation', delivery: 'featureStageDelivery' };

function useFeatureWorkflow(task: Task) {
  return useQuery({ queryKey: ['feature-workflow', task.id, task.createdAt],
    queryFn: ({ signal }) => api<Workflow>(`/api/sessions/${encodeURIComponent(task.id)}/feature-workflow`, { signal, headers: taskIdentityHeaders(task) }),
    refetchInterval: query => task.status !== 'completed' && !query.state.data?.stages.every(stage => stage.status === 'succeeded') ? 2000 : false });
}

export function FeatureWorkflowSummary({ task }: { task: Task }) {
  const { t } = usePreferences();
  const [preview, setPreview] = useState<'map' | 'cases' | null>(null);
  const query = useFeatureWorkflow(task);
  if (query.error) return <Alert type="error" title={query.error.message} />;
  if (!query.data || task.status === 'completed' && !query.data.revision) return null;
  const workflow = query.data;
  const plan = workflow.stages.find(stage => stage.key === 'test-plan')?.evidence?.artifact;
  const delivery = workflow.stages.find(stage => stage.key === 'delivery');
  const branch = workflow.configuration?.branch;
  const commit = delivery?.evidence?.remoteCommit || delivery?.evidence?.commit;
  const current = workflow.stages.findIndex(stage => stage.status !== 'succeeded');
  return <section className="feature-workflow feature-workflow-summary" data-testid="feature-workflow-summary">
    <div className="feature-workflow-heading"><strong>{t('featureWorkflowTitle')}</strong>
      {branch && <Tag color={delivery?.status === 'succeeded' ? 'success' : delivery?.status === 'failed' ? 'error' : 'default'}>
        {t(delivery?.status === 'succeeded' ? 'featureBranchPushed' : 'featureBranchNotPushed')}</Tag>}
    </div>
    <dl className="feature-workflow-summary-delivery">
      <div><dt>{t('featureDeliveryBranch')}</dt><dd data-testid="feature-summary-branch">{branch
        ? <Typography.Text code copyable={{ text: branch, tooltips: [t('featureCopyBranch'), t('featureCopied')] }}>{branch}</Typography.Text>
        : <span className="inline-note">{t('featureBranchAwaiting')}</span>}</dd></div>
      <div><dt>{t('featureDeliveryCommit')}</dt><dd data-testid="feature-summary-commit">{commit
        ? <Typography.Text code copyable={{ text: commit, tooltips: [t('featureCopyCommit'), t('featureCopied')] }}>{commit}</Typography.Text>
        : <span className="inline-note">{t('featureCommitAwaiting')}</span>}</dd></div>
    </dl>
    <div className="feature-workflow-summary-layout">
      <Steps size="small" orientation="vertical" current={current === -1 ? workflow.stages.length : current} items={workflow.stages.map(stage => ({
        key: stage.key, title: <span data-summary-stage={stage.key}>{t(labels[stage.key] || stage.key)}</span>,
        status: stage.status === 'succeeded' ? 'finish' : stage.status === 'failed' ? 'error' : stage.status === 'running' ? 'process' : 'wait',
      }))} />
      <div className="feature-workflow-summary-map"><h3>{t('featurePlanMap')}</h3>
        {plan ? <button type="button" className="feature-plan-summary-preview" aria-label={t('featurePlanEnlarge')} onClick={() => setPreview('map')}>
          <Suspense fallback={<Spin />}><FeatureTestPlan artifactUrl={plan.url} thumbnail /></Suspense>
          <span className="feature-plan-summary-enlarge">{t('featurePlanEnlarge')}</span>
        </button> : <p className="inline-note">{t('featurePlanAwaiting')}</p>}
        {plan && <Button size="small" className="block-gap" onClick={() => setPreview('cases')}>{t('featureCaseListPreview')}</Button>}
      </div>
    </div>
    {!workflow.configuration && <p className="inline-note">{t('featureWorkflowAwaitingSource')}</p>}
    <Modal open={Boolean(preview)} onCancel={() => setPreview(null)} footer={null} width="min(1600px, calc(100vw - 48px))"
      title={t(preview === 'cases' ? 'featureCaseListPreview' : 'featurePlanMap')} destroyOnHidden>
      {preview && plan && <Suspense fallback={<Spin />}>{preview === 'cases'
        ? <FeatureCaseList artifactUrl={plan.url} /> : <FeatureTestPlan artifactUrl={plan.url} />}</Suspense>}
    </Modal>
  </section>;
}
