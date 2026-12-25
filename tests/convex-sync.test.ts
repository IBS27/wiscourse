import { expect, test } from "vitest";
import { ConvexSync } from "../scripts/convex-sync";

const ask = (newVersion: number) =>
  JSON.stringify({ type: "ModifyQuerySet", baseVersion: newVersion - 1, newVersion, modifications: [] });
const answer = (querySet: number, identity = 0) =>
  JSON.stringify({ type: "Transition", endVersion: { querySet, identity, ts: "AA==" }, modifications: [] });

test("a page is settled only when every query and the sign-in are answered", () => {
  const sync = new ConvexSync();
  expect(sync.settled).toBe(false);

  sync.onSent(JSON.stringify({ type: "Authenticate", baseVersion: 0, tokenType: "User" }));
  sync.onSent(ask(1));
  sync.onReceived(answer(1, 0));
  expect(sync.settled).toBe(false);
  sync.onReceived(answer(1, 1));
  expect(sync.settled).toBe(true);

  // A dependent query starts after the first answer.
  sync.onSent(ask(2));
  expect(sync.settled).toBe(false);

  // Large answers arrive in parts.
  const full = answer(2, 1);
  const part = (partNumber: number, chunk: string) =>
    JSON.stringify({ type: "TransitionChunk", partNumber, totalParts: 2, transitionId: "t", chunk });
  sync.onReceived(part(0, full.slice(0, 20)));
  expect(sync.settled).toBe(false);
  sync.onReceived(part(1, full.slice(20)));
  expect(sync.settled).toBe(true);
});
