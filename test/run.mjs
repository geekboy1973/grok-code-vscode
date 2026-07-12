function extractEditPreviewJs(rawInput, content) {
  const result = {};
  const tryObj = (obj) => {
    if (!obj || typeof obj !== "object") return;
    const o = obj;
    for (const k of ["path", "file", "filePath", "uri", "file_path"]) {
      if (typeof o[k] === "string") {
        result.path = o[k];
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
    if (o.diff && typeof o.diff === "object") tryObj(o.diff);
  };
  tryObj(rawInput);
  tryObj(content);
  if (Array.isArray(content)) {
    for (const item of content) {
      tryObj(item);
      if (item && typeof item === "object") {
        const c = item.content;
        tryObj(c);
        if (c && typeof c === "object" && typeof c.text === "string" && !result.newText) {
          result.newText = c.text;
        }
      }
    }
  }
  return result;
}

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed++;
  } else {
    console.log("ok:", msg);
  }
}

const r1 = extractEditPreviewJs(
  { path: "src/app.ts", old_string: "a", new_string: "b" },
  undefined
);
assert(r1.path === "src/app.ts", "path");
assert(r1.oldText === "a", "oldText");
assert(r1.newText === "b", "newText");

const r2 = extractEditPreviewJs(undefined, [
  { content: { type: "text", text: "hello world" } },
]);
assert(r2.newText === "hello world", "nested content text");

if (failed) {
  console.error(failed, "failed");
  process.exit(1);
}
console.log("all passed");
