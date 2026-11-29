export interface FinalCounts { total: number; passed: number; failed: number; error: number; unknown?: number }
export interface TrendPoint {
  taskId: string; name?: string; status?: string; testType?: string; analysisStatus?: string; scheduledFor?: string; seriesRunSequence?: number;
  finalCounts?: FinalCounts | null; finalComplete?: boolean;
}
interface AnalysisGroup { tasks?: TrendPoint[]; summary?: Record<string, unknown> }
export interface CycleAnalysis { summary?: Record<string, number>; groups?: { feature?: AnalysisGroup; regression?: AnalysisGroup }; trend?: TrendPoint[] }

const chartCountKeys = ['total', 'passed', 'failed', 'error'] as const;

function countedTrendPoint(point: TrendPoint): TrendPoint {
  const counts = point.finalCounts;
  if (!counts || !chartCountKeys.every(key => Number.isFinite(counts[key]))) {
    return { ...point, finalCounts: null, finalComplete: false };
  }
  return point;
}

export function cycleTrend(analysis?: CycleAnalysis | null): TrendPoint[] {
  const points = new Map<string, TrendPoint>();
  for (const point of analysis?.trend || []) points.set(point.taskId, point);
  for (const kind of ['feature', 'regression'] as const) {
    for (const point of analysis?.groups?.[kind]?.tasks || []) points.set(point.taskId, { ...point, testType: point.testType || kind });
  }
  return [...points.values()].map(countedTrendPoint)
    .filter(point => point.status === 'waiting_review' || (point.status === 'stopped' && point.finalCounts))
    .sort((a, b) => Date.parse(a.scheduledFor || '') - Date.parse(b.scheduledFor || '')
      || Number(a.seriesRunSequence || 0) - Number(b.seriesRunSequence || 0) || a.taskId.localeCompare(b.taskId));
}
