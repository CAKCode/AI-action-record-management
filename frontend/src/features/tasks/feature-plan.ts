import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import model from '../../../../public/feature-plan.js';

export interface FeaturePoint {
  id: string; title: string; kind: string; priority: string; coverage: string;
  preconditions: string; inputs: string; steps: string[]; expected: string[]; existingCases: string[];
}
export interface FeatureRequirement {
  id: string; title: string; locator: string; description: string; points: FeaturePoint[];
}
export interface PlannedFeatureCase {
  id: string; title: string; functionName: string; filePath: string; collectionRoot: string; className: string; strategy: string;
  pointIds: string[]; preconditions: string; inputs: string; parameters: string; steps: string[];
  expected: string[]; cleanup: string; existingNodeids: string[]; gapReason: string;
}
export interface FeaturePlan {
  schemaVersion: number; title: string; version: string; business: string;
  source: { title: string; location: string; revision: string; sha256: string };
  requirements: FeatureRequirement[]; cases?: PlannedFeatureCase[];
}
export function useFeaturePlan(artifactUrl: string) {
  const validUrl = /^\/api\/sessions\/[A-Za-z0-9_-]+\/skill-reports\/[A-Za-z0-9_-]+\/artifacts\/[A-Za-z0-9_-]+$/.test(artifactUrl);
  const query = useQuery({ queryKey: ['feature-test-plan', artifactUrl], enabled: validUrl, staleTime: Infinity,
    queryFn: async ({ signal }) => model.normalizePlan(await api(artifactUrl, { signal })) as FeaturePlan });
  return { ...query, validUrl };
}
