import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
} from "../config/sessions/session-history-types.js";
import { resolveSessionTranscriptActiveLeafEntryId } from "../config/sessions/transcript-tree.js";
import { createTranscriptDisplaySource } from "../sessions/transcript-display-position.js";
import { augmentChatHistoryWithCanvasBlocks } from "./chat-display-projection.canvas.js";
import {
  projectChatDisplayMessagesWithState,
  createChatHistoryRecoveryProjection,
  type ChatDisplayProjectionOptions,
} from "./chat-display-projection.core.js";
import {
  dropPreSessionStartAnnouncePairs,
  projectedHistoryTurnBoundary,
} from "./chat-display-projection.history.js";
import { attachChatHistoryReplyMessages } from "./chat-history-reply-messages.js";
import { isChatHistoryResponsePageByteLimited } from "./chat-history-response-page.js";
import type { CurrentUserProfileDisplayResolver } from "./current-user-profile-display.js";
import {
  dropChatHistoryOverreadContextMessage,
  readChatHistoryAnchorPage,
  readChatHistoryMessageId,
  readChatHistoryRecoveryContext,
  readChatHistoryMessageSeq,
  readChatHistorySilentReply,
  readIncrementalChatHistoryTail,
} from "./session-history-tail.js";
import type {
  SessionTranscriptPageReader,
  ReadRecentSessionMessagesResult,
  ReadSessionMessagesAroundIdResult,
  SessionTranscriptReadScope,
} from "./session-transcript-read.types.js";

export type ChatHistoryPageKernelOptions = {
  readers: SessionTranscriptPageReader;
  readOnly?: boolean;
  deferProfileDisplay?: boolean;
  resolveCurrentUserProfileDisplay?: CurrentUserProfileDisplayResolver;
  resolveCronJobName?: ChatDisplayProjectionOptions["resolveCronJobName"];
  readMessageSequence?: (message: unknown) => number | undefined;
  /**
   * Reads the span a compaction summary shadowed (fork: chat.history / sessions_history
   * `compactionId`). Host-supplied because the span reader is not in the worker's admitted
   * reader set; `undefined` from it means the id is not a compaction in this transcript.
   */
  readCompactionShadowPage?: (
    readScope: SessionTranscriptReadScope,
    opts: { compactionId: string; maxMessages: number; offset: number },
  ) => Promise<(ReadRecentSessionMessagesResult & { offset: number }) | undefined>;
};

function resolveChatHistoryActiveLeafEntryId(
  readPage: ReadRecentSessionMessagesResult,
): string | null {
  if (readPage.transcriptSource !== "active") {
    return null;
  }
  if (Object.hasOwn(readPage, "activeLeafEntryId")) {
    return readPage.activeLeafEntryId ?? null;
  }
  return resolveSessionTranscriptActiveLeafEntryId(readPage.transcriptEvents ?? []) ?? null;
}

/**
 * Anchored reads (messageId, compaction span) bypass the incremental tail.
 *
 * Bound snapshots are terminal by contract, so a messageId read falls through to the
 * CLI-import merge when the session carries an import binding, because that merge
 * still centers on messageId at the handler cap. Offset pages use the tail reader.
 *
 * A compaction span never falls through. It is a fixed historical window in this
 * session's own transcript, so an import binding cannot change what the boundary
 * shadowed, and the merge would answer a span request with the live tail while
 * reporting success -- the caller could not tell the span was never read.
 *
 * Since v2026.10.1 the kernel merges CLI imports inside its readers and passes no binding
 * here; the `cliSessionId` arm remains the contract for a host that merges after the read.
 */
export function shouldReadAnchoredWindow(params: {
  messageId: string | undefined;
  compactionId: string | undefined;
  cliSessionId: string | undefined;
}): boolean {
  const { messageId, compactionId, cliSessionId } = params;
  if (compactionId) {
    return true;
  }
  return Boolean(messageId) && !cliSessionId;
}

export async function readChatHistoryPageKernel(
  params: ChatHistoryPageParams,
  options: ChatHistoryPageKernelOptions,
): Promise<ChatHistoryPage> {
  const {
    entry,
    sessionId,
    storePath,
    sessionAgentId,
    canonicalKey,
    max,
    maxHistoryBytes,
    effectiveMaxChars,
    offset,
    messageId,
    pageCursor,
    compactionId,
  } = params;
  if (!sessionId || !storePath) {
    if (messageId) {
      return { messages: [] };
    }
    return {
      ...((offset ?? 0) === 0 ? { activeLeafEntryId: null } : {}),
      messages: [],
      ...(offset !== undefined ? { responseOffset: offset } : {}),
      pagination: { offset: offset ?? 0, totalMessages: 0, rawPageMessages: 0 },
    };
  }

  const readScope = {
    agentId: sessionAgentId,
    sessionEntry: entry,
    sessionId,
    sessionKey: canonicalKey,
    storePath,
  };
  const attachReplyMessages = (messages: unknown[]) =>
    attachChatHistoryReplyMessages(augmentChatHistoryWithCanvasBlocks(messages), params, options);
  const readSequence = options.readMessageSequence ?? readChatHistoryMessageSeq;
  // v2026.10.1 merges CLI imports inside the readers it hands this kernel, so the kernel has
  // no import binding to gate on and anchored messageId reads always read directly. The
  // compaction span reads through `readCompactionShadowPage`, never through those readers.
  if (shouldReadAnchoredWindow({ messageId, compactionId, cliSessionId: undefined })) {
    const direction = pageCursor?.direction;
    let readPage: ReadSessionMessagesAroundIdResult | undefined;
    if (compactionId) {
      // A shadowed span is a fixed historical window: no live tail cursor and no CLI merge.
      const spanPage = await options.readCompactionShadowPage?.(readScope, {
        compactionId,
        maxMessages: max,
        offset: offset ?? 0,
      });
      // The span reader returns at most maxMessages rows, so it carries no overread context.
      readPage = spanPage && { ...spanPage, found: true, hasOverreadContext: false };
    } else if (messageId) {
      readPage = await readChatHistoryAnchorPage(options.readers, readScope, {
        messageId,
        maxMessages: max + (direction === "older" ? 2 : direction === "newer" ? 1 : 0),
        direction,
        allowResetArchiveFallback: true,
        readOnly: options.readOnly,
      });
    }
    if (!readPage) {
      return { messages: [] };
    }
    const source = readPage.displaySource
      ? createTranscriptDisplaySource([readPage.displaySource])
      : undefined;
    if (pageCursor && (!readPage.found || readPage.windowReset || source !== pageCursor.source)) {
      return { messages: [], windowReset: true };
    }
    if (!readPage.found) {
      return { messages: [] };
    }
    let pageMessages = readPage.messages;
    let overreadContextMessage = readPage.hasOverreadContext ? pageMessages[0] : undefined;
    if (direction) {
      const anchorIndex = pageMessages.findIndex(
        (message) => readChatHistoryMessageId(message) === messageId,
      );
      if (anchorIndex < 0) {
        return { messages: [], windowReset: true };
      }
      const anchorSeq = readSequence(pageMessages[anchorIndex]);
      let start = anchorIndex;
      let end = anchorIndex + 1;
      if (anchorSeq !== undefined) {
        while (start > 0 && readSequence(pageMessages[start - 1]) === anchorSeq) {
          start -= 1;
        }
        while (end < pageMessages.length && readSequence(pageMessages[end]) === anchorSeq) {
          end += 1;
        }
      }
      if (direction === "newer") {
        overreadContextMessage = pageMessages[end - 1];
        pageMessages = pageMessages.slice(end - 1);
      } else {
        pageMessages = pageMessages.slice(0, start);
        const firstSeq = readSequence(pageMessages[0]);
        if (anchorSeq !== undefined && firstSeq !== undefined && anchorSeq - firstSeq > max) {
          overreadContextMessage = pageMessages[0];
          pageMessages = [
            overreadContextMessage,
            ...pageMessages.filter((message) => readSequence(message) !== firstSeq),
          ];
        }
      }
    }
    const localMessages = dropChatHistoryOverreadContextMessage(
      dropPreSessionStartAnnouncePairs(
        pageMessages,
        typeof entry?.sessionStartedAt === "number" ? entry.sessionStartedAt : undefined,
      ),
      overreadContextMessage,
    );
    const project = (
      messages: unknown[],
      keepActivityFor?: ChatDisplayProjectionOptions["keepActivityFor"],
    ) =>
      projectChatDisplayMessagesWithState(messages, {
        includePluginSteering: params.includePluginSteering,
        subagentCoordination: options.readers.subagentCoordination,
        includeCommentaryFallbacks: true,
        includeCommentaryLineRanges: params.includeCommentaryLineRanges,
        maxChars: effectiveMaxChars,
        toolResultMaxChars: params.toolResultMaxChars,
        resolveCronJobName: options.resolveCronJobName,
        ...(options.deferProfileDisplay
          ? {}
          : { resolveCurrentUserProfileDisplay: options.resolveCurrentUserProfileDisplay }),
        turnBoundaryPending: projectedHistoryTurnBoundary(overreadContextMessage),
        keepActivityFor,
      });
    const projection = project(localMessages);
    let projected = projection.messages;
    const newestPageSeq = readSequence(localMessages.at(-1));
    if (newestPageSeq !== undefined) {
      const recoveryContext = await readChatHistoryRecoveryContext({
        messages: localMessages,
        hasOlder: (readSequence(localMessages[0]) ?? 1) > 1,
        hasNewer: direction === "older" || readPage.offset > 0,
        assistantErrorPending: projection.assistantErrorPending,
        createRecovery: (messages) => {
          const recovery = createChatHistoryRecoveryProjection({
            maxChars: effectiveMaxChars,
            subagentCoordination: options.readers.subagentCoordination,
          });
          recovery.append(messages);
          return recovery;
        },
        readScope,
        readers: options.readers,
        displaySource: readPage.displaySource,
        maxBytes: maxHistoryBytes,
        readOnly: options.readOnly,
        sessionStartedAt: entry?.sessionStartedAt,
      });
      if (recoveryContext.newer.length > 0 || recoveryContext.keepActivityFor) {
        projected = project(
          [...localMessages, ...recoveryContext.newer],
          recoveryContext.keepActivityFor,
        ).messages.filter((message) => (readSequence(message) ?? Infinity) <= newestPageSeq);
      }
    }
    if (compactionId) {
      // The span pages by offset inside the shadowed window, so it keeps its pagination.
      const pageOffset = readPage.offset;
      return {
        messages: await attachReplyMessages(projected),
        ...(projection.activity.length ? { activity: projection.activity } : {}),
        responseOffset: pageOffset,
        pagination: {
          offset: pageOffset,
          totalMessages: readPage.totalMessages,
          rawPageMessages: Math.min(
            max,
            Math.max(readPage.messages.length, readPage.totalMessages > pageOffset ? 1 : 0),
          ),
        },
      };
    }
    const cursorMessages = dropChatHistoryOverreadContextMessage(
      pageMessages,
      overreadContextMessage,
    );
    const oldestSeq = readSequence(cursorMessages[0]);
    return {
      messages: await attachReplyMessages(projected),
      ...(projection.activity.length ? { activity: projection.activity } : {}),
      ...(source
        ? {
            anchor: {
              sessionId,
              source,
              direction,
              hasOlder: direction === "newer" || (oldestSeq !== undefined && oldestSeq > 1),
              hasNewer: direction === "older" || readPage.offset > 0,
              oldestMessageId: readChatHistoryMessageId(cursorMessages[0]),
              newestMessageId: readChatHistoryMessageId(cursorMessages.at(-1)),
            },
          }
        : {}),
    };
  }

  const incrementalTail = await readIncrementalChatHistoryTail({
    entry,
    readScope,
    effectiveMaxChars,
    max,
    maxRows: offset === undefined ? max * 2 - 1 : max,
    toolResultMaxChars: params.toolResultMaxChars,
    includePluginSteering: params.includePluginSteering,
    includeCommentaryLineRanges: params.includeCommentaryLineRanges,
    maxBytes: maxHistoryBytes,
    isPageFull: (projection) =>
      isChatHistoryResponsePageByteLimited(projection, params, options.readMessageSequence),
    offset,
    ...options,
  });
  const { readPage } = incrementalTail;
  const currentOffset = incrementalTail.windowReset ? 0 : offset;
  const isOffsetPage = currentOffset !== undefined;
  const includeActiveLeaf = !isOffsetPage || currentOffset === 0;
  const activeLeafEntryId = includeActiveLeaf
    ? resolveChatHistoryActiveLeafEntryId(readPage)
    : null;
  const source = readPage.displaySource
    ? createTranscriptDisplaySource([readPage.displaySource])
    : undefined;
  const silentReply =
    params.includeSilentReply && activeLeafEntryId
      ? readChatHistorySilentReply(incrementalTail)
      : undefined;
  return {
    ...(incrementalTail.windowReset ? { windowReset: true } : {}),
    ...(includeActiveLeaf ? { activeLeafEntryId } : {}),
    ...(silentReply ? { silentReply } : {}),
    ...(includeActiveLeaf &&
    readPage.transcriptSource === "active" &&
    readPage.deltaCursor &&
    !incrementalTail.projection.assistantErrorPending
      ? { deltaCursor: readPage.deltaCursor }
      : {}),
    messages: await attachReplyMessages(incrementalTail.projected),
    ...(incrementalTail.projection.activity.length
      ? { activity: incrementalTail.projection.activity }
      : {}),
    ...(isOffsetPage ? { responseOffset: currentOffset } : {}),
    ...(source
      ? {
          anchor: {
            sessionId,
            source,
            hasOlder: incrementalTail.hasOlder,
            hasNewer: (currentOffset ?? 0) > 0,
            oldestMessageId: incrementalTail.oldestMessageId,
            newestMessageId: incrementalTail.newestMessageId,
          },
        }
      : {}),
    pagination: {
      offset: currentOffset ?? 0,
      totalMessages: readPage.totalMessages,
      rawPageMessages: incrementalTail.rawPageMessages,
    },
  };
}
