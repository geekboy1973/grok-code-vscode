import { describe, expect, it } from "vitest";
import { extractEditPreview } from "../src/ide/editPreview";

describe("extractEditPreview", () => {
  it("reads path and new_string from search_replace style input", () => {
    const r = extractEditPreview(
      {
        path: "src/app.ts",
        old_string: "a",
        new_string: "b",
      },
      undefined
    );
    expect(r.path).toBe("src/app.ts");
    expect(r.oldText).toBe("a");
    expect(r.newText).toBe("b");
  });

  it("reads nested content text", () => {
    const r = extractEditPreview(undefined, [
      { content: { type: "text", text: "hello world" } },
    ]);
    expect(r.newText).toBe("hello world");
  });
});
