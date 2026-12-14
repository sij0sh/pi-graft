import { MAX_PATHS_PER_ITEM, MAX_REFS_PER_ITEM } from "./schema-types.ts";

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
