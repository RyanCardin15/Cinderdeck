import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps every entry within Codex's per-entry cap with every optional tool", () => {
    const context = buildCodexAdditionalContext(
      { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
      { browser: true, device: true, excel: true },
    );
    NodeAssert.ok(context.t3_code_excel?.value.includes("cinderdeck_excel_edit"));

    for (const [key, entry] of Object.entries(context)) {
      // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
      const bytes = Buffer.byteLength(entry.value, "utf8");
      const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
      NodeAssert.ok(
        bytes <= limit,
        `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
      );
    }
  });

  it("mentions open workbooks only to threads that may use them", () => {
    for (const tools of [
      { browser: true, device: true },
      { browser: true, device: false, excel: false },
      { browser: false, device: false, excel: true, captain: true },
    ]) {
      const context = buildCodexAdditionalContext({ model: "custom-model" }, tools);
      NodeAssert.ok(!JSON.stringify(context).includes("cinderdeck_excel"));
    }
  });
});
