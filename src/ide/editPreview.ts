/** Pure helpers for extracting edit previews from ACP tool payloads. */

export function extractEditPreview(
  rawInput: unknown,
  content: unknown
): {
  path?: string;
  oldText?: string;
  newText?: string;
} {
  const result: { path?: string; oldText?: string; newText?: string } = {};

  const tryObj = (obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    const o = obj as Record<string, unknown>;
    const pathKeys = ["path", "file", "filePath", "uri", "file_path"];
    for (const k of pathKeys) {
      if (typeof o[k] === "string") {
        result.path = o[k] as string;
        break;
      }
    }
    if (typeof o.oldText === "string") result.oldText = o.oldText;
    if (typeof o.newText === "string") result.newText = o.newText;
    if (typeof o.old_string === "string") result.oldText = o.old_string;
    if (typeof o.new_string === "string") result.newText = o.new_string;
    if (typeof o.content === "string" && !result.newText) result.newText = o.content;
    if (typeof o.contents === "string" && !result.newText) result.newText = o.contents;
    if (typeof o.text === "string" && !result.newText) result.newText = o.text;
    if (o.diff && typeof o.diff === "object") {
      tryObj(o.diff);
    }
  };

  tryObj(rawInput);
  tryObj(content);

  if (Array.isArray(content)) {
    for (const item of content) {
      tryObj(item);
      if (item && typeof item === "object") {
        const c = (item as { content?: unknown }).content;
        tryObj(c);
        if (
          c &&
          typeof c === "object" &&
          typeof (c as { text?: string }).text === "string"
        ) {
          if (!result.newText) result.newText = (c as { text: string }).text;
        }
      }
    }
  }

  return result;
}
