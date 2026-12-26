// The tables whose fields queries reuse in their result validators, apart from
// convex/schema.ts for the same reason as lib/fields.ts.
import { defineTable } from "convex/server";
import { v } from "convex/values";
import {
  syllabusFactsFields,
  instructorFields,
  courseDefaultView,
  gradingSchemeEntry,
} from "./fields";

// Shared column set for per-course synced content.
export const synced = {
  userId: v.string(),
  courseCanvasId: v.number(),
  canvasId: v.number(),
  syncedAt: v.number(),
};

export const coursesTable = defineTable({
    userId: v.string(),
    canvasId: v.number(),
    name: v.string(),
    courseCode: v.string(),
    term: v.optional(v.string()),
    // Enrollment-term id and dates. Academic terms carry dates; the
    // catch-all terms Canvas admins use for orientation/advising courses
    // do not, which is how the UI tells "this semester" from "ongoing".
    termId: v.optional(v.number()),
    termStartAt: v.optional(v.number()),
    termEndAt: v.optional(v.number()),
    startAt: v.optional(v.number()),
    endAt: v.optional(v.number()),
    isFavorite: v.optional(v.boolean()),
    // How the instructor set the course up. `defaultView` is the landing
    // tab in Canvas; `tabs` is the ordered list of nav tabs the instructor
    // left visible (Canvas tab ids: home, modules, pages, files, ...).
    defaultView: v.optional(courseDefaultView),
    tabs: v.optional(v.array(v.string())),
    syllabusBody: v.optional(v.string()),
    syllabusFacts: v.optional(syllabusFactsFields),
    imageUrl: v.optional(v.string()),
    enrollmentState: v.optional(
      v.union(v.literal("active"), v.literal("completed")),
    ),
    instructors: v.optional(v.array(instructorFields)),
    verifiedInstructors: v.optional(v.array(instructorFields)),
    // Enrollment-level totals. Respect the posting policy: both are
    // undefined unless Canvas reports them, and `hideFinalGrades` means
    // the instructor hides totals entirely.
    currentScore: v.optional(v.number()),
    currentGrade: v.optional(v.string()),
    finalScore: v.optional(v.number()),
    finalGrade: v.optional(v.string()),
    hideFinalGrades: v.optional(v.boolean()),
    applyAssignmentGroupWeights: v.optional(v.boolean()),
    // The course's letter scheme when Canvas exposes it; else the UI falls
    // back to the UW scale (or the student's own cutoffs in coursePrefs).
    gradingScheme: v.optional(v.array(gradingSchemeEntry)),
    syncedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_canvasId", ["userId", "canvasId"])
    .searchIndex("search_content", { searchField: "syllabusBody", filterFields: ["userId", "canvasId"] });

export const discussionsTable = defineTable({
    ...synced,
    title: v.string(),
    message: v.optional(v.string()),
    isAnnouncement: v.boolean(),
    postedAt: v.optional(v.number()),
    lastReplyAt: v.optional(v.number()),
    dueAt: v.optional(v.number()), // graded discussions
    assignmentCanvasId: v.optional(v.number()),
    authorName: v.optional(v.string()),
    unreadCount: v.optional(v.number()),
    readState: v.optional(v.string()), // read | unread (Canvas-side)
    locked: v.optional(v.boolean()),
    pinned: v.optional(v.boolean()),
    htmlUrl: v.string(),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_dueAt", ["userId", "dueAt"])
    .index("by_user_course_announcement_postedAt", [
      "userId",
      "courseCanvasId",
      "isAnnouncement",
      "postedAt",
    ])
    .index("by_user_announcement_postedAt", ["userId", "isAnnouncement", "postedAt"])
    .searchIndex("search_content", { searchField: "message", filterFields: ["userId", "courseCanvasId"] });

export const pagesTable = defineTable({
    ...synced, // canvasId = page_id
    url: v.string(), // slug; the stable key Canvas uses in links
    title: v.string(),
    body: v.optional(v.string()),
    isFrontPage: v.boolean(),
    contentUnavailable: v.optional(v.boolean()),
    published: v.boolean(),
    updatedAt: v.optional(v.number()),
    htmlUrl: v.string(),
    lockedForUser: v.optional(v.boolean()),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_course_url", ["userId", "courseCanvasId", "url"])
    .index("by_user_course_front", ["userId", "courseCanvasId", "isFrontPage"])
    .searchIndex("search_content", { searchField: "body", filterFields: ["userId", "courseCanvasId"] });
