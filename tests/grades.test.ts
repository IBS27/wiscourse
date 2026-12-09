import { describe, expect, it } from "vitest";
import { neededForTarget, summarize, type Gradebook } from "../convex/lib/grades";

const weighted: Gradebook = {
  course: { applyAssignmentGroupWeights: true, currentScore: 92.7 },
  groups: [
    {
      canvasId: 1,
      name: "Projects",
      position: 1,
      groupWeight: 50,
      assignments: [
        { canvasId: 11, name: "P1", pointsPossible: 100, score: 94, postedAt: 1 },
        { canvasId: 12, name: "P2", pointsPossible: 100, score: 88, postedAt: 2 },
        { canvasId: 13, name: "P3", pointsPossible: 100 },
      ],
    },
    {
      canvasId: 2,
      name: "Exams",
      position: 2,
      groupWeight: 35,
      assignments: [{ canvasId: 21, name: "Midterm", pointsPossible: 100 }],
    },
    {
      canvasId: 3,
      name: "Homework",
      position: 3,
      groupWeight: 15,
      dropLowest: 1,
      assignments: [
        { canvasId: 31, name: "HW1", pointsPossible: 20, score: 20, postedAt: 3 },
        { canvasId: 32, name: "HW2", pointsPossible: 20, score: 17, postedAt: 4 },
        { canvasId: 33, name: "HW3", pointsPossible: 20, score: 19, postedAt: 5 },
        { canvasId: 34, name: "HW4", pointsPossible: 20 },
        { canvasId: 35, name: "Excused", pointsPossible: 20, excused: true },
        { canvasId: 36, name: "Syllabus quiz", pointsPossible: 5, score: 5, postedAt: 6, omitFromFinalGrade: true },
      ],
    },
  ],
};

describe("grades", () => {
  it("rescales weights across graded groups, applies drop rules, and excludes excused/omitted rows", () => {
    const s = summarize(weighted);
    const [projects, exams, homework] = s.groups;
    expect(projects.percent).toBeCloseTo(91);
    expect(exams.percent).toBeUndefined();
    expect(homework.rows.find((r) => r.row.canvasId === 32)?.dropped).toBe(true);
    expect(homework.percent).toBeCloseTo(97.5);
    expect(homework.rows.find((r) => r.row.canvasId === 35)?.counted).toBe(false);
    expect(homework.rows.find((r) => r.row.canvasId === 36)?.counted).toBe(false);
    expect(s.score).toBeCloseTo((50 * 91 + 15 * 97.5) / 65);
    expect(s.coverage).toBeCloseTo((50 * (2 / 3) + 15 * (60 / 80)) / 100);
  });

  it("recomputes drops and totals under what-if scores", () => {
    const s = summarize(weighted, new Map([[21, 94], [34, 10]]));
    expect(s.groups[1].percent).toBeCloseTo(94);
    const hw = s.groups[2];
    expect(hw.rows.find((r) => r.row.canvasId === 34)?.dropped).toBe(true);
    expect(hw.rows.find((r) => r.row.canvasId === 32)?.dropped).toBe(false);
    expect(hw.percent).toBeCloseTo(((20 + 17 + 19) / 60) * 100);
  });

  it("projects the exact score needed on remaining work to hit a target", () => {
    const s = summarize(weighted);
    const needed = neededForTarget(s, 93)!;
    const whatIf = new Map<number, number>();
    for (const g of s.groups) {
      for (const r of g.rows) {
        if (r.counted && !r.graded) whatIf.set(r.row.canvasId, ((r.row.pointsPossible ?? 0) * needed) / 100);
      }
    }
    expect(summarize(weighted, whatIf).score).toBeCloseTo(93, 5);
  });

  it("drops the row whose removal helps the most and respects neverDrop and the keep-one floor", () => {
    const group = (assignments: Gradebook["groups"][number]["assignments"], rules: Partial<Gradebook["groups"][number]> = {}) =>
      summarize({
        course: { applyAssignmentGroupWeights: false },
        groups: [{ canvasId: 1, name: "G", position: 1, assignments, ...rules }],
      }).groups[0];

    const byImpact = group(
      [
        { canvasId: 1, name: "a", pointsPossible: 10, score: 1, postedAt: 1 },
        { canvasId: 2, name: "b", pointsPossible: 100, score: 50, postedAt: 1 },
        { canvasId: 3, name: "c", pointsPossible: 100, score: 90, postedAt: 1 },
      ],
      { dropLowest: 1 },
    );
    expect(byImpact.rows.find((r) => r.row.canvasId === 2)?.dropped).toBe(true);
    expect(byImpact.percent).toBeCloseTo((91 / 110) * 100);

    const protectedFloor = group(
      [
        { canvasId: 1, name: "keep", pointsPossible: 100, score: 100, postedAt: 1 },
        { canvasId: 2, name: "zero", pointsPossible: 100, score: 0, postedAt: 1 },
      ],
      { dropLowest: 1, neverDrop: [1] },
    );
    expect(protectedFloor.rows.find((r) => r.row.canvasId === 2)?.dropped).toBe(true);
    expect(group([{ canvasId: 2, name: "only", pointsPossible: 100, score: 0, postedAt: 1 }], { dropLowest: 1 }).rows[0].dropped).toBe(false);
  });

  it("sums points across groups in unweighted courses", () => {
    const points: Gradebook = {
      course: { applyAssignmentGroupWeights: false },
      groups: [
        {
          canvasId: 1, name: "Problem sets", position: 1, groupWeight: 0,
          assignments: [
            { canvasId: 1, name: "PS1", pointsPossible: 25, score: 22, postedAt: 1 },
            { canvasId: 2, name: "PS2", pointsPossible: 25, score: 23, postedAt: 2 },
            { canvasId: 3, name: "PS3", pointsPossible: 25 },
          ],
        },
        {
          canvasId: 2, name: "Quizzes", position: 2, groupWeight: 0,
          assignments: [
            { canvasId: 4, name: "Q1", pointsPossible: 20, score: 18, postedAt: 3 },
            { canvasId: 5, name: "Q2", pointsPossible: 20, score: 15, postedAt: 4 },
            { canvasId: 6, name: "Q3", pointsPossible: 20 },
          ],
        },
      ],
    };
    const s = summarize(points);
    expect(s.weighted).toBe(false);
    expect(s.score).toBeCloseTo((78 / 90) * 100);
    expect(neededForTarget(s, 90)).toBeCloseTo(((0.9 * 135 - 78) / 45) * 100);
    expect(neededForTarget(summarize(points, new Map([[3, 25], [6, 20]])), 90)).toBeUndefined();
  });
});
