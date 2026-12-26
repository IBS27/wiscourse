import { expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.{ts,js}");
const userId = "student";
const synced = { userId, courseCanvasId: 1, syncedAt: 0 };

it("sends only the file and folder fields the client reads, hidden files included", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    // Named so that sorting by `name` instead of `fullName` would swap them.
    await ctx.db.insert("folders", {
      ...synced, canvasId: 2, parentFolderCanvasId: 1, name: "A week", fullName: "course files/A week",
      position: 1, filesCount: 2, foldersCount: 0, lockedForUser: false,
    });
    await ctx.db.insert("folders", { ...synced, canvasId: 1, name: "course files", fullName: "course files" });
    const file = {
      ...synced, filename: "notes.pdf", contentType: "application/pdf", size: 10,
      url: "https://canvas.example/files/download?verifier=secret",
    };
    await ctx.db.insert("files", {
      ...file, canvasId: 11, displayName: "B hidden.pdf", folderCanvasId: 2, hidden: true, lockedForUser: false,
      updatedAt: 5, modifiedAt: 4, thumbnailUrl: "https://canvas.example/thumb",
    });
    await ctx.db.insert("files", { ...file, canvasId: 10, displayName: "A bare.pdf" });
  });

  const tree = await t.withIdentity({ subject: userId }).query(api.files.tree, { courseCanvasId: 1 });
  // toStrictEqual also rejects keys that are present but undefined.
  expect(tree).toStrictEqual({
    folders: [
      { canvasId: 1, name: "course files" },
      { canvasId: 2, parentFolderCanvasId: 1, name: "A week" },
    ],
    files: [
      {
        canvasId: 10, displayName: "A bare.pdf", filename: "notes.pdf", contentType: "application/pdf", size: 10,
        _creationTime: expect.any(Number),
      },
      {
        canvasId: 11, folderCanvasId: 2, displayName: "B hidden.pdf", filename: "notes.pdf",
        contentType: "application/pdf", size: 10, updatedAt: 5, modifiedAt: 4, lockedForUser: false, hidden: true,
        _creationTime: expect.any(Number),
      },
    ],
  });
});
