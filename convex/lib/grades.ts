// Grade arithmetic, shared by the Grades index, the course gradebook and
// what-if. Canvas's own number is always what the page shows as "current";
// this module exists for the things Canvas does not report — coverage,
// group subtotals, hypotheticals and "needed on the rest".
//
// Rules (docs/overview.html, docs/grades.html):
// - A row counts only when posted (the query already withholds unposted
//   scores). Excused and `omitFromFinalGrade` rows never count.
// - Drop-lowest / drop-highest are applied per group by percentage, honouring
//   `neverDrop`; which row is dropped is recomputed for every what-if.
// - Weighted courses rescale weights across the groups that have a grade,
//   exactly as Canvas's "current" score does.

export interface GradeRow {
  canvasId: number;
  name: string;
  pointsPossible?: number;
  dueAt?: number;
  omitFromFinalGrade?: boolean;
  gradingType?: string;
  score?: number;
  grade?: string;
  postedAt?: number;
  submittedAt?: number;
  late?: boolean;
  missing?: boolean;
  excused?: boolean;
  median?: number;
}

export interface GradeGroup {
  canvasId: number;
  name: string;
  position: number;
  groupWeight?: number;
  dropLowest?: number;
  dropHighest?: number;
  neverDrop?: number[];
  assignments: GradeRow[];
}

export interface SchemeEntry {
  name: string;
  value: number; // lower bound as a fraction: 0.93 = 93%
}

export interface GradeCourse {
  currentScore?: number;
  currentGrade?: string;
  finalScore?: number;
  finalGrade?: string;
  hideFinalGrades?: boolean;
  applyAssignmentGroupWeights?: boolean;
  gradingScheme?: SchemeEntry[];
  gradeCutoffs?: SchemeEntry[];
}

export interface Gradebook {
  course: GradeCourse;
  groups: GradeGroup[];
}

/** UW–Madison's standard scale, used when Canvas exposes no scheme. */
export const UW_SCALE: SchemeEntry[] = [
  { name: "A", value: 0.93 },
  { name: "AB", value: 0.88 },
  { name: "B", value: 0.83 },
  { name: "BC", value: 0.78 },
  { name: "C", value: 0.7 },
  { name: "D", value: 0.6 },
  { name: "F", value: 0 },
];

/** The cutoffs in force: the student's own, else Canvas's, else UW's. */
export function schemeFor(course: GradeCourse): SchemeEntry[] {
  const scheme = course.gradeCutoffs ?? course.gradingScheme ?? UW_SCALE;
  return [...scheme].sort((a, b) => b.value - a.value);
}

/** Letter for a percentage score (0..100). */
export function letterFor(score: number, scheme: SchemeEntry[]): string | undefined {
  const fraction = score / 100;
  return scheme.find((entry) => fraction >= entry.value - 1e-9)?.name;
}

/** Hypothetical scores keyed by assignment canvasId. */
export type WhatIf = ReadonlyMap<number, number>;

export interface RowResult {
  row: GradeRow;
  /** Excluded from every sum: omitted, excused or not gradeable. */
  counted: boolean;
  /** Has a real or hypothetical score. */
  graded: boolean;
  hypothetical: boolean;
  dropped: boolean;
  /** The score in force (hypothetical over real). */
  effectiveScore?: number;
}

export interface GroupResult {
  group: GradeGroup;
  rows: RowResult[];
  /** Points earned on kept graded rows. */
  earned: number;
  /** Points possible on kept graded rows. */
  gradedPossible: number;
  /** Points possible on every graded row, dropped ones included. */
  settledPossible: number;
  /** Points possible on counted rows that have no score yet. */
  ungradedPossible: number;
  /** earned / gradedPossible, in percent; undefined with nothing graded. */
  percent?: number;
  /** How much of this group is settled, 0..1 by points. */
  coverage: number;
  gradedCount: number;
  countedCount: number;
  /** The weight in force (0 in a points course). */
  weight: number;
}

export interface Summary {
  weighted: boolean;
  groups: GroupResult[];
  /** Local percentage over graded work; undefined with nothing graded. */
  score?: number;
  /** Share of the final grade already decided, 0..1. */
  coverage: number;
  /** Points still to be graded across counted rows. */
  pointsRemaining: number;
  /** Number of hypothetical rows in force. */
  edits: number;
  /** Total possible points across counted rows (points courses). */
  pointsPossible: number;
  /** Points earned so far (points courses). */
  pointsEarned: number;
}

function pct(earned: number, possible: number): number | undefined {
  return possible > 0 ? (earned / possible) * 100 : undefined;
}

const EMPTY_WHAT_IF: WhatIf = new Map();

function summarizeGroup(
  group: GradeGroup,
  whatIf: WhatIf,
  weighted: boolean,
): { result: GroupResult; hypotheticalCount: number } {
  const assignments = group.assignments;
  const n = assignments.length;
  const hasWhatIf = whatIf.size > 0;
  const dropLow = group.dropLowest ?? 0;
  const dropHigh = group.dropHighest ?? 0;
  const hasDrops = dropLow > 0 || dropHigh > 0;
  const protectedIds =
    hasDrops && group.neverDrop && group.neverDrop.length > 0
      ? new Set(group.neverDrop)
      : undefined;

  const rows: RowResult[] = new Array(n);
  let earned = 0;
  let gradedPossible = 0;
  let settledPossible = 0;
  let ungradedPossible = 0;
  let gradedCount = 0;
  let countedCount = 0;
  let hypotheticalCount = 0;

  let poolRows: RowResult[] | undefined;
  let poolScores: number[] | undefined;
  let poolPoss: number[] | undefined;
  let allSamePoints = true;
  let firstPoints = -1;

  if (hasDrops) {
    poolRows = [];
    poolScores = [];
    poolPoss = [];
  }

  for (let i = 0; i < n; i++) {
    const row = assignments[i];
    const hypothetical = hasWhatIf && whatIf.has(row.canvasId);
    const possible = row.pointsPossible ?? 0;
    const counted =
      row.omitFromFinalGrade !== true &&
      row.excused !== true &&
      row.gradingType !== "not_graded" &&
      possible >= 0;
    const effectiveScore = hypothetical ? whatIf.get(row.canvasId) : row.score;
    const graded = counted && effectiveScore !== undefined;
    const isHypo = counted && hypothetical;
    const rr: RowResult = {
      row,
      counted,
      graded,
      hypothetical: isHypo,
      dropped: false,
      effectiveScore,
    };
    rows[i] = rr;

    if (!counted) continue;
    countedCount++;
    if (isHypo) hypotheticalCount++;
    if (graded) {
      gradedCount++;
      const score = effectiveScore!;
      earned += score;
      gradedPossible += possible;
      settledPossible += possible;
      if (hasDrops && (protectedIds === undefined || !protectedIds.has(row.canvasId))) {
        poolRows!.push(rr);
        poolScores!.push(score);
        poolPoss!.push(possible);
        if (firstPoints === -1) firstPoints = possible;
        else if (possible !== firstPoints) allSamePoints = false;
      }
    } else {
      ungradedPossible += possible;
    }
  }

  if (hasDrops && poolRows!.length > 0 && gradedCount > 1) {
    const pRows = poolRows!;
    const pScores = poolScores!;
    const pPoss = poolPoss!;
    const poolLen = pRows.length;
    let keptCount = gradedCount;

    // Equal-points O(N) fast path: when every candidate has the same positive
    // pointsPossible and removing all drops leaves > 0 points, dropping the
    // item maximizing (earned - score) / (possible - p) is strictly equivalent
    // to picking the lowest score (and highest score for dropHigh).
    const maxDrops = Math.min(dropLow + dropHigh, keptCount - 1, poolLen);
    if (allSamePoints && firstPoints > 0 && gradedPossible - maxDrops * firstPoints > 0) {
      for (let d = 0; d < dropLow && keptCount > 1; d++) {
        let bestIdx = -1;
        let minScore = Infinity;
        for (let j = 0; j < poolLen; j++) {
          if (pPoss[j] < 0) continue;
          const sc = pScores[j];
          if (sc < minScore) {
            minScore = sc;
            bestIdx = j;
          }
        }
        if (bestIdx < 0) break;
        pRows[bestIdx].dropped = true;
        earned -= pScores[bestIdx];
        gradedPossible -= firstPoints;
        pPoss[bestIdx] = -1;
        keptCount--;
      }
      for (let d = 0; d < dropHigh && keptCount > 1; d++) {
        let bestIdx = -1;
        let maxScore = -Infinity;
        for (let j = 0; j < poolLen; j++) {
          if (pPoss[j] < 0) continue;
          const sc = pScores[j];
          if (sc > maxScore) {
            maxScore = sc;
            bestIdx = j;
          }
        }
        if (bestIdx < 0) break;
        pRows[bestIdx].dropped = true;
        earned -= pScores[bestIdx];
        gradedPossible -= firstPoints;
        pPoss[bestIdx] = -1;
        keptCount--;
      }
    } else {
      // General variable-points greedy Canvas drop rules over flat numeric arrays.
      for (let d = 0; d < dropLow && keptCount > 1; d++) {
        let bestIdx = -1;
        let bestPercent = -Infinity;
        for (let j = 0; j < poolLen; j++) {
          const pp = pPoss[j];
          if (pp < 0) continue;
          const remPossible = gradedPossible - pp;
          const p = remPossible > 0 ? (earned - pScores[j]) / remPossible : 0;
          if (p > bestPercent) {
            bestPercent = p;
            bestIdx = j;
          }
        }
        if (bestIdx < 0) break;
        pRows[bestIdx].dropped = true;
        earned -= pScores[bestIdx];
        gradedPossible -= pPoss[bestIdx];
        pPoss[bestIdx] = -1;
        keptCount--;
      }
      for (let d = 0; d < dropHigh && keptCount > 1; d++) {
        let bestIdx = -1;
        let bestPercent = Infinity;
        for (let j = 0; j < poolLen; j++) {
          const pp = pPoss[j];
          if (pp < 0) continue;
          const remPossible = gradedPossible - pp;
          const p = remPossible > 0 ? (earned - pScores[j]) / remPossible : 0;
          if (p < bestPercent) {
            bestPercent = p;
            bestIdx = j;
          }
        }
        if (bestIdx < 0) break;
        pRows[bestIdx].dropped = true;
        earned -= pScores[bestIdx];
        gradedPossible -= pPoss[bestIdx];
        pPoss[bestIdx] = -1;
        keptCount--;
      }
    }
  }

  const total = settledPossible + ungradedPossible;
  return {
    result: {
      group,
      rows,
      earned,
      gradedPossible,
      settledPossible,
      ungradedPossible,
      percent: pct(earned, gradedPossible),
      coverage: total > 0 ? settledPossible / total : 0,
      gradedCount,
      countedCount,
      weight: weighted ? (group.groupWeight ?? 0) : 0,
    },
    hypotheticalCount,
  };
}

export function summarize(book: Gradebook, whatIf: WhatIf = EMPTY_WHAT_IF): Summary {
  const weighted = book.course.applyAssignmentGroupWeights === true;
  const rawGroups = book.groups;
  const gLen = rawGroups.length;
  const groups: GroupResult[] = new Array(gLen);

  let edits = 0;
  let pointsRemaining = 0;
  let pointsEarned = 0;
  let pointsGraded = 0;
  let pointsSettled = 0;
  let totalWeight = 0;
  let gradedWeight = 0;
  let weightedSum = 0;
  let weightedCoverage = 0;

  for (let i = 0; i < gLen; i++) {
    const { result: g, hypotheticalCount } = summarizeGroup(rawGroups[i], whatIf, weighted);
    groups[i] = g;
    edits += hypotheticalCount;
    pointsRemaining += g.ungradedPossible;
    pointsEarned += g.earned;
    pointsGraded += g.gradedPossible;
    pointsSettled += g.settledPossible;
    if (weighted && g.weight > 0 && g.settledPossible + g.ungradedPossible > 0) {
      totalWeight += g.weight;
      weightedCoverage += g.weight * g.coverage;
      if (g.percent !== undefined) {
        gradedWeight += g.weight;
        weightedSum += g.weight * g.percent;
      }
    }
  }

  const pointsPossible = pointsGraded + pointsRemaining;

  if (!weighted) {
    return {
      weighted,
      groups,
      score: pct(pointsEarned, pointsGraded),
      coverage:
        pointsSettled + pointsRemaining > 0
          ? pointsSettled / (pointsSettled + pointsRemaining)
          : 0,
      pointsRemaining,
      edits,
      pointsPossible,
      pointsEarned,
    };
  }

  return {
    weighted,
    groups,
    score: gradedWeight > 0 ? weightedSum / gradedWeight : undefined,
    coverage: totalWeight > 0 ? weightedCoverage / totalWeight : 0,
    pointsRemaining,
    edits,
    pointsPossible,
    pointsEarned,
  };
}

/**
 * The percentage needed on every remaining point to finish at `target`
 * (0..100). Projects the final grade as a linear function of one uniform
 * score on all ungraded, counted work; drop rules are left as they stand.
 * Undefined when nothing is left to grade.
 */
export function neededForTarget(summary: Summary, target: number): number | undefined {
  if (summary.pointsRemaining <= 0) return undefined;
  let base = 0; // final score if the rest scores 0
  let slope = 0; // gain per 1% on the rest
  if (summary.weighted) {
    const carrying = summary.groups.filter(
      (g) => g.weight > 0 && g.gradedPossible + g.ungradedPossible > 0,
    );
    const totalWeight = carrying.reduce((n, g) => n + g.weight, 0);
    if (totalWeight <= 0) return undefined;
    for (const g of carrying) {
      const possible = g.gradedPossible + g.ungradedPossible;
      base += (g.weight / totalWeight) * (g.earned / possible) * 100;
      slope += (g.weight / totalWeight) * (g.ungradedPossible / possible);
    }
  } else {
    const possible = summary.pointsPossible;
    if (possible <= 0) return undefined;
    base = (summary.pointsEarned / possible) * 100;
    slope = summary.pointsRemaining / possible;
  }
  if (slope <= 0) return undefined;
  return (target - base) / slope;
}

/** The most recently posted graded row, for "latest posted". */
export function latestPosted(book: Gradebook): GradeRow | undefined {
  let best: GradeRow | undefined;
  for (const group of book.groups) {
    for (const row of group.assignments) {
      if (row.postedAt === undefined || row.score === undefined) continue;
      if (best === undefined || (best.postedAt ?? 0) < row.postedAt) best = row;
    }
  }
  return best;
}
