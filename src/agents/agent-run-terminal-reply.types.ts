export type AgentRunTerminalReplySnapshot =
  | { disposition: "visible"; text: string; modelRouteChange?: string }
  | { disposition: "silent" }
  | { disposition: "empty"; code?: "message-tool-not-called" };

/** Only a visible reply can carry the source of text into its requester. */
export type ObservedAgentRunTerminalReply =
  | (Extract<AgentRunTerminalReplySnapshot, { disposition: "visible" }> & { turnTainted?: true })
  | Exclude<AgentRunTerminalReplySnapshot, { disposition: "visible" }>;
