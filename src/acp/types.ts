/** ACP + Grok-oriented types (JSON-RPC 2.0 over stdio). */

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities?: AgentCapabilities;
  agentInfo?: { name?: string; title?: string; version?: string };
  authMethods?: unknown[];
}

export interface AgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  mcpCapabilities?: { http?: boolean; sse?: boolean };
  [key: string]: unknown;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | {
      type: "resource";
      resource: {
        uri: string;
        mimeType?: string;
        text?: string;
      };
    }
  | {
      type: "resource_link";
      uri: string;
      name?: string;
      mimeType?: string;
    };

export type PermissionMode = "manual" | "plan" | "autoEdit" | "bypass";

export type SessionUpdate =
  | {
      sessionUpdate: "agent_message_chunk";
      messageId?: string;
      content?: { type: string; text?: string };
    }
  | {
      sessionUpdate: "agent_thought_chunk";
      messageId?: string;
      content?: { type: string; text?: string };
    }
  | {
      sessionUpdate: "tool_call";
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
      locations?: Array<{ path?: string; line?: number }>;
      content?: unknown;
    }
  | {
      sessionUpdate: "tool_call_update";
      toolCallId: string;
      status?: string;
      title?: string;
      kind?: string;
      content?: unknown;
      rawInput?: unknown;
    }
  | {
      sessionUpdate: "plan";
      entries?: Array<{
        content: string;
        priority?: string;
        status?: string;
      }>;
    }
  | {
      sessionUpdate: "usage_update";
      used: number;
      size: number;
      cost?: { amount: number; currency: string };
    }
  | {
      sessionUpdate: string;
      [key: string]: unknown;
    };

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PermissionRequest {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    content?: unknown;
    locations?: Array<{ path?: string }>;
  };
  options?: PermissionOption[];
  /** Some agents put the tool call at top level */
  toolCallId?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
}

export interface PermissionOutcome {
  outcome:
    | { outcome: "selected"; optionId: string }
    | { outcome: "cancelled" };
}

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | string;

export interface PromptResult {
  stopReason: StopReason;
}

export interface SessionListItem {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string | number;
  createdAt?: string | number;
  [key: string]: unknown;
}

export type ChatItem =
  | { id: string; kind: "user"; text: string; attachments?: string[] }
  | { id: string; kind: "assistant"; text: string; streaming?: boolean }
  | { id: string; kind: "thinking"; text: string; streaming?: boolean; collapsed?: boolean }
  | {
      id: string;
      kind: "tool";
      toolCallId: string;
      title: string;
      toolKind?: string;
      status: string;
      detail?: string;
    }
  | {
      id: string;
      kind: "permission";
      requestId: string;
      title: string;
      toolKind?: string;
      path?: string;
      summary?: string;
      /** Proposed file contents for inline diff */
      newText?: string;
      /** Previous contents when known */
      oldText?: string;
      resolved?: "allow" | "allowAlways" | "reject" | "cancelled";
    }
  | {
      id: string;
      kind: "plan";
      entries: Array<{ content: string; status?: string; priority?: string }>;
      approved?: boolean | null;
    }
  | { id: string; kind: "error"; text: string }
  | { id: string; kind: "system"; text: string };

export interface UsageState {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
}

export interface SessionState {
  id: string;
  title: string;
  sessionId?: string;
  items: ChatItem[];
  status: "idle" | "working" | "needs_you" | "error" | "starting";
  unread: boolean;
  mode: PermissionMode;
  model?: string;
  effort?: string;
  usage?: UsageState;
  planApproved: boolean;
  createdAt: number;
  updatedAt: number;
}
