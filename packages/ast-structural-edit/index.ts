import type { ExtensionAPI } from "./lib/host-helpers.js";
import astEditTool from "./ast-edit.js";
import astGrepTool from "./ast-grep.js";
import resolveTool from "./resolve.js";

export default function astStructuralEdit(pi: ExtensionAPI): void {
  astGrepTool(pi);
  astEditTool(pi);
  resolveTool(pi);
}
