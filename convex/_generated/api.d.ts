/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as assistant from "../assistant.js";
import type * as assistantAgent from "../assistantAgent.js";
import type * as assistantChanges from "../assistantChanges.js";
import type * as assistantData from "../assistantData.js";
import type * as assistantMessages from "../assistantMessages.js";
import type * as calendar from "../calendar.js";
import type * as canvas_client from "../canvas/client.js";
import type * as canvas_syncContent from "../canvas/syncContent.js";
import type * as canvas_syncCourseMeta from "../canvas/syncCourseMeta.js";
import type * as canvas_types from "../canvas/types.js";
import type * as courseDocuments from "../courseDocuments.js";
import type * as courseInterpretations from "../courseInterpretations.js";
import type * as courseInterpreter from "../courseInterpreter.js";
import type * as courseSources from "../courseSources.js";
import type * as courseStaff from "../courseStaff.js";
import type * as courses from "../courses.js";
import type * as credentials from "../credentials.js";
import type * as crons from "../crons.js";
import type * as discussions from "../discussions.js";
import type * as filePreview from "../filePreview.js";
import type * as files from "../files.js";
import type * as grades from "../grades.js";
import type * as http from "../http.js";
import type * as inbox from "../inbox.js";
import type * as lib_assistant from "../lib/assistant.js";
import type * as lib_assistantTime from "../lib/assistantTime.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_courseMap from "../lib/courseMap.js";
import type * as lib_coursePdf from "../lib/coursePdf.js";
import type * as lib_courseSource from "../lib/courseSource.js";
import type * as lib_courses from "../lib/courses.js";
import type * as lib_crypto from "../lib/crypto.js";
import type * as lib_equality from "../lib/equality.js";
import type * as lib_grades from "../lib/grades.js";
import type * as lib_ics from "../lib/ics.js";
import type * as lib_instructorEvidence from "../lib/instructorEvidence.js";
import type * as lib_interpretationRevision from "../lib/interpretationRevision.js";
import type * as lib_listSummaries from "../lib/listSummaries.js";
import type * as lib_meetings from "../lib/meetings.js";
import type * as lib_searchEntries from "../lib/searchEntries.js";
import type * as lib_searchFields from "../lib/searchFields.js";
import type * as lib_submissions from "../lib/submissions.js";
import type * as lib_syllabusFacts from "../lib/syllabusFacts.js";
import type * as lib_syncCadence from "../lib/syncCadence.js";
import type * as lib_terms from "../lib/terms.js";
import type * as lib_time from "../lib/time.js";
import type * as lib_upsert from "../lib/upsert.js";
import type * as lib_zones from "../lib/zones.js";
import type * as listMigration from "../listMigration.js";
import type * as meetings from "../meetings.js";
import type * as modules from "../modules.js";
import type * as pages from "../pages.js";
import type * as pdfCache from "../pdfCache.js";
import type * as prefs from "../prefs.js";
import type * as quizzes from "../quizzes.js";
import type * as search from "../search.js";
import type * as seenState from "../seenState.js";
import type * as storeContent from "../storeContent.js";
import type * as storeCourseMeta from "../storeCourseMeta.js";
import type * as submissions from "../submissions.js";
import type * as sync from "../sync.js";
import type * as syncSchedule from "../syncSchedule.js";
import type * as syncStore from "../syncStore.js";
import type * as todos from "../todos.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  assistant: typeof assistant;
  assistantAgent: typeof assistantAgent;
  assistantChanges: typeof assistantChanges;
  assistantData: typeof assistantData;
  assistantMessages: typeof assistantMessages;
  calendar: typeof calendar;
  "canvas/client": typeof canvas_client;
  "canvas/syncContent": typeof canvas_syncContent;
  "canvas/syncCourseMeta": typeof canvas_syncCourseMeta;
  "canvas/types": typeof canvas_types;
  courseDocuments: typeof courseDocuments;
  courseInterpretations: typeof courseInterpretations;
  courseInterpreter: typeof courseInterpreter;
  courseSources: typeof courseSources;
  courseStaff: typeof courseStaff;
  courses: typeof courses;
  credentials: typeof credentials;
  crons: typeof crons;
  discussions: typeof discussions;
  filePreview: typeof filePreview;
  files: typeof files;
  grades: typeof grades;
  http: typeof http;
  inbox: typeof inbox;
  "lib/assistant": typeof lib_assistant;
  "lib/assistantTime": typeof lib_assistantTime;
  "lib/auth": typeof lib_auth;
  "lib/courseMap": typeof lib_courseMap;
  "lib/coursePdf": typeof lib_coursePdf;
  "lib/courseSource": typeof lib_courseSource;
  "lib/courses": typeof lib_courses;
  "lib/crypto": typeof lib_crypto;
  "lib/equality": typeof lib_equality;
  "lib/grades": typeof lib_grades;
  "lib/ics": typeof lib_ics;
  "lib/instructorEvidence": typeof lib_instructorEvidence;
  "lib/interpretationRevision": typeof lib_interpretationRevision;
  "lib/listSummaries": typeof lib_listSummaries;
  "lib/meetings": typeof lib_meetings;
  "lib/searchEntries": typeof lib_searchEntries;
  "lib/searchFields": typeof lib_searchFields;
  "lib/submissions": typeof lib_submissions;
  "lib/syllabusFacts": typeof lib_syllabusFacts;
  "lib/syncCadence": typeof lib_syncCadence;
  "lib/terms": typeof lib_terms;
  "lib/time": typeof lib_time;
  "lib/upsert": typeof lib_upsert;
  "lib/zones": typeof lib_zones;
  listMigration: typeof listMigration;
  meetings: typeof meetings;
  modules: typeof modules;
  pages: typeof pages;
  pdfCache: typeof pdfCache;
  prefs: typeof prefs;
  quizzes: typeof quizzes;
  search: typeof search;
  seenState: typeof seenState;
  storeContent: typeof storeContent;
  storeCourseMeta: typeof storeCourseMeta;
  submissions: typeof submissions;
  sync: typeof sync;
  syncSchedule: typeof syncSchedule;
  syncStore: typeof syncStore;
  todos: typeof todos;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  syncWorkpool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"syncWorkpool">;
  interpretationWorkpool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"interpretationWorkpool">;
  agent: import("@convex-dev/agent/_generated/component.js").ComponentApi<"agent">;
};
