import {
  type AgentContext,
  type McpServer,
  methods,
  type PromptRequest,
  type PromptResponse,
  RequestError,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import {
  type ModelCatalog,
  type ScienceDaemon,
  ScienceDaemonError,
  type TranscriptEntry,
  type Turn,
} from "../../science-daemon/index.ts";
import { arrangeClientThread } from "./client-thread.ts";
import { INVALID_REQUEST, rethrowAsRequestError } from "./errors.ts";
import type { FileReferences } from "./file-references.ts";
import type { FolderProjects } from "./folder-project.ts";
import {
  COMPACT_COMMAND,
  HISTORY_COMMAND,
  historyText,
  locatedTranscript,
  OPEN_COMMAND,
} from "./history.ts";
import { type AskingWay, WaitingMessage } from "./input-requests.ts";
import { type PromptContent, promptContent, promptWords, typedWords } from "./prompt-content.ts";
import { relayTurn, type ShownToolCalls } from "./relay-turn.ts";
import type { SessionRecord } from "./session-record.ts";
import { settingsInForce } from "./settings.ts";

/** An ACP session: the client's handle on at most one conversation. */
export interface Session {
  /** The session's working folder. Its project gets the conversation. */
  readonly cwd: string;
  /** The MCP servers the client handed over when the session was set up. */
  readonly clientServers: readonly McpServer[];
  /** The tool calls the session has shown its client. */
  readonly toolCalls: ShownToolCalls;
  /** Where the files are that the conversation's replies name. */
  readonly files: FileReferences;
  /** The model the user chose or the conversation has. Absent: the daemon's default. */
  model?: string;
  /** The effort the user chose or the conversation started with. Absent: the default. */
  effort?: string;
  /**
   * Set by the first prompt, which creates the conversation, or from the start for a session
   * that was loaded.
   */
  conversationId?: string;
  /**
   * Cancels the prompt being answered, if any. A session takes one prompt at a time. Aborted by
   * `session/cancel`; from then on none of the turn's updates are sent to the client.
   */
  activePrompt?: AbortController;
}

/** What {@link answerPrompt} works with besides the session. */
export interface PromptSurroundings {
  /** The client to send the reply to. */
  readonly client: AgentContext;
  /** The connection to the daemon, made on first use. */
  readonly daemon: () => Promise<ScienceDaemon>;
  /** Finds the project a new conversation of a working folder goes to. */
  readonly projectOf: FolderProjects;
  /** Where a session's conversation is recorded once the first prompt has started it. */
  readonly record: SessionRecord;
  /**
   * The daemon's models as last fetched, or nothing when it describes them in a way csbridge
   * cannot read. Read without a request, so that sending a prompt is not held up by it.
   */
  readonly models: () => ModelCatalog | undefined;
  /**
   * The options the client shows for a session as it now is, or nothing when the daemon's
   * models cannot be read.
   */
  readonly options: (session: Session) => SessionConfigOption[] | undefined;
  /** How this client is asked what the daemon asks the user. */
  readonly askingWay: AskingWay;
  /** The folders a file named in a prompt's text is read from. */
  readonly attachmentFolders: readonly string[];
}

/**
 * Answers one prompt: sends it to the session's conversation, which the session's first prompt
 * starts, and passes the reply on to the client until the turn ends.
 */
export async function answerPrompt(
  session: Session,
  request: PromptRequest,
  surroundings: PromptSurroundings,
): Promise<PromptResponse> {
  if (session.activePrompt !== undefined) {
    throw new RequestError(
      INVALID_REQUEST,
      "This session is still answering its previous prompt. " +
        "Wait for that reply to finish, then send the prompt again.",
    );
  }

  const text = promptWords(request.prompt).trim();
  if (text === `/${HISTORY_COMMAND.name}`) {
    return showHistory(session, request, surroundings).catch(rethrowAsRequestError);
  }
  if (text === `/${COMPACT_COMMAND.name}`) {
    return compactSession(session, request, surroundings);
  }
  const opened = new RegExp(`^/${OPEN_COMMAND.name}\\s+(\\S+)$`).exec(text)?.[1];
  if (opened !== undefined) {
    return openConversation(session, opened, request, surroundings).catch(rethrowAsRequestError);
  }

  const cancel = new AbortController();
  session.activePrompt = cancel;
  const { toolCalls, files } = session;
  const target = { sessionId: request.sessionId, toolCalls, files };
  try {
    // Read before anything is asked of the daemon: a prompt that cannot be sent starts nothing.
    const content = await promptContent(request.prompt, surroundings.attachmentFolders);
    // A conversation that is waiting for the user's approvals or answers takes no message
    // until it has them, so they come first, and with them the rest of the turn that asked.
    const waiting =
      session.conversationId === undefined
        ? undefined
        : await (await surroundings.daemon()).waitingTurn(session.conversationId, cancel.signal);
    if (waiting !== undefined) {
      // What the turn asked may be answered in the user's own words: then this prompt is the
      // answer and not a message of its own.
      const message = new WaitingMessage(typedWords(request.prompt));
      const stopped = await relayTurn(waiting, { ...target, message }, cancel.signal, surroundings);
      if (stopped.stopReason !== "end_turn" || message.taken) return stopped;
      // What follows is the reply to this prompt, not more of the turn that had asked.
      await surroundings.client.notify(methods.client.session.update, {
        sessionId: request.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n" } },
      });
    }
    const turn = await sendPrompt(session, request, content, cancel.signal, surroundings);
    return await relayTurn(turn, target, cancel.signal, surroundings);
  } catch (error) {
    // ACP wants a cancelled prompt answered as cancelled, whatever went wrong afterwards.
    if (cancel.signal.aborted) return { stopReason: "cancelled" };
    return rethrowAsRequestError(error);
  } finally {
    delete session.activePrompt;
  }
}

/**
 * Answers the open command: ties the session to a conversation that exists already, so that the
 * thread continues it, and shows its earlier messages. Nothing is sent to Claude Science.
 */
async function openConversation(
  session: Session,
  conversationId: string,
  request: PromptRequest,
  surroundings: PromptSurroundings,
): Promise<PromptResponse> {
  if (session.conversationId !== undefined) {
    throw new RequestError(
      INVALID_REQUEST,
      "This thread already has a conversation, and a thread holds one conversation. " +
        "Open the other conversation in a new thread.",
    );
  }
  // Reading the transcript first proves that the conversation exists before anything is kept.
  const transcript = await (await surroundings.daemon())
    .readTranscript(conversationId)
    .catch((error: unknown) => {
      if (error instanceof ScienceDaemonError && error.kind === "not-found") {
        throw new RequestError(
          INVALID_REQUEST,
          `There is no conversation "${conversationId}" in Claude Science.`,
        );
      }
      throw error;
    });
  session.conversationId = conversationId;
  Object.assign(session, await (await surroundings.daemon()).conversationSettings(conversationId));
  // On record, the conversation is this thread's: it is no longer offered for import, and
  // another adapter process can load the session.
  await surroundings.record.remember(request.sessionId, conversationId);
  // The session now has the conversation's model and effort, not the ones it was opened with.
  const configOptions = surroundings.options(session);
  if (configOptions !== undefined) {
    await surroundings.client.notify(methods.client.session.update, {
      sessionId: request.sessionId,
      update: { sessionUpdate: "config_option_update", configOptions },
    });
  }
  const response = await showTranscript(transcript, session, request, surroundings);
  const catalog = surroundings.models();
  await arrangeClientThread(
    session.clientServers,
    catalog === undefined ? {} : settingsInForce(catalog, session),
  );
  return response;
}

/**
 * Answers the compact command: asks the daemon to summarize earlier messages in the session's
 * conversation and reports how many messages were archived.
 */
async function compactSession(
  session: Session,
  request: PromptRequest,
  { client, daemon }: PromptSurroundings,
): Promise<PromptResponse> {
  if (session.conversationId === undefined) {
    await client.notify(methods.client.session.update, {
      sessionId: request.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "This thread has no conversation to compact yet." },
      },
    });
    return { stopReason: "end_turn" };
  }
  const cancel = new AbortController();
  session.activePrompt = cancel;
  try {
    const result = await (await daemon()).compactConversation(
      session.conversationId,
      cancel.signal,
    );
    const text = result.cut
      ? `Compacted this conversation by trimming ${result.messagesArchived} earlier messages ` +
        `(${result.messagesRemaining} messages remaining in context).`
      : `Compacted this conversation: archived ${result.messagesArchived} earlier messages ` +
        `(${result.messagesRemaining} messages remaining in context).`;
    await client.notify(methods.client.session.update, {
      sessionId: request.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    return { stopReason: "end_turn" };
  } catch (error) {
    if (cancel.signal.aborted) return { stopReason: "cancelled" };
    return rethrowAsRequestError(error);
  } finally {
    delete session.activePrompt;
  }
}

/**
 * Answers the history command: shows the conversation's earlier messages as reply text. Nothing
 * is sent to Claude Science, so this costs the user nothing.
 */
async function showHistory(
  session: Session,
  request: PromptRequest,
  { client, daemon }: PromptSurroundings,
): Promise<PromptResponse> {
  const transcript =
    session.conversationId === undefined
      ? []
      : await (await daemon()).readTranscript(session.conversationId);
  return showTranscript(transcript, session, request, { client });
}

/** Sends a transcript to the client as the reply of a turn. */
async function showTranscript(
  transcript: readonly TranscriptEntry[],
  session: Session,
  request: PromptRequest,
  { client }: Pick<PromptSurroundings, "client">,
): Promise<PromptResponse> {
  const pieces = historyText(await locatedTranscript(transcript, session.files));
  for (const text of pieces.length === 0 ? ["This thread has no earlier messages."] : pieces) {
    await client.notify(methods.client.session.update, {
      sessionId: request.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
  }
  return { stopReason: "end_turn" };
}

/** Sends a message to the session's conversation, starting the conversation if there is none. */
async function sendPrompt(
  session: Session,
  request: PromptRequest,
  { text: message, attachments }: PromptContent,
  cancel: AbortSignal,
  { client, daemon, projectOf, record, models }: PromptSurroundings,
): Promise<Turn> {
  if (session.conversationId !== undefined) {
    // A model the user picked since the last message is used from this one on.
    const settings = session.model === undefined ? {} : { model: session.model };
    return (await daemon()).sendMessage(
      session.conversationId,
      message,
      cancel,
      settings,
      attachments,
    );
  }
  // The folder's project is settled now and not when the session is opened: a client opens
  // sessions in folders of its own choosing just to find out what the agent can do, and those
  // must not leave a project or a link behind.
  const { projectId, note } = await projectOf(session.cwd);
  if (note !== undefined) {
    await client.notify(methods.client.session.update, {
      sessionId: request.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: note } },
    });
  }
  const catalog = models();
  const settings = catalog === undefined ? {} : settingsInForce(catalog, session);
  const turn = await (await daemon()).startConversation(
    projectId,
    message,
    cancel,
    settings,
    attachments,
  );
  session.conversationId = turn.conversationId;
  // What the conversation started with is what the session shows from now on.
  Object.assign(session, settings);
  // From here on the session can be loaded by another adapter process. If this fails, so does
  // the prompt, although its turn runs on: the user has to learn that the thread will be lost.
  await record.remember(request.sessionId, turn.conversationId);
  return turn;
}
