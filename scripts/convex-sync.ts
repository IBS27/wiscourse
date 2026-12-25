/**
 * Tells whether a page's Convex socket has answered everything the page asked
 * for, by reading the frames Playwright sees. A screenshot can then wait for
 * the data itself instead of a fixed delay.
 */
interface Frame {
  type?: string;
  baseVersion?: number;
  newVersion?: number;
  endVersion?: { querySet: number; identity: number };
  chunk?: string;
  partNumber?: number;
  totalParts?: number;
}

export class ConvexSync {
  private sent = { querySet: 0, identity: 0 };
  private answered = { querySet: 0, identity: 0 };
  private chunks: string[] = [];

  onSent(payload: string): void {
    const frame = parse(payload);
    if (frame.type === "ModifyQuerySet") this.sent.querySet = frame.newVersion ?? 0;
    if (frame.type === "Authenticate") this.sent.identity = (frame.baseVersion ?? 0) + 1;
  }

  onReceived(payload: string): void {
    let frame = parse(payload);
    if (frame.type === "TransitionChunk") {
      if (frame.partNumber === 0) this.chunks = [];
      this.chunks.push(frame.chunk ?? "");
      if (this.chunks.length !== frame.totalParts) return;
      frame = parse(this.chunks.join(""));
    }
    if (frame.type === "Transition" && frame.endVersion) this.answered = frame.endVersion;
  }

  /** True once at least one query was asked for and every request is answered. */
  get settled(): boolean {
    return (
      this.sent.querySet > 0 &&
      this.answered.querySet >= this.sent.querySet &&
      this.answered.identity >= this.sent.identity
    );
  }
}

function parse(payload: string): Frame {
  try {
    return JSON.parse(payload) as Frame;
  } catch {
    return {};
  }
}
