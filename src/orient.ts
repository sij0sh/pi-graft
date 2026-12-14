import { isAbsolute, join, relative, resolve } from "node:path";
import { isBinaryFile } from "@retcon/core";
import { repoAliases } from "./git.ts";

/**
 * Orient/read path resolution for fork briefs: repo-relative candidates,
 * multi-repo alias stripping, binary rejection.
 */

/** Orient read slot candidate: an existing text file (retcon's extension + NUL-byte probe). */
export const isReadableOrientPath = (cwd: string, p: string): boolean =>
  Boolean(p) && !p.endsWith("/") && !isBinaryFile(join(cwd, p));

/**
 * Resolves a ledger/orient candidate path against `cwd`:
 * - strips `./`, relativizes absolute paths inside `cwd`, rejects `..` / external absolute paths
 * - if not directly readable, strips a leading `<repo-alias>/` prefix (multi-repo sessions)
 *   only when it matches this repo's aliases, dropping other-repo paths cleanly.
 */
export function resolveOrientPath(cwd: string, rawPath: string, aliases?: ReadonlySet<string>): string | undefined {
  let p = rawPath.trim().replace(/\\/g, "/");
  if (!p || p.endsWith("/")) return undefined;
  if (isAbsolute(p)) {
    const rel = relative(resolve(cwd), resolve(p)).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    p = rel;
  } else {
    p = p.replace(/^(?:\.\/)+/, "");
    if (!p || p.startsWith("..")) return undefined;
  }
  if (isReadableOrientPath(cwd, p)) return p;
  const slash = p.indexOf("/");
  if (slash > 0) {
    const first = p.slice(0, slash);
    const rest = p.slice(slash + 1);
    const repoNames = aliases ?? repoAliases(cwd);
    if (rest && repoNames.has(first) && isReadableOrientPath(cwd, rest)) return rest;
  }
  return undefined;
}
