import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { omit } from "convex-helpers";
import { courseMapValidator, resultResourceValidator } from "./lib/courseMap";
import {
  submissionFields,
  scoreStatisticsFields,
  moduleState,
  moduleItemType,
  completionRequirement,
  entityKind,
  todoCanvasKind,
  gradingSchemeEntry,
  meetingKind,
  subtask,
  courseColor,
  assistantOp,
  submissionKind,
  outboxFile,
  outboxStatus,
  outboxErrorKind,
} from "./lib/fields";
import { coursesTable, discussionsTable, pagesTable, synced } from "./lib/mirrorTables";
import { searchFields } from "./lib/searchFields";

// Design rule: mirror Canvas's native containers faithfully (modules, pages,
// files, quizzes, discussions, ...) instead of modelling any one instructor's
// course structure. `courses.defaultView` + `courses.tabs` record how the
// instructor set the course up; the UI picks its front door from those.
//
// Every synced table carries `userId` (Clerk subject), `canvasId` and
// `syncedAt`, and has a `by_user_canvasId` index used for upserts.

const assignmentsTable = defineTable({
    ...synced,
    name: v.string(),
    description: v.optional(v.string()),
    dueAt: v.optional(v.number()),
    unlockAt: v.optional(v.number()),
    lockAt: v.optional(v.number()),
    pointsPossible: v.optional(v.number()),
    gradingType: v.optional(v.string()), // points | percent | letter_grade | gpa_scale | pass_fail | not_graded
    assignmentGroupCanvasId: v.optional(v.number()),
    position: v.optional(v.number()),
    htmlUrl: v.string(),
    submissionTypes: v.array(v.string()),
    // File types an upload may use; unset means any.
    allowedExtensions: v.optional(v.array(v.string())),
    // Graded quizzes and discussions are also assignments; these link back
    // so the UI can open the right thing.
    quizCanvasId: v.optional(v.number()),
    discussionCanvasId: v.optional(v.number()),
    lockedForUser: v.optional(v.boolean()),
    omitFromFinalGrade: v.optional(v.boolean()),
    submission: v.optional(submissionFields),
    scoreStatistics: v.optional(scoreStatisticsFields),
    // Canvas-side timestamps: "new assignment" means created in Canvas
    // recently, not synced recently.
    canvasCreatedAt: v.optional(v.number()),
    canvasUpdatedAt: v.optional(v.number()),
  })
    .index("by_user", ["userId"])
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_dueAt", ["userId", "dueAt"])
    .index("by_user_createdAt", ["userId", "canvasCreatedAt"])
    .index("by_user_postedAt", ["userId", "submission.postedAt"])
    .searchIndex("search_content", { searchField: "description", filterFields: ["userId", "courseCanvasId"] });

const quizzesTable = defineTable({
    ...synced,
    title: v.string(),
    description: v.optional(v.string()),
    quizType: v.string(), // practice_quiz | assignment | graded_survey | survey
    dueAt: v.optional(v.number()),
    unlockAt: v.optional(v.number()),
    lockAt: v.optional(v.number()),
    pointsPossible: v.optional(v.number()),
    timeLimitMinutes: v.optional(v.number()),
    allowedAttempts: v.optional(v.number()), // -1 = unlimited
    questionCount: v.optional(v.number()),
    assignmentCanvasId: v.optional(v.number()),
    htmlUrl: v.string(),
    lockedForUser: v.optional(v.boolean()),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_dueAt", ["userId", "dueAt"])
    .searchIndex("search_content", { searchField: "description", filterFields: ["userId", "courseCanvasId"] });

const moduleItemFields = {
  canvasId: v.number(),
  moduleCanvasId: v.number(),
  position: v.number(),
  indent: v.number(),
  type: moduleItemType,
  title: v.string(),
  contentCanvasId: v.optional(v.number()),
  pageUrl: v.optional(v.string()),
  externalUrl: v.optional(v.string()),
  htmlUrl: v.optional(v.string()),
  published: v.optional(v.boolean()),
  completionRequirement: v.optional(completionRequirement),
};

const moduleNodeValidator = v.object({
  canvasId: v.number(),
  courseCanvasId: v.number(),
  name: v.string(),
  position: v.number(),
  unlockAt: v.optional(v.number()),
  state: v.optional(moduleState),
  prerequisiteModuleCanvasIds: v.array(v.number()),
  requireSequentialProgress: v.boolean(),
  published: v.optional(v.boolean()),
  itemCount: v.optional(v.number()),
  items: v.array(v.object(moduleItemFields)),
});

const gradeRowValidator = v.object({
  canvasId: v.number(),
  name: v.string(),
  pointsPossible: v.optional(v.number()),
  dueAt: v.optional(v.number()),
  omitFromFinalGrade: v.optional(v.boolean()),
  gradingType: v.optional(v.string()),
  score: v.optional(v.number()),
  grade: v.optional(v.string()),
  postedAt: v.optional(v.number()),
  submittedAt: v.optional(v.number()),
  late: v.optional(v.boolean()),
  missing: v.optional(v.boolean()),
  excused: v.optional(v.boolean()),
  median: v.optional(v.number()),
});

const gradeGroupValidator = v.object({
  canvasId: v.number(),
  name: v.string(),
  position: v.number(),
  groupWeight: v.optional(v.number()),
  dropLowest: v.optional(v.number()),
  dropHighest: v.optional(v.number()),
  neverDrop: v.optional(v.array(v.number())),
  assignments: v.array(gradeRowValidator),
});

const gradeCourseValidator = v.object({
  currentScore: v.optional(v.number()),
  currentGrade: v.optional(v.string()),
  finalScore: v.optional(v.number()),
  finalGrade: v.optional(v.string()),
  hideFinalGrades: v.optional(v.boolean()),
  applyAssignmentGroupWeights: v.optional(v.boolean()),
  gradingScheme: v.optional(v.array(gradingSchemeEntry)),
  gradeCutoffs: v.optional(v.array(gradingSchemeEntry)),
});

const inboxSnapshotItemValidator = v.union(
  v.object({
    kind: v.literal("announcement"),
    canvasId: v.number(),
    at: v.number(),
    title: v.string(),
    subtitle: v.optional(v.string()),
    htmlUrl: v.string(),
  }),
  v.object({
    kind: v.literal("grade"),
    canvasId: v.number(),
    at: v.number(),
    title: v.string(),
    score: v.optional(v.number()),
    grade: v.optional(v.string()),
    pointsPossible: v.optional(v.number()),
    htmlUrl: v.string(),
  }),
  v.object({
    kind: v.literal("newAssignment"),
    canvasId: v.number(),
    at: v.number(),
    title: v.string(),
    pointsPossible: v.optional(v.number()),
    htmlUrl: v.string(),
  }),
  v.object({
    kind: v.literal("change"),
    canvasId: v.number(),
    at: v.number(),
    title: v.string(),
    htmlUrl: v.string(),
    field: v.union(v.literal("dueAt"), v.literal("pointsPossible")),
    before: v.optional(v.number()),
    after: v.optional(v.number()),
  }),
);

const todoSnapshotItemValidator = v.object({
  kind: todoCanvasKind,
  canvasId: v.number(),
  title: v.string(),
  dueAt: v.optional(v.number()),
  pointsPossible: v.optional(v.number()),
  htmlUrl: v.string(),
  quizCanvasId: v.optional(v.number()),
  discussionCanvasId: v.optional(v.number()),
  submission: v.union(
    v.literal("none"),
    v.literal("unsubmitted"),
    v.literal("submitted"),
    v.literal("graded"),
    v.literal("missing"),
    v.literal("late"),
  ),
  submittedAt: v.optional(v.number()),
  score: v.optional(v.number()),
});

export default defineSchema({
  // Per-course compact sync manifests: sharded array chunks (1 doc for <2000 rows)
  // storing split content hashes so unchanged replays skip scanning full documents
  // without ever hitting Convex's 1024-key object limit.
  syncManifests: defineTable({
    userId: v.string(),
    table: v.string(),
    courseCanvasId: v.number(),
    chunk: v.number(),
    entries: v.array(v.object({ id: v.number(), hash: v.string() })),
  }).index("by_user_table_course", ["userId", "table", "courseCanvasId"]),

  // Compact page metadata without HTML body (for pages.listByCourse & staff checks).
  pageSummaries: defineTable({
    ...omit(pagesTable.validator.fields, ["body", "syncedAt"]),
    sourceId: v.id("pages"),
    sourceCreatedAt: v.number(),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  // Pre-assembled 1-doc module tree per course (for modules.listByCourse).
  courseModuleTrees: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    modules: v.array(moduleNodeValidator),
  }).index("by_user_course", ["userId", "courseCanvasId"]),

  // Pre-computed per-course grade summary (1 tiny doc per course for grades.index & courses.hub).
  courseGradeSummaries: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    active: v.boolean(),
    course: gradeCourseValidator,
    weighted: v.boolean(),
    usesWeights: v.boolean(),
    weightedGroupCount: v.number(),
    coverage: v.number(),
    pointsSettled: v.number(),
    pointsTotal: v.number(),
    pointsRemaining: v.number(),
    gradedCount: v.number(),
    assignmentCount: v.number(),
    heaviestGroup: v.optional(v.object({ name: v.string(), weight: v.number() })),
    groupWeights: v.array(
      v.object({
        canvasId: v.number(),
        name: v.string(),
        groupWeight: v.optional(v.number()),
      }),
    ),
    latestPosted: v.optional(
      v.object({
        canvasId: v.number(),
        name: v.string(),
        score: v.number(),
        pointsPossible: v.optional(v.number()),
        postedAt: v.number(),
      }),
    ),
  })
    .index("by_user_active", ["userId", "active"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  // Pre-assembled 1-doc gradebook per course (for grades.course).
  courseGradebooks: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    book: v.object({
      course: gradeCourseValidator,
      groups: v.array(gradeGroupValidator),
    }),
  }).index("by_user_course", ["userId", "courseCanvasId"]),

  // Compact per-course recent-files metadata (for courses.hub & files.fresh*)
  // plus per-course completeness marker for pageSummaries.
  courseHubMeta: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    active: v.boolean(),
    pageSummariesReady: v.optional(v.boolean()),
    recentFiles: v.array(
      v.object({
        canvasId: v.number(),
        folderCanvasId: v.optional(v.number()),
        at: v.number(),
      }),
    ),
  })
    .index("by_user_active", ["userId", "active"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  // Pre-projected per-course inbox items (1 doc per active course).
  courseInboxSnapshots: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    active: v.boolean(),
    items: v.array(inboxSnapshotItemValidator),
  })
    .index("by_user_active", ["userId", "active"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  // 1-doc seen map for inbox kinds only (avoids scanning moduleItem/file seen rows).
  // Stored as pruned arrays so it never hits Convex's 1024-key object limit.
  inboxSeenState: defineTable({
    userId: v.string(),
    discussion: v.array(v.object({ id: v.number(), seenAt: v.number() })),
    assignment: v.array(v.object({ id: v.number(), seenAt: v.number(), seenVersion: v.optional(v.string()) })),
    grade: v.array(v.object({ id: v.number(), seenAt: v.number(), seenVersion: v.optional(v.string()) })),
    assignmentChange: v.array(v.object({ id: v.number(), seenAt: v.number(), seenVersion: v.optional(v.string()) })),
  }).index("by_user", ["userId"]),

  // Pre-projected deduped Canvas todos per course (1 doc per active course).
  courseTodoSnapshots: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    active: v.boolean(),
    items: v.array(todoSnapshotItemValidator),
  })
    .index("by_user_active", ["userId", "active"])
    .index("by_user_course", ["userId", "courseCanvasId"]),
  // Compatible list projections. Original tables remain the source of truth
  // and the detail read path throughout rollout and rollback.
  courseSummaries: defineTable({
    ...omit(coursesTable.validator.fields, ["syllabusBody", "syncedAt"]),
    sourceId: v.id("courses"), sourceCreatedAt: v.number(),
  }).index("by_user", ["userId"])
    .index("by_user_canvasId", ["userId", "canvasId"]),
  assignmentSummaries: defineTable({
    ...omit(assignmentsTable.validator.fields, ["description", "submission", "syncedAt", "canvasUpdatedAt", "allowedExtensions"]),
    submission: v.optional(v.object(omit(submissionFields.fields, ["comments"]))),
    sourceId: v.id("assignments"), sourceCreatedAt: v.number(),
  }).index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_dueAt", ["userId", "dueAt"])
    .index("by_user_createdAt", ["userId", "canvasCreatedAt"])
    .index("by_user_postedAt", ["userId", "submission.postedAt"]),
  quizSummaries: defineTable({
    ...omit(quizzesTable.validator.fields, ["description", "syncedAt"]),
    sourceId: v.id("quizzes"), sourceCreatedAt: v.number(),
  }).index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_dueAt", ["userId", "dueAt"]),
  discussionSummaries: defineTable({
    ...omit(discussionsTable.validator.fields, ["message", "syncedAt"]),
    excerpt: v.optional(v.string()), sourceId: v.id("discussions"), sourceCreatedAt: v.number(),
  }).index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_dueAt", ["userId", "dueAt"])
    .index("by_user_course_announcement_postedAt", ["userId", "courseCanvasId", "isAnnouncement", "postedAt"])
    .index("by_user_announcement_postedAt", ["userId", "isAnnouncement", "postedAt"]),
  listMigrations: defineTable({
    table: v.union(v.literal("courses"), v.literal("assignments"), v.literal("quizzes"), v.literal("discussions")),
    stage: v.union(v.literal("backfill"), v.literal("verify"), v.literal("verifyOrphans"), v.literal("ready")),
    cursor: v.union(v.string(), v.null()), processed: v.number(),
  }).index("by_table", ["table"]),
  listRollout: defineTable({ key: v.literal("compact-v1"), enabled: v.boolean() })
    .index("by_key", ["key"]),

  courseInterpretations: defineTable({
    userId: v.string(), courseCanvasId: v.number(), enabled: v.boolean(), sourceRevision: v.number(), generation: v.number(),
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("ready"), v.literal("failed"), v.literal("blocked"), v.literal("stale")),
    requestedAt: v.number(), startedAt: v.optional(v.number()), finishedAt: v.optional(v.number()),
    snapshotHash: v.optional(v.string()), resultRevision: v.optional(v.number()), resultHash: v.optional(v.string()),
    map: v.optional(courseMapValidator), resources: v.optional(v.array(resultResourceValidator)),
    model: v.string(), promptVersion: v.string(), threadId: v.optional(v.string()),
    inputTokens: v.optional(v.number()), outputTokens: v.optional(v.number()), toolCalls: v.optional(v.number()),
    reused: v.optional(v.boolean()),
    error: v.optional(v.string()), validationIssues: v.optional(v.array(v.string())),
    // Failed runs for one (source revision, model, prompt) so the nightly
    // refresh stops re-running the model on inputs that keep failing.
    failedKey: v.optional(v.string()), failedAttempts: v.optional(v.number()),
  }).index("by_user_course", ["userId", "courseCanvasId"]),
  courseDocuments: defineTable({
    userId: v.string(), courseCanvasId: v.number(), fileCanvasId: v.number(), fingerprint: v.string(),
    text: v.string(), pages: v.number(), extractedAt: v.number(),
  }).index("by_user_course_file", ["userId", "courseCanvasId", "fileCanvasId"])
    .searchIndex("search_content", { searchField: "text", filterFields: ["userId", "courseCanvasId"] }),
  searchEntries: defineTable({ userId: v.string(), ...searchFields })
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_kind_canvasId", ["userId", "kind", "canvasId"]),
  // The seam between "who is this user" (Clerk) and "how do we reach
  // Canvas". Tokens are AES-GCM encrypted; they must never reach a client.
  canvasCredentials: defineTable({
    userId: v.string(), // Clerk subject
    instance: v.string(), // e.g. "canvas.wisc.edu"
    kind: v.union(v.literal("manual"), v.literal("oauth")),
    canvasUserId: v.optional(v.number()),
    canvasUserName: v.optional(v.string()),
    accessTokenEncrypted: v.string(),
    refreshTokenEncrypted: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
    scope: v.optional(v.string()),
    status: v.union(v.literal("active"), v.literal("invalid")),
    // Bumped on every save, so a request made with an older token cannot
    // invalidate the one that replaced it. Unset reads as 0.
    revision: v.optional(v.number()),
  })
    .index("by_user", ["userId"])
    .index("by_status", ["status"]),

  syncState: defineTable({
    userId: v.string(),
    // JSON snapshot of /users/self/activity_stream/summary; the tripwire
    // compares against this to decide if a real sync is needed.
    tripwireSnapshot: v.optional(v.string()),
    lastTripwireAt: v.optional(v.number()),
    // The syncSchedule row's `activeUntil` (its creation time if it has none),
    // copied when a probe lands and when a heartbeat brings a dormant user
    // back. Status queries read the probe period from this copy, so they need
    // not subscribe to syncSchedule. See isSyncOverdue in lib/syncCadence.ts.
    scheduleActiveUntil: v.optional(v.number()),
    lastDeltaSyncAt: v.optional(v.number()),
    lastFullSyncAt: v.optional(v.number()),
    // Failed deltas in a row, and when the last one failed.
    deltaFailures: v.optional(v.number()),
    deltaFailedAt: v.optional(v.number()),
    syncLeaseStartedAt: v.optional(v.number()),
    syncFullRequested: v.optional(v.boolean()),
    // Submissions that found the lease taken; its release sends them at once.
    leaseWaiters: v.optional(v.array(v.id("submissionOutbox"))),
    rateLimitRemaining: v.optional(v.number()),
    status: v.union(v.literal("idle"), v.literal("syncing"), v.literal("error")),
    lastError: v.optional(v.string()),
  }).index("by_user", ["userId"]),

  // The tripwire queue: one row per user with an active Canvas credential.
  // Kept apart from syncState so heartbeats never re-run status queries.
  syncSchedule: defineTable({
    userId: v.string(),
    dueAt: v.number(),
    // Extended by client heartbeats; the faster cadence applies until then.
    activeUntil: v.optional(v.number()),
    lastDispatchedAt: v.optional(v.number()),
  })
    .index("by_user", ["userId"])
    .index("by_dueAt", ["dueAt"]),

  // -------------------------------------------------------------------------
  // Courses

  courses: coursesTable,

  assignmentGroups: defineTable({
    ...synced,
    name: v.string(),
    position: v.number(),
    groupWeight: v.optional(v.number()), // percent, when weighting is on
    dropLowest: v.optional(v.number()),
    dropHighest: v.optional(v.number()),
    neverDrop: v.optional(v.array(v.number())), // assignment canvasIds
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  gradingPeriods: defineTable({
    ...synced,
    title: v.string(),
    startAt: v.number(),
    endAt: v.number(),
    weight: v.optional(v.number()),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  // -------------------------------------------------------------------------
  // Gradeable things

  assignments: assignmentsTable,

  assignmentChanges: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    assignmentCanvasId: v.number(),
    field: v.union(v.literal("dueAt"), v.literal("pointsPossible")),
    before: v.optional(v.number()),
    after: v.optional(v.number()),
    changedAt: v.number(),
  })
    .index("by_user_changedAt", ["userId", "changedAt"])
    .index("by_user_assignment", ["userId", "assignmentCanvasId"]),

  quizzes: quizzesTable,

  // Discussions and announcements share one table: an announcement is a
  // discussion topic with `isAnnouncement: true`.
  discussions: discussionsTable,

  // -------------------------------------------------------------------------
  // Course content containers

  modules: defineTable({
    ...synced,
    name: v.string(),
    position: v.number(),
    unlockAt: v.optional(v.number()),
    state: v.optional(moduleState),
    prerequisiteModuleCanvasIds: v.array(v.number()),
    requireSequentialProgress: v.boolean(),
    published: v.optional(v.boolean()),
    itemCount: v.optional(v.number()),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  // Polymorphic pointer into the native tables: modules are a *view* over
  // assignments/pages/files/..., never a copy of them.
  moduleItems: defineTable({
    ...synced,
    moduleCanvasId: v.number(),
    position: v.number(),
    indent: v.number(),
    type: moduleItemType,
    title: v.string(),
    contentCanvasId: v.optional(v.number()), // assignment/file/discussion/quiz id
    pageUrl: v.optional(v.string()), // Page items key by slug, not id
    externalUrl: v.optional(v.string()),
    htmlUrl: v.optional(v.string()),
    published: v.optional(v.boolean()),
    completionRequirement: v.optional(completionRequirement),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_module", ["userId", "moduleCanvasId"]),

  pages: pagesTable,

  folders: defineTable({
    ...synced,
    parentFolderCanvasId: v.optional(v.number()),
    name: v.string(),
    fullName: v.string(), // "course files/Lectures/Week 1"
    position: v.optional(v.number()),
    filesCount: v.optional(v.number()),
    foldersCount: v.optional(v.number()),
    lockedForUser: v.optional(v.boolean()),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_parent", ["userId", "parentFolderCanvasId"]),

  files: defineTable({
    ...synced,
    folderCanvasId: v.optional(v.number()),
    displayName: v.string(),
    filename: v.string(),
    contentType: v.string(),
    size: v.number(),
    // Download URLs embed a short-lived verifier; refresh via
    // GET /files/:id when a stored one stops working.
    url: v.string(),
    thumbnailUrl: v.optional(v.string()),
    updatedAt: v.optional(v.number()),
    modifiedAt: v.optional(v.number()),
    lockedForUser: v.optional(v.boolean()),
    hidden: v.optional(v.boolean()),
  })
    .index("by_user_canvasId", ["userId", "canvasId"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_course_updatedAt", ["userId", "courseCanvasId", "updatedAt"])
    .index("by_user_folder", ["userId", "folderCanvasId"]),

  // Cached PDF previews in Convex storage (see convex/pdfCache.ts). Shared
  // across users: on one Canvas instance a file id plus its version (size,
  // updatedAt) identifies identical bytes. Access is always checked per user
  // (their own `files` row, or Canvas itself) before a URL is returned.
  pdfPreviews: defineTable({
    instance: v.string(),
    fileCanvasId: v.number(),
    size: v.number(),
    updatedAt: v.optional(v.number()),
    storageId: v.id("_storage"),
    storedAt: v.number(),
  })
    .index("by_file", ["instance", "fileCanvasId"])
    .index("by_storedAt", ["storedAt"]),

  // -------------------------------------------------------------------------
  // Calendar + todos

  calendarEvents: defineTable({
    userId: v.string(),
    source: v.union(v.literal("canvas"), v.literal("local")),
    canvasId: v.optional(v.number()),
    contextCode: v.optional(v.string()),
    title: v.string(),
    description: v.optional(v.string()),
    startAt: v.number(),
    endAt: v.optional(v.number()),
    allDay: v.optional(v.boolean()),
    location: v.optional(v.string()),
    // Local events only; Canvas events carry the course in `contextCode`.
    courseCanvasId: v.optional(v.number()),
    syncedAt: v.optional(v.number()),
  })
    .index("by_user_startAt", ["userId", "startAt"])
    .index("by_user_canvasId", ["userId", "canvasId"]),

  // Class meetings: entered by the student, prefilled from the syllabus.
  // `days` are 0..6 (Sunday = 0); `startMinute`/`endMinute` are minutes
  // past midnight on the campus clock. Meetings run for the course term
  // unless `startsOn`/`endsOn` (day keys) narrow it.
  courseMeetings: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    kind: meetingKind,
    // Free label shown after the course code, e.g. "Section 302".
    label: v.optional(v.string()),
    days: v.array(v.number()),
    startMinute: v.number(),
    endMinute: v.number(),
    location: v.optional(v.string()),
    startsOn: v.optional(v.string()),
    endsOn: v.optional(v.string()),
  })
    .index("by_user", ["userId"])
    .index("by_user_course", ["userId", "courseCanvasId"]),

  // Per-user settings that are not about one course. One row per user.
  userPrefs: defineTable({
    userId: v.string(),
    // IANA zone the UI displays times in; unset = the browser's zone.
    timeZone: v.optional(v.string()),
    // The ICS feed. The secret is the whole capability: anyone holding it
    // reads the calendar, and regenerating it revokes every old link.
    icsSecret: v.optional(v.string()),
    icsInclude: v.optional(
      v.object({
        meetings: v.boolean(),
        due: v.boolean(),
        planned: v.boolean(),
        events: v.boolean(),
      }),
    ),
    icsLastFetchedAt: v.optional(v.number()),
    icsLastFetchedBy: v.optional(v.string()),
    icsRevision: v.optional(v.number()),
  })
    .index("by_user", ["userId"])
    .index("by_icsSecret", ["icsSecret"]),

  // The one local-write table for todos. A Canvas item (assignment,
  // quiz, graded discussion) stays a pure mirror in its own table; the
  // student's plan for it — planned day, subtasks, notes, done — lives in
  // a row here keyed by (canvasKind, canvasId). Personal tasks are rows
  // with `source: "local"` and carry their own title / due date / course.
  // Nothing here round-trips to the Canvas Planner.
  todos: defineTable({
    userId: v.string(),
    source: v.union(v.literal("canvas"), v.literal("local")),
    canvasKind: v.optional(todoCanvasKind),
    canvasId: v.optional(v.number()),
    courseCanvasId: v.optional(v.number()),
    // Local tasks only; Canvas items take these from the mirror row.
    title: v.optional(v.string()),
    dueAt: v.optional(v.number()),
    // Calendar day in the user's zone, "YYYY-MM-DD". Day-keyed on purpose:
    // a plan is "Friday", not an instant, and must not shift with DST.
    plannedDay: v.optional(v.string()),
    subtasks: v.array(subtask),
    notes: v.optional(v.string()),
    doneAt: v.optional(v.number()),
    // Set when the sync marked it done on submission, so the UI can say so.
    doneBySubmission: v.optional(v.boolean()),
  })
    .index("by_user", ["userId"])
    .index("by_user_source", ["userId", "source"])
    .index("by_user_course", ["userId", "courseCanvasId"])
    .index("by_user_canvas", ["userId", "canvasKind", "canvasId"]),

  // Local-only course presentation: colour, nickname, order, hidden.
  coursePrefs: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    color: v.optional(courseColor),
    nickname: v.optional(v.string()),
    position: v.optional(v.number()),
    hidden: v.optional(v.boolean()),
    // The student's own letter cutoffs for "to finish with"; overrides the
    // synced scheme and the UW fallback.
    gradeCutoffs: v.optional(v.array(gradingSchemeEntry)),
  }).index("by_user_course", ["userId", "courseCanvasId"]),

  // -------------------------------------------------------------------------
  // Ask (the assistant)
  //
  // Messages live in the agent component; this is the user-facing list of
  // chats, with what the component does not track: archiving, the course a
  // chat is about, and whether a reply is being written right now.
  assistantThreads: defineTable({
    userId: v.string(),
    threadId: v.string(), // agent component thread
    title: v.string(),
    // False until a generated or hand-written title replaces the first words.
    titled: v.boolean(),
    courseCanvasId: v.optional(v.number()),
    lastMessageAt: v.number(),
    archivedAt: v.optional(v.number()),
    // The latest turn, kept so a failed reply can be retried as-is.
    promptMessageId: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    // Set while a reply is being written; a stale value (crashed action)
    // stops blocking after ASSISTANT_TURN_TIMEOUT_MS.
    runningSince: v.optional(v.number()),
    // The scheduled reply, so a crashed one stops blocking straight away.
    turnJobId: v.optional(v.id("_scheduled_functions")),
    stopRequested: v.optional(v.boolean()),
    error: v.optional(v.string()),
  })
    .index("by_user_lastMessageAt", ["userId", "lastMessageAt"])
    .index("by_threadId", ["threadId"]),

  // Every write the assistant makes, as one reviewable unit. Small, additive
  // changes apply at once and can be undone; deletes and larger sets wait
  // as proposals until the student confirms them in the chat.
  assistantChanges: defineTable({
    userId: v.string(),
    threadId: v.string(),
    status: v.union(
      v.literal("proposed"),
      v.literal("applied"),
      v.literal("dismissed"),
      v.literal("undone"),
    ),
    summary: v.string(),
    ops: v.array(assistantOp),
    // The student message whose reply made this change; auto-applied ops
    // are counted per reply so a turn can't slip many past confirmation.
    promptMessageId: v.optional(v.string()),
    settledAt: v.optional(v.number()),
  }).index("by_thread", ["threadId"]),

  // Assignment submissions, delivered to Canvas in the background after the
  // student confirms them. The UI shows these states; nothing is optimistic.
  // See convex/submissions.ts.
  submissionOutbox: defineTable({
    userId: v.string(),
    courseCanvasId: v.number(),
    assignmentCanvasId: v.number(),
    // Made by the confirmation dialog; submitting it again returns this row.
    clientKey: v.string(),
    kind: submissionKind,
    text: v.optional(v.string()),
    url: v.optional(v.string()),
    files: v.optional(v.array(outboxFile)),
    status: outboxStatus,
    step: v.optional(v.union(v.literal("checking"), v.literal("uploading"), v.literal("submitting"))),
    // Bumped by every attempt; a stale action or watchdog carries an older one.
    attempt: v.number(),
    attemptsLeft: v.number(),
    // The next attempt only checks Canvas and never sends.
    checkOnly: v.optional(v.boolean()),
    nextAttemptAt: v.optional(v.number()),
    jobId: v.optional(v.id("_scheduled_functions")),
    // Canvas's attempt number before this row first sent anything.
    baselineAttempt: v.optional(v.number()),
    // Set before a POST goes out and cleared when a check finds nothing:
    // while set, a failure may hide a submission Canvas accepted.
    mayHavePosted: v.optional(v.boolean()),
    error: v.optional(v.string()),
    errorKind: v.optional(outboxErrorKind),
    canvasAttempt: v.optional(v.number()),
    canvasSubmittedAt: v.optional(v.number()),
    // The per-user Canvas lease the current attempt holds (see syncStore).
    canvasLease: v.optional(v.number()),
    // On a conflict: Canvas's latest attempt when it was seen. `sendAgain`
    // then sets `replaceConfirmed`, and the next attempt sends after that
    // attempt only if it is still the latest and this payload has not shown up.
    conflictAttempt: v.optional(v.number()),
    replaceConfirmed: v.optional(v.boolean()),
    updatedAt: v.number(),
    dismissed: v.optional(v.boolean()),
  })
    .index("by_user_clientKey", ["userId", "clientKey"])
    .index("by_user_assignment", ["userId", "assignmentCanvasId"]),

  // Who uploaded each submission file. Rows are written only by the
  // authenticated upload HTTP action, in the request that stored the bytes
  // (see convex/submissions.ts). Attaching, reading and deleting a file all
  // check this owner.
  submissionUploads: defineTable({
    userId: v.string(),
    storageId: v.id("_storage"),
    // Unattached uploads are deleted after this.
    expiresAt: v.number(),
    outboxId: v.optional(v.id("submissionOutbox")),
  })
    .index("by_user", ["userId"])
    .index("by_storage", ["storageId"]),

  // Tokens per user per campus day, for the daily allowance.
  assistantUsage: defineTable({
    userId: v.string(),
    day: v.string(),
    tokens: v.number(),
  }).index("by_user_day", ["userId", "day"]),

  // One row per kind + canvasId. For assignment changes, seenVersion is the
  // newest changedAt acknowledged.
  seenState: defineTable({
    userId: v.string(),
    kind: entityKind,
    canvasId: v.number(),
    seenAt: v.number(),
    // For grades: the `postedAt`/`score` seen, so a regrade shows as new.
    seenVersion: v.optional(v.string()),
  })
    .index("by_user", ["userId"])
    .index("by_user_kind", ["userId", "kind"])
    .index("by_user_kind_canvasId", ["userId", "kind", "canvasId"])
    .index("by_user_seenAt", ["userId", "seenAt"])
    .index("by_user_kind_seenAt", ["userId", "kind", "seenAt"]),
});
