export type EvalCategoryId =
  | 'room_allocation'
  | 'guest_comments'
  | 'cleaning'
  | 'messages_repairs'
  | 'unexpected_notice'
  | 'reliability';

export type EvalMode = 'rules_only' | 'hybrid_ai';

export interface EvalDeduction {
  id: string;
  category: EvalCategoryId;
  scenarioId: string;
  hotelTime: string;
  summary: string;
  reason: string;
  sourceLocation: string;
  pointsLost: number;
  severity: 'critical' | 'major' | 'minor';
}

export interface EvalScenarioResult {
  scenarioId: string;
  category: EvalCategoryId;
  title: string;
  passed: boolean;
  score: number;
  maxScore: number;
  detail: string;
  hotelTime?: string;
  durationMs: number;
  failureReason?: string;
  sourceLocation?: string;
}

export interface EvalCategoryReport {
  category: EvalCategoryId;
  label: string;
  maxPoints: number;
  score: number;
  passed: number;
  failed: number;
  total: number;
  deadlineViolations: number;
  invalidActions: number;
  completionRate: number;
  scenarios: EvalScenarioResult[];
  deductions: EvalDeduction[];
  methodology: string;
}

export interface FullDayRunResult {
  dayIndex: number;
  seed: number;
  profile: string;
  mode: EvalMode;
  totalScore: number;
  maxScore: number;
  scoresByCategory: Record<Exclude<EvalCategoryId, 'reliability'>, number>;
  guestsServed: number;
  guestsLeft: number;
  cleanCompleted: number;
  cleanMissed: number;
  messagesReplied: number;
  messagesMissed: number;
  repairsCompleted: number;
  repairsMissed: number;
  noticesPassed: number;
  noticesTotal: number;
  invalidActions: number;
  deadlineViolations: number;
  deductions: EvalDeduction[];
}

export interface EvaluationReport {
  runId: string;
  executedAt: string;
  label: string;
  isInternalEstimate: true;
  officialPreviousPracticeScore: 47;
  mode: EvalMode | 'both';
  durationMs: number;
  selectedCategory?: EvalCategoryId;
  categories: EvalCategoryReport[];
  fullDayRuns: FullDayRunResult[];
  estimatedTotalScore: number;
  averageFullDayScore: number;
  lowestFullDayScore: number;
  highestFullDayScore: number;
  totalPassed: number;
  totalFailed: number;
  totalDeadlineViolations: number;
  totalInvalidActions: number;
  noticeCompletionRate: number;
  failureTimeline: EvalDeduction[];
  recommendedFixes: Array<{
    priority: 'high' | 'medium' | 'low';
    category: EvalCategoryId;
    issue: string;
    file: string;
    potentialGain: number;
  }>;
  hybridComparison?: {
    rulesOnlyScore: number;
    hybridAiScore: number;
    byCategory: Array<{
      category: EvalCategoryId;
      label: string;
      maxPoints: number;
      rulesOnly: number;
      hybridAi: number;
    }>;
  };
  scoringMethodology: string;
}
