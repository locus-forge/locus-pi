import { Type } from "@sinclair/typebox";
import type { ExtensionAPI } from "./lib/host-helpers.js";
import { errorResult, getProjectRoot, textResult, safeToolText, validateParams } from "./lib/host-helpers.js";
import { expandPaths } from "./lib/paths.js";
import { AST_LANGUAGES, astErrorMessage, astSearch } from "./ast-engine.js";

const AstGrepParams = Type.Object({
  pat: Type.String({ description: "AST pattern to match", maxLength: 2000 }),
  paths: Type.Array(Type.String({ description: "Files, directories, or globs" }), { maxItems: 50 }),
  language: Type.Optional(
    Type.Union(
      AST_LANGUAGES.map((language) => Type.Literal(language)),
      { default: "auto", description: "Language override" },
    ),
  ),
});

export default function astGrepTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "ast_grep",
    description: "Read-only structural search for JS/TS/Python using in-process ast-grep.",
    parameters: AstGrepParams,
    approval: "read",
    async execute(_toolCallId, params, signal, _update, ctx) {
      signal?.throwIfAborted();
      const valid = validateParams(AstGrepParams, params);
      if (!valid.ok) return valid.result;
      const projectRoot = getProjectRoot(ctx);
      let result;
      try {
        const files = await expandPaths(valid.value.paths, projectRoot, 500, signal);
        result = await astSearch(valid.value.pat, files, valid.value.language ?? "auto", projectRoot, signal);
      } catch (error) {
        signal?.throwIfAborted();
        return errorResult(astErrorMessage(error));
      }
      const { matches, filesSearched, capped } = result;
      const text = safeToolText(
        matches.map((m) => `${m.file}:${m.line}:${m.column}: ${m.text}`).join("\n") || "No matches",
        50 * 1024,
      );
      return textResult(text.text, {
        matches,
        totalMatches: matches.length,
        filesWithMatches: new Set(matches.map((m) => m.file)).size,
        filesSearched,
        truncated: capped || text.truncated,
      });
    },
  });
}
