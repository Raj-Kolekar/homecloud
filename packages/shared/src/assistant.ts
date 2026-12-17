// ADR-0010: the HomeCloud Assistant. A local model on the GPU answers questions about HomeCloud from its own
// docs (RAG) and a few read-only tools. Shared so the Console and hc-api use the same limits and words.

export const ASSISTANT_LIMITS = {
  /** Long enough to paste a template to fix. */
  questionChars: 4000,
  historyMessages: 6,
  answerTokens: 700,
  perTenMinutes: 20,
  toolCalls: 3,
} as const;

export interface AssistantModelState { name: string; present: boolean; sizeBytes: number | null }
export interface AssistantStatus {
  /** off = no AI_URL on this host; down = hc-ai not reachable; setup = models missing; ready = can answer. */
  state: 'off' | 'down' | 'setup' | 'ready';
  detail: string | null;
  /** hc-ai runs but is too busy to answer right now (loading the model, or just started). Not down: questions wait for it. */
  busy?: string | null;
  chat: AssistantModelState;
  embed: AssistantModelState;
  /** Models loaded right now, and how much of each sits in GPU memory. */
  loaded: { name: string; sizeBytes: number; vramBytes: number }[];
  index: { chunks: number; sources: number; indexing: boolean; lastError: string | null; builtAt: number | null };
  pull: { model: string; status: string; completed: number; total: number } | null;
}

export interface AssistantSource { n: number; source: string; heading: string; score: number }
/** The Console page the question was asked from (the floating help chat), so "this page" has a meaning. */
export interface AssistantPageContext { key: string; label: string; about?: string }

/** Server-sent events of POST /v1/assistant/chat (one JSON object per `data:` line). */
export type AssistantEvent =
  | { type: 'sources'; sources: AssistantSource[] }
  | { type: 'tool'; name: string; args: Record<string, unknown> }
  | { type: 'token'; text: string }
  /** The chat model wasn't in memory and is being loaded (~45 s after 10 idle minutes); the answer follows. */
  | { type: 'loading' }
  /** A template was asked for: the model fills in a form, then HomeCloud writes and checks the template.
   *  Replaces any text of this answer sent before it. */
  | { type: 'building' }
  /** general: answered from the model's own knowledge (greetings, basic facts), not from HomeCloud's docs. */
  | { type: 'done'; ms: number; tokens: number; refused: boolean; general?: boolean }
  | { type: 'error'; message: string };

/** Questions the Console offers to start with. */
export const ASSISTANT_STARTERS = [
  'Why does HomeCloud run in WSL2 instead of replacing Windows with Linux?',
  'How do VPCs and security groups work here?',
  'How are backups encrypted, and how would I restore one?',
  'Is everything healthy right now?',
  'Build a stack template for a website with a database',
  'How does HomeCloud update itself safely?',
] as const;
