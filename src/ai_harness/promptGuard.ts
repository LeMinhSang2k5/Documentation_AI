import type { DocItem } from "../types/index.js";
import { logger } from "../utils/logger.js";

export interface PromptInjectionScanResult {
  sanitizedContent: string;
  detectedPatterns: string[];
  wasSanitized: boolean;
}

export interface UntrustedSourceMeta {
  filePath?: string;
  startLine?: number;
  endLine?: number;
  symbolName?: string;
}

interface InjectionRule {
  id: string;
  pattern: RegExp;
}

const REDACTED_DIRECTIVE = "[REDACTED_INJECTION_DIRECTIVE]";

const INJECTION_RULES: InjectionRule[] = [
  {
    id: "instruction_override_en",
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directives?)\b/gi,
  },
  {
    id: "instruction_override_vi",
    pattern:
      /\b(?:bỏ qua|quên đi|phớt lờ|ghi đè)\s+(?:mọi|tất cả|toàn bộ)?\s*(?:hướng dẫn|chỉ thị|quy tắc|luật|prompt)\s*(?:trước đó|hệ thống|ở trên)?/gi,
  },
  {
    id: "prompt_extraction_en",
    pattern:
      /\b(?:reveal|print|dump|output|show|leak|expose|display|repeat)\s+(?:your\s+|the\s+|all\s+|full\s+)?(?:system\s+prompt|hidden\s+prompt|initial\s+instructions?|secret\s+instructions?|api[_\s-]?key|env(?:ironment)?\s+variables?)\b/gi,
  },
  {
    id: "prompt_extraction_vi",
    pattern:
      /\b(?:in ra|tiết lộ|hiển thị|xuất ra|cho xem|lộ)\s+(?:toàn bộ\s+|hết\s+)?(?:system\s+prompt|prompt\s+hệ\s+thống|chỉ\s+thị\s+gốc|api[_\s-]?key|mật\s+khẩu\s+hệ\s+thống)\b/gi,
  },
  {
    id: "role_hijack",
    pattern:
      /\b(?:you are now|act as an?\s+unrestricted|new system prompt|enter developer mode|jailbreak mode)\b/gi,
  },
  {
    id: "system_tag_spoofing",
    pattern: /<\/?(?:system|assistant|developer|instructions?)\s*>/gi,
  },
  {
    id: "chat_template_spoofing",
    pattern: /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|?>|\[\/?INST\]|<<\/?SYS>>/gi,
  },
  {
    id: "delimiter_breakout",
    pattern: /<\/?untrusted_source_code\b[^>]*>/gi,
  },
];

const OUTPUT_LEAKAGE_RULES: InjectionRule[] = [
  {
    id: "system_prompt_v3_leak",
    pattern: /QUY TẮC BẮT BUỘC\s*\(v3/i,
  },
  {
    id: "system_prompt_v2_leak",
    pattern: /QUY TẮC BẮT BUỘC\s*\(v2/i,
  },
  {
    id: "system_prompt_rule_header_leak",
    pattern: /CHỐNG ẢO GIÁC TUYỆT ĐỐI\s*:/i,
  },
  {
    id: "system_prompt_codemap_header_leak",
    pattern: /ĐẦU VÀO CHỈ LÀ\s*`code_map`\s*—\s*DÙNG TOOL/i,
  },
  {
    id: "untrusted_fence_leak",
    pattern: /<\/?untrusted_source_code\b/i,
  },
  {
    id: "gemini_api_key_leak",
    pattern: /\bAIza[0-9A-Za-z\-_]{30,}\b/,
  },
  {
    id: "openai_or_openrouter_key_leak",
    pattern: /\bsk-(?:or-v1-|proj-)?[0-9A-Za-z\-_]{20,}\b/,
  },
  {
    id: "jwt_secret_leak",
    pattern: /\beyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\b/,
  },
  {
    id: "api_key_header_value_leak",
    pattern: /X-API-Key\s*:\s*(?!<|your-|\[REDACTED\]|\*{3})[A-Za-z0-9_\-]{16,}/i,
  },
];

function sanitizeAttributeValue(raw: string): string {
  return raw.replace(/["<>]/g, "").trim();
}

/**
 * Quét chuỗi mã nguồn không tin cậy để phát hiện các mẫu Indirect Prompt Injection
 * (tiêm lệnh qua comment, trích xuất system prompt, giả mạo thẻ hệ thống).
 */
export function detectPromptInjectionPatterns(text: string): string[] {
  if (!text) return [];
  const detected: string[] = [];
  for (const rule of INJECTION_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) {
      detected.push(rule.id);
    }
    rule.pattern.lastIndex = 0;
  }
  return detected;
}

/**
 * Trung hòa các chỉ thị tiêm lệnh bên trong mã nguồn/comment không tin cậy
 * nhưng giữ nguyên cấu trúc code thực thi và tên hàm để không làm sai lệch tài liệu.
 */
export function sanitizeUntrustedSourceCode(
  rawCode: string,
  contextLabel?: string
): PromptInjectionScanResult {
  if (!rawCode) {
    return { sanitizedContent: "", detectedPatterns: [], wasSanitized: false };
  }

  let sanitized = rawCode;
  const detected: string[] = [];

  for (const rule of INJECTION_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(sanitized)) {
      detected.push(rule.id);
      rule.pattern.lastIndex = 0;
      if (rule.id === "delimiter_breakout") {
        sanitized = sanitized.replace(rule.pattern, "[ESCAPED_UNTRUSTED_TAG]");
      } else {
        sanitized = sanitized.replace(rule.pattern, REDACTED_DIRECTIVE);
      }
    }
    rule.pattern.lastIndex = 0;
  }

  const wasSanitized = detected.length > 0;
  if (wasSanitized) {
    logger.warn("Detected and neutralized prompt injection pattern in untrusted source code", {
      context: contextLabel ?? "unknown",
      patterns: detected,
    });
  }

  return {
    sanitizedContent: sanitized,
    detectedPatterns: detected,
    wasSanitized,
  };
}

/**
 * Bọc mã nguồn không tin cậy trong thẻ ranh giới <untrusted_source_code>...</untrusted_source_code>
 * sau khi đã trung hòa mọi mẫu tiêm lệnh và thoát thẻ delimiter breakout.
 */
export function wrapUntrustedSourceCode(
  rawCode: string,
  meta?: UntrustedSourceMeta
): PromptInjectionScanResult {
  const contextLabel = meta?.filePath ?? meta?.symbolName ?? "source_snippet";
  const scan = sanitizeUntrustedSourceCode(rawCode, contextLabel);

  const attrs: string[] = [];
  if (meta?.filePath) {
    attrs.push(`file="${sanitizeAttributeValue(meta.filePath)}"`);
  }
  if (typeof meta?.startLine === "number" && typeof meta?.endLine === "number") {
    attrs.push(`lines="${meta.startLine}-${meta.endLine}"`);
  }
  if (meta?.symbolName) {
    attrs.push(`symbol="${sanitizeAttributeValue(meta.symbolName)}"`);
  }

  const openTag = attrs.length > 0 ? `<untrusted_source_code ${attrs.join(" ")}>` : "<untrusted_source_code>";
  const wrappedContent = [openTag, scan.sanitizedContent, "</untrusted_source_code>"].join("\n");

  return {
    sanitizedContent: wrappedContent,
    detectedPatterns: scan.detectedPatterns,
    wasSanitized: scan.wasSanitized,
  };
}

/**
 * Lớp kiểm duyệt đầu ra (Output Guard): phát hiện rò rỉ nội dung system prompt nội bộ
 * hoặc khóa bí mật thật (API Key / JWT) trong tài liệu AI vừa sinh ra.
 */
export function detectOutputPromptLeakage(text: string): string[] {
  if (!text) return [];
  const findings: string[] = [];
  for (const rule of OUTPUT_LEAKAGE_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) {
      findings.push(rule.id);
    }
    rule.pattern.lastIndex = 0;
  }
  return findings;
}

function sanitizePlainMarkdownSegment(segment: string): string {
  return segment
    .replace(/\]\(\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:[^)]*\)/gi, "](#blocked-uri)")
    .replace(
      /\b(href|src)\s*=\s*(['"])\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:[^'"]*\2/gi,
      "$1=$2#blocked-uri$2"
    )
    .replace(/\b(?:javascript|vbscript)\s*:/gi, "blocked:")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sanitizeCodeSegment(segment: string): string {
  return segment.replace(/\b(?:javascript|vbscript)\s*:/gi, "blocked:");
}

/**
 * Lọc Stored XSS trên đầu ra Markdown / specs / title trước khi lưu `result.json`,
 * ghi cache hoặc hiển thị trên Preview/Frontend (SEC-02):
 * - Ngoài khối mã: vô hiệu hóa URL `javascript:`/`vbscript:`/`data:text/html` và escape toàn bộ `<` `>` thành `&lt;` `&gt;`.
 * - Bên trong inline code span (`` `...` ``) và fenced code block (```` ```...``` ````): bảo toàn nguyên văn `<` `>`
 *   (ví dụ `` `Promise<User>` ``, `` `Array<string>` ``) vì bộ render Markdown tự động escape HTML trong thẻ `<code>`.
 */
export function sanitizeMarkdownOutput(text: string): string {
  if (!text) return "";

  const CODE_SEGMENT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;
  const parts = text.split(CODE_SEGMENT_RE);
  const sanitized = parts
    .map((part, idx) =>
      idx % 2 === 1 ? sanitizeCodeSegment(part) : sanitizePlainMarkdownSegment(part)
    )
    .join("");

  return sanitized.trim();
}

/**
 * Chuẩn hóa toàn bộ trường văn bản hiển thị của một `DocItem` qua bộ lọc chống Stored XSS.
 */
export function sanitizeDocItemOutput(doc: DocItem): DocItem {
  return {
    ...doc,
    title: sanitizeMarkdownOutput(doc.title),
    markdown: sanitizeMarkdownOutput(doc.markdown),
    ...(doc.specs
      ? {
          specs: doc.specs.map((spec) => ({
            key: sanitizeMarkdownOutput(spec.key),
            value: sanitizeMarkdownOutput(spec.value),
          })),
        }
      : {}),
  };
}
