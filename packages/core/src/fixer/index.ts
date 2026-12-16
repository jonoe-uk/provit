/**
 * Who writes the fix. In v1 it is the host's agent (Claude Code, Cursor) calling the MCP tools, so
 * PROVIT itself never implements this. The interface exists so v0.2 can add an `LlmFixer` with
 * provider adapters for the CLI, CI and the hosted dashboard, without touching measurement.
 */
export interface FixRequest {
  /** The fix worktree to edit. */
  worktree: string;
  baselineId: string;
  /** 1-based; a failed fix is refined and re-measured up to 3 times. */
  attempt: number;
  /** Short notes on what earlier attempts tried and why they failed. */
  previousAttempts: string[];
}

export interface FixResult {
  /** One line on what changed, used in the branch note if the fix is abandoned. */
  summary: string;
}

export interface Fixer {
  fix(request: FixRequest): Promise<FixResult>;
}

export const MAX_ATTEMPTS = 3;
