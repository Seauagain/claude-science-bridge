import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, runTurn, startHarness } from "./support/harness.ts";
import { loadSession } from "./support/loaded-session.ts";

let harness: Harness;

beforeEach(async () => {
  harness = await startHarness();
});

afterEach(async () => {
  await harness.dispose();
});

/** Builds a synthetic transcript with `pairs` user/assistant exchanges. */
function transcriptWithPairs(pairs: number) {
  return Array.from({ length: pairs }, (_, index) => [
    { role: "user" as const, content: `Question ${index + 1}` },
    { role: "assistant" as const, content: [{ type: "text", text: `Answer ${index + 1}` }] },
  ]).flat();
}

async function projectWithConversation(pairs: number) {
  const { folder, projectId } = await harness.linkedFolder("Protein folding");
  const conversationId = harness.fake.addConversation(projectId, {
    title: "Long folding run",
    updatedAt: "2026-11-02T10:00:00Z",
    transcript: transcriptWithPairs(pairs),
  });
  return { folder, conversationId };
}

describe("the /compact command", () => {
  it("asks the daemon to compact a conversation and reports the summary counts", async () => {
    const { folder, conversationId } = await projectWithConversation(6);

    const { chunks, stopReason } = await harness.withClient(async (context) => {
      const session = await loadSession(harness, context, conversationId, folder);
      return session.runTurn("  /compact \n");
    });

    expect(harness.fake.compactRequests()).toEqual([conversationId]);
    expect(harness.fake.conversations().flatMap((c) => c.messages)).toEqual([]);
    expect(chunks.join("")).toBe(
      "Compacted this conversation: archived 8 earlier messages (5 messages remaining in context).",
    );
    expect(stopReason).toBe("end_turn");
  });

  it("reports when the daemon compacted by trimming instead of summarizing", async () => {
    const { folder, conversationId } = await projectWithConversation(6);
    harness.fake.respondOnce(`POST /api/frames/${conversationId}/compact`, {
      status: "ok",
      messages_archived: 10,
      cut: true,
      messages_remaining: 3,
      compaction_index: 1,
    });

    const { chunks, stopReason } = await harness.withClient(async (context) => {
      const session = await loadSession(harness, context, conversationId, folder);
      return session.runTurn("/compact");
    });

    expect(chunks.join("")).toBe(
      "Compacted this conversation by trimming 10 earlier messages (3 messages remaining in context).",
    );
    expect(stopReason).toBe("end_turn");
  });

  it("says so when the thread has no conversation yet, and starts no conversation", async () => {
    const { folder } = await harness.linkedFolder("Protein folding");

    const { chunks, stopReason } = await harness.withClient(async (context) => {
      const session = await context.buildSession(folder).start();
      return runTurn(session, "/compact");
    });

    expect(chunks).toEqual(["This thread has no conversation to compact yet."]);
    expect(stopReason).toBe("end_turn");
    expect(harness.fake.conversations()).toEqual([]);
    expect(harness.fake.compactRequests()).toEqual([]);
  });

  it("surfaces the daemon's refusal when there are too few messages to compact", async () => {
    const { folder, conversationId } = await projectWithConversation(2);

    await expect(
      harness.withClient(async (context) => {
        const session = await loadSession(harness, context, conversationId, folder);
        return session.runTurn("/compact");
      }),
    ).rejects.toThrow("Not enough messages to compact");

    expect(harness.fake.compactRequests()).toEqual([conversationId]);
  });

  it("is not triggered by a prompt that merely mentions it", async () => {
    const { folder } = await harness.linkedFolder("Protein folding");

    await harness.withClient(async (context) => {
      const session = await context.buildSession(folder).start();
      return runTurn(session, "What does /compact do?");
    });

    expect(harness.fake.conversations()[0]?.messages).toEqual(["What does /compact do?"]);
    expect(harness.fake.compactRequests()).toEqual([]);
  });

  it("advertises /compact when a session is opened or loaded", async () => {
    const { folder, conversationId } = await projectWithConversation(6);
    const offersCompact = expect.arrayContaining([
      expect.objectContaining({
        sessionUpdate: "available_commands_update",
        availableCommands: expect.arrayContaining([expect.objectContaining({ name: "compact" })]),
      }),
    ]);

    const newUpdates = await harness.withClient(async (context) => {
      const session = await context.buildSession(folder).start();
      return harness.updates(session.sessionId);
    });
    expect(newUpdates).toEqual(offersCompact);

    const loadUpdates = await harness.withClient(async (context) => {
      await loadSession(harness, context, conversationId, folder);
      return harness.updates(conversationId);
    });
    expect(loadUpdates).toEqual(offersCompact);
  });
});
