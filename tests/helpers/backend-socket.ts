// The production Convex client talking to the real functions in convex/, run by
// convex-test. Nothing reaches the server until `sync()`, so a test decides what
// is on screen while a write is in flight. Closing `socket` is a lost connection.
import { ConvexReactClient } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { convexToJson, jsonToConvex, type JSONValue, type Value } from "convex/values";
import type { TestConvex } from "convex-test";
import type schema from "../../convex/schema";

type Student = Pick<TestConvex<typeof schema>, "query" | "mutation">;
type Frame =
  | { type: "Connect" }
  | { type: "ModifyQuerySet"; newVersion: number; modifications: ({ queryId: number } & ({ type: "Add"; udfPath: string; args: [JSONValue] } | { type: "Remove" }))[] }
  | { type: "Mutation"; requestId: number; udfPath: string; args: [JSONValue] };

/** The protocol's little-endian u64. */
const encodeTs = (n: number) => btoa(String.fromCharCode(n & 255, n >> 8, 0, 0, 0, 0, 0, 0));

export function createBackend(student: Student) {
  let clock = 0;
  const sent: { name: string; args: Value }[] = [];
  let current: Socket | null = null;
  let failing = false;

  class Socket {
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    private frames: Frame[] = [];
    private queries = new Map<number, { path: string; args: JSONValue; last?: string }>();
    private version = { querySet: 0, identity: 0, ts: encodeTs(0) };
    constructor() {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- the test drives the newest connection
      current = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      const frame = JSON.parse(raw) as Frame;
      if (frame.type === "Mutation") sent.push({ name: frame.udfPath, args: jsonToConvex(frame.args[0]) });
      this.frames.push(frame);
    }
    close() {
      queueMicrotask(() => this.onclose?.({ code: 1000, reason: "closed" }));
    }
    drop() {
      this.frames = [];
      this.onclose?.({ code: 1006, reason: "offline" });
    }
    private emit(message: unknown) {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
    /** Handles every frame in order, then sends each query whose result changed. */
    async sync(writes: boolean) {
      const next = { ...this.version };
      for (const frame of this.frames.splice(0)) {
        if (frame.type === "Mutation" && !writes) this.frames.push(frame);
        else if (frame.type === "ModifyQuerySet") {
          next.querySet = frame.newVersion;
          for (const m of frame.modifications) {
            if (m.type === "Add") this.queries.set(m.queryId, { path: m.udfPath, args: m.args[0] });
            else this.queries.delete(m.queryId);
          }
        } else if (frame.type === "Mutation") {
          const args = jsonToConvex(frame.args[0]) as Record<string, Value>;
          if (!failing) await student.mutation(makeFunctionReference<"mutation">(frame.udfPath), args);
          const result = failing ? { success: false, result: "refused" } : { success: true, result: null, ts: encodeTs(++clock) };
          this.emit({ type: "MutationResponse", requestId: frame.requestId, logLines: [], ...result });
        }
      }
      next.ts = encodeTs(++clock);
      const modifications = [];
      for (const [queryId, q] of this.queries) {
        const args = jsonToConvex(q.args) as Record<string, Value>;
        const value = convexToJson(await student.query(makeFunctionReference<"query">(q.path), args));
        const text = JSON.stringify(value);
        if (text === q.last) continue;
        q.last = text;
        modifications.push({ type: "QueryUpdated", queryId, value, logLines: [], journal: null });
      }
      this.emit({ type: "Transition", startVersion: this.version, endVersion: next, modifications });
      this.version = next;
    }
  }

  const client = new ConvexReactClient("https://test.convex.cloud", {
    webSocketConstructor: Socket as unknown as typeof WebSocket,
    unsavedChangesWarning: false,
    logger: false,
  });
  return {
    client,
    /** Every mutation frame the client sent, resends included. */
    sent,
    /** Lets the server handle what was sent and push its results; `writes: false` leaves writes in flight. */
    async sync({ writes = true } = {}) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await current!.sync(writes);
    },
    goOffline: () => current!.drop(),
    /** From here on the server refuses every write. */
    failWrites: () => { failing = true; },
  };
}
