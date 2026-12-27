/**
 * 将 DeepSeek Harness (dsh) 的 `Message[]`（ContentBlock[] 结构）
 * 归一化为 memory_bridge `/v1/context/compact` 所需的标准 messages 数组。
 */

/**
 * 提取单个 DSH ContentBlock 数组里的文本与工具调用/工具结果。
 * @param {Array<Record<string, any>>} dshMessages
 * @returns {Array<Record<string, any>>}
 */
export function normalizeDshMessages(dshMessages = []) {
  const out = [];
  const toolNameById = new Map();

  for (let i = 0; i < dshMessages.length; i += 1) {
    const msg = dshMessages[i];
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "user").toLowerCase();
    const content = msg.content;

    if (typeof content === "string") {
      if (content.trim()) {
        out.push({ step_index: i, role, content: content.trim() });
      }
      continue;
    }

    if (!Array.isArray(content)) continue;

    const textParts = [];
    const toolCalls = [];
    const toolResults = [];

    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const btype = String(block.type || "");
      if (btype === "text" && typeof block.text === "string" && block.text.trim()) {
        textParts.push(block.text.trim());
      } else if (btype === "tool_use" || btype === "tool-call") {
        const name = String(block.name || "tool");
        const id = block.id ? String(block.id) : "";
        const args = block.input && typeof block.input === "object"
          ? block.input
          : (block.arguments && typeof block.arguments === "object" ? block.arguments : {});
        if (id) toolNameById.set(id, name);
        toolCalls.push({ name, args });
      } else if (btype === "tool_result" || btype === "tool-result") {
        const refId = block.tool_use_id || block.toolCallId || "";
        const name = String(block.name || toolNameById.get(String(refId)) || "tool");
        const isErr = Boolean(block.is_error || block.isError);
        const body = extractBlockText(block.content ?? block.output ?? block.result);
        toolResults.push({
          step_index: i,
          role: "tool",
          name,
          content: body,
          exit_code: isErr ? 1 : 0,
        });
      }
    }

    if (textParts.length > 0 || toolCalls.length > 0) {
      const entry = {
        step_index: i,
        role: role === "assistant" ? "assistant" : "user",
        content: textParts.join("\n"),
      };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      out.push(entry);
    }

    for (const tr of toolResults) {
      if (tr.content) out.push(tr);
    }
  }

  return out;
}

function extractBlockText(val) {
  if (val == null) return "";
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof item.text === "string") return item.text;
        return JSON.stringify(item);
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (typeof val === "object" && typeof val.text === "string") {
    return val.text.trim();
  }
  return JSON.stringify(val);
}
