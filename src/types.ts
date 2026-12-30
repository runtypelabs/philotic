export type Args = Record<string, unknown>;
export interface Api {
  call(name: string, args: Args, signal?: AbortSignal): Promise<unknown>;
  events(
    project: string,
    sessionId: string,
    after: string | null,
    waitMs: number,
    maxEvents?: number,
    signal?: AbortSignal,
  ): Promise<{
    cursor: string;
    items: { id: string; createdAt: string }[];
    hasMore?: boolean;
  }>;
}
export interface Models {
  generate?: (prompt: string) => Promise<string>;
  embed?: (texts: string[]) => Promise<number[][]>;
}
export interface Doc {
  id: string;
  project: string;
  kind:
    | "session"
    | "memory"
    | "transcript"
    | "thread"
    | "post"
    | "message"
    | "reply"
    | "handoff";
  title: string;
  body: string;
  role: string;
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  basis?: "unverified" | "human_cited" | "direct_human" | "agent_reasoning";
  origin: "human" | "agent" | "operator" | "unknown" | "tool";
  author: string;
  harness: string;
  state: string;
  parentId: string;
  recipient: string;
  visibility: "private" | "shared";
  topic: string;
  evidence: string[];
  revision: number;
  sourceId: string;
  assignee: string;
  leaseUntil: string;
}
export type Statement = [sql: string, ...args: (string | number | null)[]];
export interface Db {
  all<T = Record<string, unknown>>(
    sql: string,
    ...args: (string | number | null)[]
  ): Promise<T[]>;
  batch(statements: Statement[]): Promise<void>;
}
export interface Bus {
  notify(key: string): Promise<void>;
  checkpoint(key: string): Promise<string>;
  wait(
    key: string,
    ms: number,
    signal?: AbortSignal,
    revision?: string,
  ): Promise<void>;
}
