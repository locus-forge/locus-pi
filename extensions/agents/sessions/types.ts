/** Shared contracts for the saved Pi sessions browser, preview pipeline, and resume handoff. */

export type CommandCenterTab = "agents" | "sessions";

export type SessionBrowserScope = "cwd" | "git-root";

export interface SessionIdentity {
  readonly path: string;
  readonly id: string;
}

export interface SessionCatalogEntry {
  readonly identity: SessionIdentity;
  readonly path: string;
  readonly id: string;
  readonly cwd: string;
  readonly name?: string;
  readonly parentSessionPath?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly firstUserPrompt?: string;
  readonly lastUserPrompt?: string;
  readonly isCurrent: boolean;
  readonly rawMessageCount?: number;
  readonly unreadableReason?: string;
}

export interface SessionPreview {
  readonly identity: SessionIdentity;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly cwd: string;
  readonly name?: string;
  readonly firstUserPrompt?: string;
  readonly firstUserPromptCompacted?: boolean;
  readonly lastUserPrompt?: string;
  readonly lastAssistantReply?: string;
  /** Populated only when genuinely extracted from the active branch; never fabricated. */
  readonly model?: string;
  readonly branchMessageCount: number;
  readonly hasCompaction: boolean;
  readonly compactionCount: number;
  readonly compactedBeforeCount?: number;
  readonly compactionSummary?: string;
  readonly hasBranchSummary: boolean;
  readonly branchSummaryCount: number;
  readonly hasPartialTail: boolean;
  readonly skippedMalformedLines: number;
  readonly truncated: boolean;
  readonly error?: string;
}

export type SessionBranchItem =
  | { readonly kind: "message"; readonly message: unknown }
  | {
      readonly kind: "compaction";
      readonly summary: string;
      readonly tokensBefore: number;
      readonly timestamp?: string;
    }
  | {
      readonly kind: "branch_summary";
      readonly summary: string;
      readonly fromId?: string;
      readonly timestamp?: string;
    };

export interface SessionBranchView {
  readonly identity: SessionIdentity;
  readonly cwd: string;
  readonly name?: string;
  readonly updatedAtMs: number;
  readonly preview: SessionPreview;
  readonly items: readonly SessionBranchItem[];
}

export interface ResumeIntent {
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly sessionLabel: string;
  readonly sourceEpoch: number;
  readonly isCurrent: boolean;
}

export type AgentScreenExitResult =
  { readonly kind: "closed" } | { readonly kind: "resume"; readonly intent: ResumeIntent };

export interface SessionBrowserContext {
  readonly cwd: string;
  readonly sessionDir?: string;
  readonly gitRoot?: string;
  readonly gitRootSessionDir?: string;
  readonly currentSessionId?: string;
  readonly currentSessionFile?: string;
  readonly canResume: boolean;
  readonly sourceEpoch: number;
}

export interface AgentScreenOpenOptions {
  readonly target?: string;
  readonly initialTab?: CommandCenterTab;
  readonly canResume?: boolean;
  readonly sourceEpoch?: number;
  readonly initialSearchQuery?: string;
}

export interface SessionCatalogProgress {
  readonly loaded: number;
  readonly total: number;
  readonly entries: readonly SessionCatalogEntry[];
  readonly loading: boolean;
  readonly sessionDir: string;
  readonly error?: string;
}
