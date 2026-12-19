import type { DaemonHttp, PostOptions } from "./http.ts";
import { expectNumber, expectRecord } from "./validate.ts";

/** Summary returned by the daemon after manually compacting a conversation. */
export interface CompactionResult {
  /** Number of earlier messages archived into the compaction summary. */
  readonly messagesArchived: number;
  /** Number of messages remaining in active context after compaction. */
  readonly messagesRemaining: number;
  /** True when the daemon fell back to mechanically trimming messages without an LLM summary. */
  readonly cut: boolean;
}

/**
 * Triggers a manual compaction on an existing conversation via `POST /frames/<id>/compact`.
 */
export async function compactConversation(
  http: DaemonHttp,
  conversationId: string,
  options?: PostOptions,
): Promise<CompactionResult> {
  const call = "POST /frames/<id>/compact";
  const body = expectRecord(
    await http.post(`/frames/${encodeURIComponent(conversationId)}/compact`, undefined, options),
    call,
  );
  return {
    messagesArchived: expectNumber(body, "messages_archived", call),
    messagesRemaining: expectNumber(body, "messages_remaining", call),
    cut: body.cut === true,
  };
}
