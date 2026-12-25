import { useCallback } from "react";
import { useAuth, useClerk } from "@clerk/clerk-react";
import type { Id } from "../../convex/_generated/dataModel";
import { belongsToUser } from "@/lib/auth-recovery";
import { useOwnerLifetime } from "@/lib/owner-session";

export class UploadError extends Error {}

const OWNER_CHANGED = "Your account changed before this finished. Nothing was submitted.";

/**
 * One confirmation's uploads, bound to the owner who confirmed. Every step
 * checks that this owner's session is still alive and still the account
 * Clerk reports; a token for anyone else is never used, and disposal aborts
 * the request in flight and stops the rest.
 */
export interface OwnerRun {
  /** Whether an earlier try stored this file and `upload` may not need to send it. */
  mayReuse: (file: File) => boolean;
  /** Stores the file, or returns the copy an earlier try stored if it still matches. */
  upload: (file: File) => Promise<Id<"_storage">>;
  /** Throws unless the confirming owner is still current. */
  ensureCurrent: () => void;
  /**
   * Call right before the submit mutation. Checks the owner, then gives up
   * this run's stored files: the server attaches them or refuses them, and
   * either way a later try uploads its own.
   */
  handOver: () => void;
}

/**
 * How long a stored file may be reused. The server keeps an unattached upload
 * for 24 hours (UPLOAD_TTL_MS in convex/submissions.ts), so an hour leaves
 * room for slow uploads and a wrong clock.
 */
const REUSE_MS = 60 * 60_000;

interface StoredFile {
  /** The signal of the owner session that uploaded it; a new sign-in has another. */
  session: AbortSignal;
  assignmentCanvasId: number;
  /** The server's hash of the bytes it stored. */
  sha256: string;
  storageId: Id<"_storage">;
  at: number;
}

/** Uploads no submission has used yet, so a retry sends only what is missing. */
const storedFiles = new WeakMap<File, StoredFile>();

/**
 * Whether the file on disk still has the stored bytes. A File's size and
 * lastModified are fixed when it is chosen and miss later edits, so this
 * reads the content. False whenever that is not certain (the browser cannot
 * read or hash it), and the file is then uploaded again.
 */
async function matches(file: File, sha256: string): Promise<boolean> {
  try {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    // Convex documents hex; base64 is accepted too.
    return sha256 === Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")
      || sha256 === btoa(String.fromCharCode(...digest));
  } catch {
    return false;
  }
}

/** Rejects once `signal` aborts; a later result is ignored. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new UploadError(OWNER_CHANGED));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Starts owner-bound uploads to the upload HTTP action, which stores each file
 * and records it as the token's user in the same request. The token is the one
 * the Convex client uses: native Convex audience, or Clerk's "convex" template.
 */
export function useOwnerBoundUploads(assignmentCanvasId: number): () => OwnerRun {
  const lifetime = useOwnerLifetime();
  const clerk = useClerk();
  const { getToken, sessionClaims } = useAuth();
  const audience = sessionClaims?.aud;
  const nativeToken = audience === "convex" || (Array.isArray(audience) && audience.includes("convex"));
  return useCallback(() => {
    const signal = lifetime?.signal() ?? null;
    if (lifetime === null || signal === null) throw new UploadError(OWNER_CHANGED);
    const owner = lifetime.owner;
    // Clerk's live state can show the next account, or a completed sign-out,
    // before React disposes this owner. With no account and Clerk not ready it
    // is only between states; the owner's lifetime covers that.
    const ensureCurrent = () => {
      const reported = clerk.user;
      const signedOut = reported === null && clerk.loaded && clerk.status === "ready";
      if (signal.aborted || signedOut || (reported != null && reported.id !== owner)) throw new UploadError(OWNER_CHANGED);
    };
    const reusable = (file: File): StoredFile | null => {
      const earlier = storedFiles.get(file);
      return earlier !== undefined && earlier.session === signal && earlier.assignmentCanvasId === assignmentCanvasId
        && Date.now() - earlier.at < REUSE_MS ? earlier : null;
    };
    const used: File[] = [];
    const upload = async (file: File): Promise<Id<"_storage">> => {
      ensureCurrent();
      used.push(file);
      const earlier = reusable(file);
      if (earlier !== null) {
        const same = await matches(file, earlier.sha256);
        ensureCurrent();
        if (same) return earlier.storageId;
      }
      storedFiles.delete(file);
      const at = Date.now();
      const token = await unlessAborted(getToken(nativeToken ? {} : { template: "convex" }), signal);
      ensureCurrent();
      // The owner is still live, so this is Clerk failing to answer, not a sign-out.
      if (!token) throw new UploadError("We couldn't confirm your sign-in. Nothing was submitted; try again in a moment.");
      if (!belongsToUser(token, owner)) throw new UploadError(OWNER_CHANGED);
      const response = await fetch(`${import.meta.env.VITE_CONVEX_SITE_URL}/submissions/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": file.type || "application/octet-stream" },
        body: file,
        signal,
      }).catch((error: unknown) => {
        if (signal.aborted) throw new UploadError(OWNER_CHANGED);
        throw error;
      });
      const reply = (await response.json().catch(() => ({}))) as { storageId?: Id<"_storage">; sha256?: string | null; error?: string };
      ensureCurrent();
      if (!response.ok || reply.storageId === undefined) {
        throw new UploadError(`"${file.name}" did not upload${reply.error ? `: ${reply.error}` : ` (error ${response.status})`}.`);
      }
      if (reply.sha256) storedFiles.set(file, { session: signal, assignmentCanvasId, sha256: reply.sha256, storageId: reply.storageId, at });
      return reply.storageId;
    };
    const handOver = () => {
      ensureCurrent();
      for (const file of used) storedFiles.delete(file);
    };
    return { mayReuse: (file) => reusable(file) !== null, upload, ensureCurrent, handOver };
  }, [lifetime, clerk, getToken, nativeToken, assignmentCanvasId]);
}
