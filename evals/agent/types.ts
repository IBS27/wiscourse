export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  result: string;
  isError: boolean;
}

export interface Trace {
  calls: ToolCall[];
  /** The final reply the user would read. */
  reply: string;
  durationMs: number;
}

export interface Check {
  name: string;
  pass: boolean;
  detail?: string;
}

export interface Case {
  id: string;
  /** What went wrong in real sessions, and how often. */
  origin: string;
  prompt: string;
  /** Never tune the layer against a holdout case; run it to see if a gain generalises. */
  split?: "holdout";
  /** Extra state on top of the clean repo copy. */
  setup?: (dir: string) => void;
  /** A run scores 1 only if every check passes. */
  grade: (trace: Trace, dir: string) => Check[];
}
