import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { uploadFile, uploadPreflight } from "./submissions";

const http = httpRouter();

// GET /ics/<secret>.ics — the private calendar feed. The secret in the
// path is the only credential; see convex/prefs.ts.
http.route({
  pathPrefix: "/ics/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const path = new URL(request.url).pathname;
    const match = /^\/ics\/([A-Za-z0-9]{32,128})\.ics$/.exec(path);
    if (match === null) return new Response("Not found", { status: 404 });
    const secret = match[1];
    const userAgent = request.headers.get("user-agent") ?? undefined;
    const meta = await ctx.runQuery(internal.prefs.icsMeta, { secret, userAgent });
    if (meta === null) return new Response("Not found", { status: 404 });
    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch !== null && ifNoneMatch.includes(meta.etag)) {
      if (meta.recordFetch) {
        await ctx.runMutation(internal.prefs.recordIcsFetch, { secret, userAgent });
      }
      return new Response(null, {
        status: 304,
        headers: {
          ETag: meta.etag,
          "Cache-Control": "private, max-age=300",
        },
      });
    }
    const body = await ctx.runQuery(internal.prefs.icsFeed, { secret });
    if (body === null) return new Response("Not found", { status: 404 });
    if (meta.recordFetch) {
      await ctx.runMutation(internal.prefs.recordIcsFetch, { secret, userAgent });
    }
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": 'inline; filename="wiscourse.ics"',
        ETag: meta.etag,
        "Cache-Control": "private, max-age=300",
      },
    });
  }),
});

// POST /submissions/upload — a submission file, stored and recorded for the
// signed-in user (Authorization: Bearer <Convex token>).
http.route({ path: "/submissions/upload", method: "POST", handler: uploadFile });
http.route({ path: "/submissions/upload", method: "OPTIONS", handler: uploadPreflight });

export default http;
