// Canvas hands the Files tab two flat arrays — folders naming their parent,
// files naming their folder. All the shape-building lives here so the three
// panes stay presentational and agree on counts, paths and ordering.

import type { Doc } from "../../../convex/_generated/dataModel";

export type FolderDoc = Doc<"folders">;
export type FileDoc = Doc<"files">;

export interface FolderNode {
  folder: FolderDoc;
  /** 0 for the root folder ("course files"). */
  depth: number;
  children: FolderNode[];
  /** Files directly in this folder, hidden ones dropped, sorted by name. */
  files: FileDoc[];
  /** Files here and in every folder underneath. */
  totalFiles: number;
}

export interface FolderTree {
  /** Undefined only when the course has no folders at all. */
  root: FolderNode | undefined;
  byId: Map<number, FolderNode>;
  filesById: Map<number, FileDoc>;
  /** Every visible file in the course, sorted by name. */
  files: FileDoc[];
}

/** "Week 2" before "Week 10", and case-insensitive. */
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export function buildTree(folders: FolderDoc[], files: FileDoc[]): FolderTree {
  const byId = new Map<number, FolderNode>();
  for (const folder of folders) {
    byId.set(folder.canvasId, { folder, depth: 0, children: [], files: [], totalFiles: 0 });
  }

  // Canvas gives exactly one parentless folder per course.
  const roots: FolderNode[] = [];
  for (const node of byId.values()) {
    const parentId = node.folder.parentFolderCanvasId;
    const parent = parentId === undefined ? undefined : byId.get(parentId);
    if (parent === undefined) roots.push(node);
    else parent.children.push(node);
  }
  const root = roots[0];

  const filesById = new Map<number, FileDoc>();
  const visible: FileDoc[] = [];
  for (const file of files) {
    filesById.set(file.canvasId, file);
    if (file.hidden === true) continue;
    visible.push(file);
    const folderId = file.folderCanvasId;
    const holder = (folderId === undefined ? undefined : byId.get(folderId)) ?? root;
    holder?.files.push(file);
  }

  for (const node of byId.values()) {
    // Canvas folder positions are upload order, not intent: name order,
    // with Canvas' image-asset folders after everything a person named.
    node.children.sort(
      (a, b) =>
        Number(isAssetFolder(a.folder.name)) - Number(isAssetFolder(b.folder.name)) ||
        collator.compare(a.folder.name, b.folder.name),
    );
    node.files.sort((a, b) => collator.compare(a.displayName, b.displayName));
  }

  if (root !== undefined) measure(root, 0);
  visible.sort((a, b) => collator.compare(a.displayName, b.displayName));
  return { root, byId, filesById, files: visible };
}

/**
 * Folders Canvas' course builder makes for embedded images ("mod8images",
 * "mod_24_images", "course_image"), not ones a person named for students.
 */
const ASSET_FOLDER_RE = /^(mod.*|.*[_-])?images?$/i;

export function isAssetFolder(name: string): boolean {
  return ASSET_FOLDER_RE.test(name.trim());
}

/** Children split into the named folders and the image-asset ones, order kept. */
export function splitAssetFolders(children: FolderNode[]): {
  named: FolderNode[];
  assets: FolderNode[];
} {
  const named: FolderNode[] = [];
  const assets: FolderNode[] = [];
  for (const child of children) (isAssetFolder(child.folder.name) ? assets : named).push(child);
  return { named, assets };
}

/** Depth and nested file total, cached on the node in one walk. */
function measure(node: FolderNode, depth: number): number {
  node.depth = depth;
  let total = node.files.length;
  for (const child of node.children) total += measure(child, depth + 1);
  node.totalFiles = total;
  return total;
}

/** Root first, target last. Empty when the folder is unknown. */
export function folderPath(
  tree: FolderTree,
  folderCanvasId: number | undefined,
): FolderNode[] {
  const path: FolderNode[] = [];
  let node = folderCanvasId === undefined ? undefined : tree.byId.get(folderCanvasId);
  while (node !== undefined) {
    path.push(node);
    const parentId = node.folder.parentFolderCanvasId;
    node = parentId === undefined ? undefined : tree.byId.get(parentId);
  }
  path.reverse();
  return path;
}

/** "Lectures / Week 4" — where a file lives, for rows outside their folder. */
export function folderPathLabel(
  tree: FolderTree,
  folderCanvasId: number | undefined,
): string {
  const path = folderPath(tree, folderCanvasId);
  if (path.length === 0) return "";
  const below = path.slice(1);
  return (below.length === 0 ? path : below).map((node) => node.folder.name).join(" / ");
}

/** Canvas timestamps are optional; the sync time is the last resort. */
export function fileAddedAt(file: FileDoc): number {
  return file.updatedAt ?? file.modifiedAt ?? file._creationTime;
}

/** Newest first, across the whole course (O(N * K) top-K selection). */
export function recentFiles(tree: FolderTree, limit: number): FileDoc[] {
  if (limit <= 0) return [];
  const files = tree.files;
  if (files.length <= limit) {
    return [...files].sort((a, b) => fileAddedAt(b) - fileAddedAt(a));
  }
  const top: FileDoc[] = [];
  const topTimes: number[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const t = fileAddedAt(f);
    if (top.length < limit || t > topTimes[top.length - 1]) {
      let pos = top.length;
      while (pos > 0 && t > topTimes[pos - 1]) pos--;
      top.splice(pos, 0, f);
      topTimes.splice(pos, 0, t);
      if (top.length > limit) {
        top.pop();
        topTimes.pop();
      }
    }
  }
  return top;
}
