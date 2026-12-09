import { useState } from 'react';
import { Alert, Input, Spin, Tag } from 'antd';
import { usePreferences } from '../../app/preferences';
import { useFeaturePlan } from './feature-plan';

export function FeatureCaseList({ artifactUrl }: { artifactUrl: string }) {
  const { t } = usePreferences();
  const [search, setSearch] = useState('');
  const query = useFeaturePlan(artifactUrl);
  if (!query.validUrl) return <Alert type="error" title={t('featurePlanInvalidUrl')} />;
  if (query.error) return <Alert type="error" title={query.error.message} />;
  if (!query.data) return <Spin />;
  const cases = query.data.cases || [];
  const keyword = search.trim().toLowerCase();
  const filtered = cases.filter(item => [item.id, item.title, item.functionName, item.filePath, ...item.pointIds]
    .join(' ').toLowerCase().includes(keyword));
  return <section className="feature-case-list" data-testid="feature-case-list">
    <div className="feature-case-list-toolbar"><div><strong>{query.data.title}</strong>
      <p className="inline-note">{cases.length} {t('featureDesignedCases')} · {t('featurePlannedNamesHint')}</p></div>
      <Input aria-label={t('featureCaseSearch')} placeholder={t('featureCaseSearch')} value={search}
        onChange={event => setSearch(event.target.value)} allowClear />
    </div>
    {!cases.length ? <Alert type="info" title={t('featureLegacyCaseList')} /> : <div className="feature-case-table-wrap">
      <table className="feature-case-table"><thead><tr>
        {[['id', 'featureCaseName'], ['target', 'featurePlannedTarget'], ['points', 'featureCasePoints'],
          ['strategy', 'featureCaseStrategy'], ['existing', 'featurePlanExistingCases'], ['design', 'featureCaseDesign']]
          .map(([key, label]) => <th key={key}>{t(label)}</th>)}
      </tr></thead><tbody>{filtered.map(item => <tr key={item.id}>
        <td><code>{item.id}</code><strong>{item.title}</strong></td>
        <td><code>{item.functionName || '—'}</code><code>{[item.filePath, item.className].filter(Boolean).join('::') || '—'}</code></td>
        <td>{item.pointIds.join(', ')}</td>
        <td><Tag>{t('featureCaseStrategy_' + item.strategy)}</Tag>{item.gapReason && <p>{item.gapReason}</p>}</td>
        <td>{item.existingNodeids.map(nodeid => <code key={nodeid}>{nodeid}</code>)}</td>
        <td><details><summary>{t('featureCaseDesign')}</summary>
          <h4>{t('featurePlanPreconditions')}</h4><p>{item.preconditions}</p>
          <h4>{t('featurePlanInputs')}</h4><p>{item.inputs}</p>
          <h4>{t('featureCaseCollectionRoot')}</h4><p><code>{item.collectionRoot || '.'}</code></p>
          {item.parameters && <><h4>{t('featureCaseParameters')}</h4><p>{item.parameters}</p></>}
          <h4>{t('featurePlanSteps')}</h4><ol>{item.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
          <h4>{t('featurePlanExpected')}</h4><ol>{item.expected.map((expected, i) => <li key={i}>{expected}</li>)}</ol>
          <h4>{t('featureCaseCleanup')}</h4><p>{item.cleanup}</p>
        </details></td>
      </tr>)}</tbody></table>
      {!filtered.length && <p className="inline-note">{t('featureCaseNoMatches')}</p>}
    </div>}
  </section>;
}
