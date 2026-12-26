import { Metadata } from "./metadata";
import { ReadingEntry, normalizeUrl } from "./utils";

export interface CaptureLine {
  url: string;
  capturedAt: string;
  thoughts?: string;
  rating?: number;
  /** Used only when the page's own title or author can't be fetched. */
  title?: string;
  author?: string;
}

export function isValidCapture(value: unknown): value is CaptureLine {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.url === "string" && typeof v.capturedAt === "string";
}

/** Parse JSONL inbox content into valid captures, counting malformed lines. */
export function parseInbox(content: string): {
  captures: CaptureLine[];
  malformed: number;
} {
  const lines = content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let malformed = 0;
  const captures: CaptureLine[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (isValidCapture(parsed)) {
        captures.push(parsed);
      } else {
        malformed++;
      }
    } catch (e) {
      malformed++;
    }
  }
  return { captures, malformed };
}

/**
 * Trimmed text, or "" for anything that isn't a string. Inbox lines come from other
 * tools, and one odd value must not stop the whole sync.
 */
function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Build a schema-valid ReadingEntry from a capture + fetched metadata. */
export function buildEntry(cap: CaptureLine, meta: Metadata): ReadingEntry {
  const title = meta.title.trim();
  const hasPageTitle = title !== "Untitled" && !meta.titleIsFilename;
  const thoughts = asText(cap.thoughts);
  const entry: ReadingEntry = {
    url: cap.url,
    title: hasPageTitle ? title : asText(cap.title) || title,
    author: meta.author?.trim() || asText(cap.author) || null,
    publishedDate: meta.publishedDate ? meta.publishedDate.split("T")[0] : null,
    addedDate: cap.capturedAt.split("T")[0],
  };
  if (thoughts) entry.thoughts = thoughts;
  if (typeof cap.rating === "number") entry.rating = cap.rating;
  return entry;
}

/**
 * Merge enriched entries into existing readings: dedup by normalised URL,
 * then full re-sort by addedDate descending. Pure — does no IO.
 */
export function mergeEntries(
  existing: ReadingEntry[],
  enriched: ReadingEntry[],
): { merged: ReadingEntry[]; added: number; duplicates: number } {
  const merged = [...existing];
  const seen = new Set(merged.map((r) => normalizeUrl(r.url)));

  let added = 0;
  let duplicates = 0;
  for (const entry of enriched) {
    const key = normalizeUrl(entry.url);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    merged.push(entry);
    added++;
  }

  merged.sort(
    (a, b) => new Date(b.addedDate).getTime() - new Date(a.addedDate).getTime(),
  );

  return { merged, added, duplicates };
}
