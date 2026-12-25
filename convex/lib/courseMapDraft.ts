// The zod schema the interpreter model must fill in. Kept out of courseMap.ts,
// which convex/schema.ts imports: Convex evaluates a function's whole import
// graph when it starts, and zod is most of a query's code. Import this file
// only as a type outside the Node-side interpreter.
import { z } from "zod";

const proof = z
  .array(
    z.object({
      sourceId: z.string().max(200),
      quote: z.string().min(8).max(600),
    }),
  )
  .min(1)
  .max(5);
const id = z.string().min(1).max(200);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
// Entries give month and day only; the model garbles years it composes itself.
const monthDay = z.object({
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
});
export const courseMapSchema = z.object({
  organization: z.enum(["weekly", "topical", "resources", "mixed"]),
  summary: z.string().max(1600),
  sections: z
    .array(
      z.object({
        id: id,
        title: z.string().max(200),
        kind: z.enum(["week", "topic", "resources"]),
        resourceIds: z.array(id).max(300),
        teachingDates: z.object({ start: day, end: day }).nullable(),
        entries: z
          .array(
            z.object({
              title: z.string().max(200),
              date: monthDay.nullable(),
              resourceIds: z.array(id).max(20),
              evidence: proof.max(2),
            }),
          )
          .max(40),
        evidence: proof,
      }),
    )
    .min(1)
    .max(40),
  essentials: z
    .array(
      z.object({ label: z.string().max(200), resourceId: id, evidence: proof }),
    )
    .max(20),
  conflicts: z
    .array(z.object({ message: z.string().max(600), evidence: proof }))
    .max(20),
  unresolvedResourceIds: z.array(id).max(1000),
});
/** Model output, before tidyCourseMap turns it into a stored CourseMap. */
export type CourseMapDraft = z.infer<typeof courseMapSchema>;
