export class UnknownResponseId extends Error {
  constructor(id: string) {
    super(`Unknown response id: ${id}`);
    this.name = "UnknownResponseId";
  }
}

export class ConversationStateConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationStateConflict";
  }
}

export class GatewayState {
  private readonly responseConversations = new Map<string, string>();

  remember(responseId: string, conversationId: string): void {
    this.responseConversations.set(responseId, conversationId);
  }

  resolve(conversationId?: string | null, previousResponseId?: string | null): string | null {
    if (!previousResponseId) {
      return conversationId ?? null;
    }
    const mapped = this.responseConversations.get(previousResponseId);
    if (!mapped) {
      throw new UnknownResponseId(previousResponseId);
    }
    if (conversationId && conversationId !== mapped) {
      throw new ConversationStateConflict(
        "conversation_id and previous_response_id refer to different conversations",
      );
    }
    return mapped;
  }

  expire(responseId: string): boolean {
    return this.responseConversations.delete(responseId);
  }

  clear(): void {
    this.responseConversations.clear();
  }

  get size(): number {
    return this.responseConversations.size;
  }
}
