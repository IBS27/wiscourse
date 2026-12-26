// Validators shared by the schema and by function arguments and results.
// Functions import them from here, never from convex/schema.ts: Convex
// evaluates a function's whole import graph each time it starts one, and the
// schema builds every table.
import { v } from "convex/values";

// A student's own submission state, embedded on the assignment.
// `postedAt` is null while the teacher withholds grades (manual post
// policy) — never show `score` unless `postedAt` is set.
export const submissionFields = v.object({
  submittedAt: v.optional(v.number()),
  workflowState: v.string(),
  score: v.optional(v.number()),
  grade: v.optional(v.string()),
  late: v.optional(v.boolean()),
  missing: v.optional(v.boolean()),
  excused: v.optional(v.boolean()),
  postedAt: v.optional(v.number()),
  comments: v.optional(
    v.array(
      v.object({
        authorName: v.string(),
        comment: v.string(),
        createdAt: v.number(),
      }),
    ),
  ),
});

export const syllabusFactsFields = v.object({
  meets: v.optional(v.string()),
  location: v.optional(v.string()),
  officeHours: v.optional(v.string()),
  textbook: v.optional(v.string()),
});

export const instructorFields = v.object({
  name: v.string(),
  email: v.optional(v.string()),
  role: v.union(v.literal("teacher"), v.literal("ta")),
});

export const scoreStatisticsFields = v.object({
  min: v.number(),
  max: v.number(),
  mean: v.number(),
  median: v.optional(v.number()),
  lowerQuartile: v.optional(v.number()),
  upperQuartile: v.optional(v.number()),
});

export const courseDefaultView = v.union(
  v.literal("feed"),
  v.literal("wiki"),
  v.literal("modules"),
  v.literal("assignments"),
  v.literal("syllabus"),
);

export const moduleState = v.union(
  v.literal("locked"),
  v.literal("unlocked"),
  v.literal("started"),
  v.literal("completed"),
);

export const moduleItemType = v.union(
  v.literal("Assignment"),
  v.literal("Page"),
  v.literal("File"),
  v.literal("Discussion"),
  v.literal("Quiz"),
  v.literal("ExternalUrl"),
  v.literal("ExternalTool"),
  v.literal("SubHeader"),
);

export const completionRequirement = v.object({
  type: v.string(), // must_view | must_submit | must_contribute | min_score | must_mark_done
  minScore: v.optional(v.number()),
  completed: v.optional(v.boolean()),
});

// Kinds of synced entities that can be "seen" or overridden locally.
export const entityKind = v.union(
  v.literal("grade"),
  v.literal("assignment"),
  v.literal("quiz"),
  v.literal("discussion"),
  v.literal("page"),
  v.literal("file"),
  v.literal("moduleItem"),
  v.literal("calendarEvent"),
  v.literal("assignmentChange"),
);

// Canvas sources a todo can mirror.
export const todoCanvasKind = v.union(
  v.literal("assignment"),
  v.literal("quiz"),
  v.literal("discussion"),
);

// Letter cutoffs, Canvas's `grading_scheme` shape: `value` is the lower
// bound as a fraction of 100 (0.93 = 93%). Sorted high to low when used.
export const gradingSchemeEntry = v.object({ name: v.string(), value: v.number() });

// A recurring class meeting the student enters (Canvas has no meeting
// times). Wall-clock in the campus zone; see convex/lib/meetings.ts.
export const meetingKind = v.union(
  v.literal("lecture"),
  v.literal("discussion"),
  v.literal("lab"),
  v.literal("seminar"),
  v.literal("office_hours"),
  v.literal("other"),
);
export const MEETING_KINDS = [
  "lecture",
  "discussion",
  "lab",
  "seminar",
  "office_hours",
  "other",
] as const;

export const subtask = v.object({
  id: v.string(),
  title: v.string(),
  done: v.boolean(),
});

// Palette keys; the light/dark values live in src/index.css.
export const courseColor = v.union(
  v.literal("indigo"),
  v.literal("amber"),
  v.literal("teal"),
  v.literal("sky"),
  v.literal("rose"),
  v.literal("emerald"),
  v.literal("violet"),
  v.literal("orange"),
);
export const COURSE_COLORS = [
  "indigo",
  "amber",
  "teal",
  "sky",
  "rose",
  "emerald",
  "violet",
  "orange",
] as const;

// A todo by list key: a Canvas item, or a personal task.
export const todoRef = v.union(
  v.object({ kind: todoCanvasKind, canvasId: v.number() }),
  v.object({ kind: v.literal("local"), todoId: v.id("todos") }),
);

// A local calendar event as the student (or the assistant) writes it.
export const localEventFields = {
  title: v.string(),
  startAt: v.number(),
  endAt: v.optional(v.number()),
  allDay: v.optional(v.boolean()),
  location: v.optional(v.string()),
  description: v.optional(v.string()),
  courseCanvasId: v.optional(v.number()),
};

export const meetingFields = {
  courseCanvasId: v.number(),
  kind: meetingKind,
  label: v.optional(v.string()),
  days: v.array(v.number()),
  startMinute: v.number(),
  endMinute: v.number(),
  location: v.optional(v.string()),
  startsOn: v.optional(v.string()),
  endsOn: v.optional(v.string()),
};

// ── Assistant changes ──────────────────────────────────────────────────────
// Each op records what it touches and, once applied, enough to reverse it:
// `before` for edits and deletes, `createdId` for creates. `null` in a
// `set` clears the field.

export const taskSet = v.object({
  title: v.optional(v.string()),
  dueAt: v.optional(v.union(v.number(), v.null())),
  courseCanvasId: v.optional(v.union(v.number(), v.null())),
  plannedDay: v.optional(v.union(v.string(), v.null())),
  notes: v.optional(v.union(v.string(), v.null())),
  done: v.optional(v.boolean()),
  addSubtasks: v.optional(v.array(v.string())),
});

export const taskState = v.object({
  title: v.string(),
  dueAt: v.optional(v.number()),
  courseCanvasId: v.optional(v.number()),
  plannedDay: v.optional(v.string()),
  notes: v.optional(v.string()),
  doneAt: v.optional(v.number()),
  doneBySubmission: v.optional(v.boolean()),
  subtasks: v.array(subtask),
});

export const eventSet = v.object({
  title: v.optional(v.string()),
  startAt: v.optional(v.number()),
  endAt: v.optional(v.union(v.number(), v.null())),
  allDay: v.optional(v.boolean()),
  location: v.optional(v.union(v.string(), v.null())),
  description: v.optional(v.union(v.string(), v.null())),
  courseCanvasId: v.optional(v.union(v.number(), v.null())),
});

export const coursePrefsSet = v.object({
  nickname: v.optional(v.union(v.string(), v.null())),
  color: v.optional(courseColor),
  hidden: v.optional(v.boolean()),
});

export const assistantOp = v.union(
  v.object({
    type: v.literal("createTask"),
    title: v.string(),
    plannedDay: v.optional(v.string()),
    dueAt: v.optional(v.number()),
    courseCanvasId: v.optional(v.number()),
    notes: v.optional(v.string()),
    subtasks: v.optional(v.array(v.string())),
    createdId: v.optional(v.id("todos")),
  }),
  v.object({
    type: v.literal("updateTask"),
    ref: todoRef,
    local: v.boolean(),
    set: taskSet,
    before: taskState,
    // Ids of the subtasks this op added, so undo removes only those.
    addedSubtaskIds: v.optional(v.array(v.string())),
  }),
  v.object({ type: v.literal("deleteTask"), todoId: v.id("todos"), before: taskState }),
  v.object({
    type: v.literal("createEvent"),
    event: v.object(localEventFields),
    createdId: v.optional(v.id("calendarEvents")),
  }),
  v.object({
    type: v.literal("updateEvent"),
    eventId: v.id("calendarEvents"),
    set: eventSet,
    event: v.object(localEventFields),
    before: v.object(localEventFields),
  }),
  v.object({ type: v.literal("deleteEvent"), eventId: v.id("calendarEvents"), before: v.object(localEventFields) }),
  v.object({
    type: v.literal("createMeeting"),
    meeting: v.object(meetingFields),
    createdId: v.optional(v.id("courseMeetings")),
  }),
  v.object({ type: v.literal("deleteMeeting"), meetingId: v.id("courseMeetings"), before: v.object(meetingFields) }),
  v.object({
    type: v.literal("setCoursePrefs"),
    courseCanvasId: v.number(),
    set: coursePrefsSet,
    before: coursePrefsSet,
  }),
);

// ── Submission outbox ──────────────────────────────────────────────────────

export const submissionKind = v.union(v.literal("text"), v.literal("url"), v.literal("file"));

export const outboxFile = v.object({
  // Cleared once Canvas confirms the submission or the row is dismissed.
  storageId: v.optional(v.id("_storage")),
  name: v.string(),
  size: v.number(),
  contentType: v.string(),
  // Set after the upload to Canvas, so a retry does not upload again.
  canvasFileId: v.optional(v.number()),
});

export const outboxStatus = v.union(
  v.literal("queued"), // waiting to send, or to retry at `nextAttemptAt`
  v.literal("sending"), // an attempt holds the row
  v.literal("submitted"), // Canvas confirmed it
  v.literal("failed"), // Canvas did not get it
  v.literal("unconfirmed"), // Canvas may have got it; only a check can tell
);

export const outboxErrorKind = v.union(
  v.literal("rejected"), // Canvas refused it
  v.literal("reconnect"), // no usable credential
  v.literal("exhausted"), // automatic retries or checks ran out
  v.literal("conflict"), // Canvas has a newer submission that is not this one
  // After a send that may have landed, Canvas shows a newer attempt that does
  // not match exactly. Canvas can store a submission in its own form, so it
  // may be this one: a resend could duplicate it.
  v.literal("unmatched"),
);
