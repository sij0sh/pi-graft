import {
  isRecord,
  MAX_PATHS_PER_ITEM,
  MAX_RECOVER_PATHS,
  MAX_RECOVER_QUERIES,
  MAX_REFS_PER_ITEM,
  MAX_TOPICS,
  type RecoverHints,
} from "./schema-types.ts";

export function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function cleanStringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const cleaned = cleanText(item, maxChars);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function cleanPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().replace(/^\.\//, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned.slice(0, 240));
    if (result.length >= MAX_PATHS_PER_ITEM) break;
  }
  return result;
}

export function cleanRefs(value: unknown): string[] {
  return cleanStringList(value, MAX_REFS_PER_ITEM, 64);
}

export function mergeRefs(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
  return cleanRefs([...(a ?? []), ...(b ?? [])]);
}

/** Normalizes optional `recover_hints`; `undefined` when absent or empty. */
export function cleanRecoverHints(value: unknown): RecoverHints | undefined {
  if (!isRecord(value)) return undefined;
  const hints: RecoverHints = {
    paths: cleanPaths(value.paths).slice(0, MAX_RECOVER_PATHS),
    topics: cleanStringList(
      Array.isArray(value.topics)
        ? value.topics.map((t) => (typeof t === "string" ? t.toLowerCase() : t))
        : value.topics,
      MAX_TOPICS,
      64,
    ),
    queries: cleanStringList(value.queries, MAX_RECOVER_QUERIES, 240),
  };
  return hints.paths.length + hints.topics.length + hints.queries.length > 0 ? hints : undefined;
}
