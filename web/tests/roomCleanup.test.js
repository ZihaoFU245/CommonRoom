import assert from "node:assert/strict";
import test from "node:test";
import { isCleanupPreview } from "../src/api/roomCleanup.ts";

test("cleanup previews accept all-history cutoffs and reject invalid counts or tokens", () => {
  const preview = {
    preview: "signed-match",
    cutoff: 1700000000,
    messages: 3,
    attachments: 1,
  };
  assert.ok(isCleanupPreview(preview));
  assert.ok(isCleanupPreview({ ...preview, cutoff: null }));
  for (const patch of [
    { preview: "" },
    { messages: -1 },
    { attachments: 1.5 },
    { cutoff: "today" },
    { cutoff: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.equal(isCleanupPreview({ ...preview, ...patch }), false);
});
