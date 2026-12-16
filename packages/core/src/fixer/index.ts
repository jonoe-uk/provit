/**
 * Who writes the fix. In v1 it is the host's agent (Claude Code, Cursor) calling the MCP tools, so
 * PROVIT itself never implements this. The interface exists so v0.2 can add an `LlmFixer` with
 * provider adapters for the CLI, CI and the hosted dashboard, without touching measurement.
 *
 * v0.2 also covers programmatic tool calling: when one agent session drives many candidates in a
 * row (the LlmFixer, or the hosted dashboard), let the model script the scan -> baseline -> measure
 * calls in a sandbox instead of making a round trip per tool. Not a v0.1 concern: the host agent
 * makes about five calls per fix, and tool outputs stay small (summary and ids, never raw samples).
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
