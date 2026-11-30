/** The slice of the DSH Host surface this plugin talks to. */

import type { IncomingMessage, ServerResponse } from 'node:http';

export interface ContentBlock {
  type: string;
  text?: string;
}

export interface ToolContent {
  type: 'text';
  text: string;
}

/** The little of the DSH Agent a tool or a prompt section needs. */
export interface PluginSession {
  readonly id: string;
  readonly header: { readonly cwd?: string; readonly origin?: 'subagent' };
}

export interface AgentLike {
  readonly session?: PluginSession;
}

export interface ToolRunContext {
  readonly agent?: AgentLike;
}

export interface AssembleContext {
  readonly agent?: AgentLike;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render: (args: unknown, value: { content: string }) => ToolContent[];
  };
  isConcurrencySafe?: (args: unknown) => boolean;
  execute: (args: unknown, exec: ToolRunContext) => Promise<unknown>;
}

export interface SkillDefinition {
  name: string;
  description: string;
  source: string;
  content: string;
}

export interface PluginContext {
  /** Optional services are looked up by name, so a missing one degrades instead of failing injection. */
  get?(name: string): unknown;
  on(event: string, handler: (...args: any[]) => unknown): unknown;
  effect(callback: () => (() => void) | void, label?: string): unknown;
  logger?: { warn(message: string): void };
  tools: { register(definition: ToolDefinition): unknown };
  skills: { register(skill: SkillDefinition): unknown };
  systemPrompt: {
    section(input: { name: string; order: number; text: string | ((context: AssembleContext) => string) }): unknown;
    context(input: { name: string; order: number; text: (context: AssembleContext) => string }): unknown;
  };
  webServer: {
    register(route: {
      kind: 'prefix';
      path: string;
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    }): unknown;
  };
  connection?: { requestRejection(request: IncomingMessage): number | undefined };
  llm?: LlmLike;
  agentDefaultModel?: { currentSelection(): ModelSelectionLike };
  sessionQuery?: SessionQueryLike;
}

export interface SessionEventLike {
  readonly type: string;
  readonly seq: number;
  readonly data: unknown;
  readonly time?: number;
}

export interface SessionHeaderLike {
  readonly id: string;
  readonly cwd?: string;
  readonly origin?: 'subagent';
  readonly createdAt?: number;
}

/** The slice of `ctx.sessionQuery` history backfill needs. */
export interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<Array<{ header: SessionHeaderLike; persisted: boolean }>>;
  observeSession(
    sessionId: string,
    options?: { projectionMode?: 'all' | 'none'; signal?: AbortSignal },
  ): Promise<{ events: readonly SessionEventLike[] } & { [Symbol.dispose]?: () => void }>;
}

export interface ModelSelectionLike {
  provider: string;
  model: string;
}

export interface LlmLike {
  stream(options: {
    provider: string;
    model: string;
    maxTokens?: number;
    messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>;
    signal?: AbortSignal;
  }): AsyncIterable<{ type: string; text?: string }>;
}

export interface PluginConfig {
  recall?: boolean;
  route?: boolean;
  maxRecords?: number;
  chromaUrl?: string;
  chromaMode?: 'off' | 'http' | 'embedded';
  chromaCollection?: string;
  runtimeManifestUrl?: string;
  /** Release proxy for the embedded runtime download: a prefix, or a template containing `{url}`. */
  runtimeMirror?: string;
  pythonPath?: string;
  hfEndpoint?: string;
  chromaIdleTimeoutMs?: number;
  /** Mix prompt-relevant semantic hits into the recall block; needs an enabled backend. */
  semanticInject?: boolean;
  /** One bounded model call per session window writes the narrative. Off by default. */
  observer?: boolean;
  redact?: boolean;
  captureMode?: 'normal' | 'chill';
  recallLimit?: number;
  recallRecencyDays?: number;
}





