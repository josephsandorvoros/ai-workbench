import type { CanvasDocumentSummary } from "../api/compatClient";

export class CanvasCreationTracker {
  private readonly seen = new Set<string>();
  private initialized = false;

  remember(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    return true;
  }

  update(documents: CanvasDocumentSummary[], chatId: string): CanvasDocumentSummary[] {
    const created: CanvasDocumentSummary[] = [];
    for (const item of documents) {
      if (item.chat_id !== chatId || !this.remember(item.id)) continue;
      if (this.initialized && item.created_by_ai) created.push(item);
    }
    this.initialized = true;
    return created;
  }
}
