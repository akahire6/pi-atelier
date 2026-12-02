// Chat sessions: `createChatSessionFactory` is the entry point the VS Code layer composes.

import type {
  ChatSession,
  ChatSessionFactory,
  ChatSessionOptions,
  CreateChatSessionFactory,
  SessionDeps,
} from "../ports";
import { ChatSessionImpl } from "./chatSession";

export const createChatSessionFactory: CreateChatSessionFactory = (deps: SessionDeps): ChatSessionFactory => ({
  create(options: ChatSessionOptions): ChatSession {
    return new ChatSessionImpl(options, deps);
  },
});

export { ChatSessionImpl } from "./chatSession";
