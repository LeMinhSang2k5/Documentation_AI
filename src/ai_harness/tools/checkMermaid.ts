import zlib from "node:zlib";
import type { MermaidCheckResult } from "../harnessTypes.js";

const VALID_HEADERS = [
  /^sequenceDiagram\b/,
  /^flowchart\s+(TD|TB|BT|RL|LR)\b/,
  /^graph\s+(TD|TB|BT|RL|LR)\b/,
  /^classDiagram\b/,
  /^stateDiagram(-v2)?\b/,
  /^erDiagram\b/,
];

export function createMermaidLiveUrl(mermaidCode: string): string {
  const cleanCode = stripMarkdownFence(mermaidCode).trim();
  const payload = JSON.stringify({
    code: cleanCode,
    mermaid: JSON.stringify({ theme: "default" }),
    autoSync: true,
    updateDiagram: true,
    updateEditor: true,
  });
  const compressed = zlib.deflateSync(Buffer.from(payload, "utf-8"), { level: 9 });
  const base64Url = compressed
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `https://mermaid.live/edit#pako:${base64Url}`;
}

export function stripMarkdownFence(code: string): string {
  return code
    .replace(/\u00A0/g, " ")
    .trim()
    .replace(/^```(?:mermaid)?\s*\r?\n?/i, "")
    .replace(/\r?\n?```\s*$/i, "")
    .trim();
}

const FLOWCHART_HEADER_RE = /^(?:flowchart|graph)\s+(?:TD|TB|BT|RL|LR)\b/;
const FLOWCHART_STRUCTURAL_LINE_RE =
  /^(?:subgraph\b|end$|classDef\b|class\b|style\b|linkStyle\b|click\b|direction\b|%%)/;
const MERMAID_SPECIAL_LABEL_CHAR_RE = /[():/,<>&;{}\[\]"]/;
// Sau ID mới có thể là hình nút hoặc đầu cạnh, kể cả cạnh có nhãn như C -- yes --> D.
const FLOWCHART_NEXT_NODE_RE = /^[\w-]+\s*(?:[\[({]|<?(?:--|==|-\.)|~~~)/;
// Đọc trọn cạnh có nhãn chữ, gồm cả cạnh không mũi tên và cạnh kết thúc bằng o hoặc x.
const LABELED_EDGE_RE = /^(?:--(?![-ox>])[^;]*?-{2,}[-ox>]|==(?![=ox>])[^;]*?={2,}[=ox>]|-\.(?![.-])[^;]*?\.+-[ox>]?)/;

function quoteFlowchartLabelIfNeeded(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (!trimmed) return rawLabel;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed;
  }
  if (!MERMAID_SPECIAL_LABEL_CHAR_RE.test(trimmed)) {
    return rawLabel;
  }
  const safeInner = trimmed.replace(/"/g, "'");
  return `"${safeInner}"`;
}

const shapes = new Map([
  ["([", "])"], ["[(", ")]"], ["[[", "]]"], ["{{", "}}"],
  ["[", "]"], ["{", "}"], ["(", ")"],
]);

// Tìm dấu đóng ngoài chuỗi và ngoài cặp ngoặc lồng như fetch<T[]> hoặc save(x).
function labelEnd(line: string, start: number, close: string): number {
  let quoted = false;
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    if (quoted && line[i] === "\\") i++;
    else if (line[i] === '"') quoted = !quoted;
    else if (!quoted && line[i] === line[start - 1]) depth++;
    else if (!quoted && line[i] === close[0]) {
      if (depth === 0 && line.startsWith(close, i)) return i;
      if (depth) depth--;
    }
  }
  return -1;
}

function repairFlowchartLine(line: string): string {
  const trimmed = line.trim();
  if (/^end\s*;/.test(trimmed)) return line;
  if (!trimmed || FLOWCHART_STRUCTURAL_LINE_RE.test(trimmed)) {
    return line;
  }

  let out = "";
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i]!;

    // "end" trong nhãn không phải ID. Không bắt đầu một cạnh mới ở giữa "---" hay "===".
    if ((ch === "-" || ch === "=") && ch !== line[i - 1]) {
      const edge = LABELED_EDGE_RE.exec(line.slice(i))?.[0];
      if (edge) {
        out += edge;
        i += edge.length;
        continue;
      }
    }

    // Đọc nhãn kép và các nhãn sau ID số mà bộ quét định danh bên dưới bỏ qua.
    const pair = line.slice(i, i + 2);
    const open = shapes.has(pair) ? pair : ch;
    const close = shapes.get(open);
    if (close && i && /\w/.test(line[i - 1]!) && !["[/", "[\\", "(("].includes(pair)) {
      const start = i + open.length;
      const end = labelEnd(line, start, close);
      if (end < 0) return out + line.slice(i);
      out += open + quoteFlowchartLabelIfNeeded(line.slice(start, end)) + close;
      i = end + close.length;
      continue;
    }
    if (i && /[\])}]/.test(line[i - 1]!) && /\w/.test(ch)) {
      const rest = line.slice(i);
      // o--o và x--x là ký hiệu cạnh hợp lệ, không tách o/x thành nút riêng.
      if (!/^[ox](?:--|==|-\.)/.test(rest) && FLOWCHART_NEXT_NODE_RE.test(rest)) out += "\n  ";
    }

    // Giữ nguyên chuỗi trong ngoặc kép "..."
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < len) i += 2;
        else i += 1;
      }
      if (i < len) i += 1;
      out += line.slice(start, i);
      continue;
    }

    // Giữ nguyên nhãn cạnh |...| (bọc nháy nếu chứa ký tự đặc biệt dễ làm vỡ parser)
    if (ch === "|") {
      const closePipe = line.indexOf("|", i + 1);
      if (closePipe > i + 1) {
        const inner = line.slice(i + 1, closePipe);
        out += `|${quoteFlowchartLabelIfNeeded(inner)}|`;
        i = closePipe + 1;
        continue;
      }
    }

    // Đọc định danh node_id (chữ/số/_/-) và kiểm tra nhãn đi kèm ngay sau nó
    if (/[A-Za-z_]/.test(ch)) {
      const idStart = i;
      while (i < len && /[A-Za-z0-9_-]/.test(line[i]!)) {
        if (line.startsWith("--", i)) break;
        i += 1;
      }
      let ident = line.slice(idStart, i);
      if (ident === "end" && /[.:/]/.test(line[idStart - 1] ?? "")) {
        out += ident;
        continue;
      }

      // Đổi từ khóa cấm `end` dùng làm node_id sang `endNode` (tránh mermaid.parse hiểu nhầm đóng subgraph)
      if (ident === "end") {
        ident = "endNode";
      }

      const nextCh = i < len ? line[i] : "";
      const nextTwo = i + 1 < len ? line.slice(i, i + 2) : "";
      if (nextCh === "[" && /^\[[^[\]]+\[/.test(line.slice(i))) {
        out += ident; // Để labelEnd đọc trọn nhãn có ngoặc lồng ở vòng kế.
        continue;
      }

      // Nhãn hình chữ nhật đơn: id[...] (bỏ qua [[...]], [(...)], [/.../], [\...\])
      if (
        nextCh === "[" &&
        nextTwo !== "[[" &&
        nextTwo !== "[(" &&
        nextTwo !== "[/" &&
        nextTwo !== "[\\"
      ) {
        let j = i + 1;
        let inQuotes = false;
        while (j < len) {
          if (line[j] === '"') inQuotes = !inQuotes;
          else if (!inQuotes && line[j] === "]") break;
          j += 1;
        }
        if (j < len && line[j] === "]") {
          const inner = line.slice(i + 1, j);
          out += `${ident}[${quoteFlowchartLabelIfNeeded(inner)}]`;
          i = j + 1;
          continue;
        }
      }

      // Nhãn hình thoi điều kiện đơn: id{...} (bỏ qua {{...}})
      if (nextCh === "{" && nextTwo !== "{{") {
        let j = i + 1;
        let inQuotes = false;
        while (j < len) {
          if (line[j] === '"') inQuotes = !inQuotes;
          else if (!inQuotes && line[j] === "}") break;
          j += 1;
        }
        if (j < len && line[j] === "}") {
          const inner = line.slice(i + 1, j);
          out += `${ident}{${quoteFlowchartLabelIfNeeded(inner)}}`;
          i = j + 1;
          continue;
        }
      }

      // Nhãn bo tròn đơn chứa ngoặc lồng nhau: id(foo(x)) -> id("foo(x)") (bỏ qua ((...)), ([...]))
      if (nextCh === "(" && nextTwo !== "((" && nextTwo !== "([") {
        let depth = 1;
        let j = i + 1;
        let inQuotes = false;
        while (j < len && depth > 0) {
          if (line[j] === '"') inQuotes = !inQuotes;
          else if (!inQuotes && line[j] === "(") depth += 1;
          else if (!inQuotes && line[j] === ")") depth -= 1;
          if (depth > 0) j += 1;
        }
        if (depth === 0 && j < len && line[j] === ")") {
          const inner = line.slice(i + 1, j);
          out += `${ident}(${quoteFlowchartLabelIfNeeded(inner)})`;
          i = j + 1;
          continue;
        }
      }

      out += ident;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Tự động sửa các lỗi cú pháp Mermaid phổ biến do LLM sinh ra TRƯỚC khi phải retry tốn token:
 * - Gỡ dấu rào Markdown ```mermaid ... ``` và NBSP.
 * - Với `flowchart`/`graph`: tự bọc nháy kép `"..."` quanh nhãn nút/cạnh chứa `()`, `:`, `/`, `,`, `<`, `>`, `&`, `;`.
 * - Đổi từ khóa cấm `end` dùng làm `node_id` thành `endNode`.
 * Lưu ý: KHÔNG tự đoán/sửa mũi tên sai cấu trúc (như `->`) để giữ nguyên khả năng phát hiện lỗi thật của parser.
 */
export function autoFixMermaidSyntax(mermaidCode: string): string {
  const cleaned = stripMarkdownFence(mermaidCode);
  if (!cleaned) return "";

  const lines = cleaned.split(/\r?\n/);
  const firstNonEmptyIdx = lines.findIndex((l) => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith("%%");
  });
  if (firstNonEmptyIdx === -1) return cleaned;

  const header = lines[firstNonEmptyIdx]!.trim();
  if (!FLOWCHART_HEADER_RE.test(header)) {
    return cleaned;
  }

  // Nếu endNode đã là một nút khác, dành riêng tên này trong lúc đổi ID end.
  if (/\bendNode\b/.test(cleaned) && /\bend\b/.test(cleaned)) {
    let n = 1;
    while (cleaned.includes("endNode_" + n)) n++;
    const spare = "endNode_" + n;
    const fixed = autoFixMermaidSyntax(cleaned.replace(/\bendNode\b/g, spare));
    return fixed.replace(new RegExp(`\\b(endNode|${spare})\\b`, "g"), id => id === spare ? "endNode" : spare);
  }

  const used = new Set(cleaned.match(/\bsub_\d+\b/g));
  const implicit = /\bsubGraph\d+\b/.test(cleaned);
  let next = 1;
  lines.forEach((line, i) => {
    const group = /^(\s*subgraph\s+)(?:([^\s[]+)\s*\[([^\n]*)\]|([^\n;]+?))\s*(;?)$/.exec(line);
    if (!group) return;
    const title = (group[3] ?? group[4]!).trim();
    if (!/[():]/.test(title) || title.includes('"')) return;
    // Giữ ID tường minh hoặc ID ngầm mà các cạnh khác đang tham chiếu.
    while (used.has("sub_" + next)) next++;
    const id = group[2] ?? (!/[\s()]/.test(title) ? title : implicit ? "" : "sub_" + next++);
    const label = quoteFlowchartLabelIfNeeded(title);
    lines[i] = group[1] + (id ? id + " [" + label + "]" : label) + group[5];
  });

  return lines
    .map((line, idx) => (idx <= firstNonEmptyIdx ? line : repairFlowchartLine(line)))
    .join("\n");
}

export function kiem_tra_cu_phap_so_do(mermaidCode: string | null | undefined): MermaidCheckResult {
  const errors: string[] = [];
  const rawTrimmed = (mermaidCode ?? "").trim();
  const liveUrl = createMermaidLiveUrl(rawTrimmed || 'flowchart TD\n  Empty["Trống"]');

  if (!rawTrimmed) {
    return {
      valid: false,
      errors: ["Mã sơ đồ Mermaid đang để trống."],
      mermaidLiveUrl: liveUrl,
    };
  }

  if (/^```/m.test(rawTrimmed)) {
    errors.push(
      "Mã Mermaid không được chứa dấu rào Markdown ```mermaid ... ``` bên trong chuỗi dữ liệu."
    );
  }

  const cleaned = stripMarkdownFence(rawTrimmed);
  const rawLines = cleaned.split(/\r?\n/);
  const nonEmptyLines = rawLines
    .map((text, idx) => ({ text: text.trim(), lineNo: idx + 1 }))
    .filter((item) => item.text.length > 0 && !item.text.startsWith("%%"));

  const firstLine = nonEmptyLines[0];
  if (!firstLine) {
    return {
      valid: false,
      errors: ["Sơ đồ không có nội dung hợp lệ."],
      mermaidLiveUrl: liveUrl,
    };
  }

  const headerLine = firstLine.text;
  const matchedHeader = VALID_HEADERS.find((rx) => rx.test(headerLine));
  if (!matchedHeader) {
    errors.push(
      `Dòng ${firstLine.lineNo}: Khai báo loại sơ đồ không hợp lệ ("${headerLine}"). Phải bắt đầu bằng "sequenceDiagram" hoặc "flowchart TD" / "flowchart LR".`
    );
    return {
      valid: false,
      errors,
      mermaidLiveUrl: liveUrl,
    };
  }

  const diagramType = headerLine.split(/\s+/)[0] ?? "flowchart";

  if (nonEmptyLines.length < 2) {
    errors.push("Sơ đồ chỉ có dòng tiêu đề, chưa có bất kỳ nút hoặc luồng kết nối nào.");
  }

  if (diagramType === "flowchart" || diagramType === "graph") {
    validateFlowchartLines(nonEmptyLines.slice(1), errors);
  } else if (diagramType === "sequenceDiagram") {
    validateSequenceLines(nonEmptyLines.slice(1), errors);
  } else {
    validateGenericQuotes(nonEmptyLines.slice(1), errors);
  }

  return {
    valid: errors.length === 0,
    diagramType,
    errors,
    mermaidLiveUrl: liveUrl,
  };
}

interface HeadlessMermaidParser {
  initialize(config: { startOnLoad?: boolean; securityLevel?: string }): void;
  parse(text: string): Promise<unknown>;
}

let cachedMermaidParserPromise: Promise<HeadlessMermaidParser> | null = null;

async function ensureHeadlessMermaidParser(): Promise<HeadlessMermaidParser> {
  if (!cachedMermaidParserPromise) {
    cachedMermaidParserPromise = (async () => {
      // Trong Node.js khong co DOM, mermaid.parse() cho flowchart/classDiagram van goi
      // DOMPurify.sanitize / addHook; shim toi thieu nay chi dung cho parse cu phap tinh.
      const dompurifyPkg = "dompurify";
      const dompurifyMod = (await import(dompurifyPkg)) as {
        default?: Record<string, unknown>;
      };
      const dompurify = dompurifyMod.default;
      if (dompurify && typeof dompurify.sanitize !== "function") {
        dompurify.sanitize = (input: unknown) => String(input ?? "");
        dompurify.addHook = () => {};
        dompurify.removeHook = () => {};
      }

      const mermaidMod = (await import("mermaid")) as unknown as {
        default: HeadlessMermaidParser;
      };
      const parser = mermaidMod.default;
      parser.initialize({ startOnLoad: false, securityLevel: "strict" });
      return parser;
    })();
  }
  return cachedMermaidParserPromise;
}

function formatMermaidParseError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const concise = lines.slice(0, 2).join(" | ").trim();
  return concise.length > 240 ? `${concise.slice(0, 237)}...` : concise || "Lỗi cú pháp không xác định";
}

/**
 * Kiểm tra cú pháp Mermaid chuẩn xác bằng cách kết hợp luật tĩnh tiếng Việt
 * với parser chính thức của thư viện `mermaid` (`mermaid.parse`).
 */
export async function kiem_tra_cu_phap_so_do_chuan(
  mermaidCode: string | null | undefined
): Promise<MermaidCheckResult> {
  const staticCheck = kiem_tra_cu_phap_so_do(mermaidCode);
  const rawTrimmed = (mermaidCode ?? "").trim();
  if (!rawTrimmed) {
    return staticCheck;
  }

  const errors = [...staticCheck.errors];
  const cleaned = stripMarkdownFence(rawTrimmed);

  try {
    const parser = await ensureHeadlessMermaidParser();
    await parser.parse(cleaned);
  } catch (err) {
    const conciseMsg = formatMermaidParseError(err);
    const parserError = `Lỗi cú pháp từ thư viện Mermaid parser: ${conciseMsg}`;
    if (!errors.includes(parserError)) {
      errors.push(parserError);
    }
  }

  return {
    valid: errors.length === 0,
    diagramType: staticCheck.diagramType,
    errors,
    mermaidLiveUrl: staticCheck.mermaidLiveUrl,
  };
}

function validateFlowchartLines(
  lines: Array<{ text: string; lineNo: number }>,
  errors: string[]
): void {
  let subgraphDepth = 0;

  for (const { text, lineNo } of lines) {
    const quoteCount = (text.match(/"/g) ?? []).length;
    if (quoteCount % 2 !== 0) {
      errors.push(`Dòng ${lineNo}: Thiếu dấu đóng ngoặc kép (") trong câu lệnh "${text}".`);
      continue;
    }

    if (/^subgraph\b/.test(text)) {
      subgraphDepth += 1;
      const subLabel = text.replace(/^subgraph\s+/, "");
      if (/[()]/.test(subLabel) && !subLabel.includes('"')) {
        errors.push(
          `Dòng ${lineNo}: Tiêu đề subgraph chứa dấu ngoặc tròn () nhưng chưa bọc trong ngoặc kép "..." ("${text}").`
        );
      }
      continue;
    }

    if (/^end\s*;?$/.test(text)) {
      if (subgraphDepth === 0) {
        errors.push(`Dòng ${lineNo}: Từ khóa "end" dư thừa (không có subgraph mở tương ứng).`);
      } else {
        subgraphDepth -= 1;
      }
      continue;
    }

    if (/^(style|classDef|class|click|linkStyle|direction)\b/.test(text)) {
      continue;
    }

    const strippedQuotes = text.replace(/"[^"]*"/g, '""');
    if (/--+>\s*[A-Za-z0-9_]+\s*:\s*\S+/.test(strippedQuotes)) {
      errors.push(
        `Dòng ${lineNo}: Flowchart không hỗ trợ cú pháp "A --> B: nhãn". Hãy đổi thành 'A -->|"nhãn"| B'.`
      );
    }

    if (/--\s+[^"\r\n]*[()][^"\r\n]*--+>/.test(strippedQuotes)) {
      errors.push(
        `Dòng ${lineNo}: Nhãn trên mũi tên "-- ... -->" chứa dấu ngoặc tròn () nhưng chưa bọc trong dấu ngoặc kép (ví dụ đúng: A -- "Sai (Not OK)" --> B).`
      );
    }

    if (/->>|-->>/.test(strippedQuotes)) {
      errors.push(
        `Dòng ${lineNo}: Mũi tên "->>" là của sequenceDiagram, trong flowchart phải dùng "-->" hoặc "-.->".`
      );
    }

    const squareBracketMatches = strippedQuotes.matchAll(/\[\[([^\]]*)\]\]|\[\((.*?)\)\]|\[([^\]]*)\]/g);
    for (const match of squareBracketMatches) {
      const inner = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (inner.startsWith('"') && inner.endsWith('"')) continue;
      if (/[(){}[\]]/.test(inner)) {
        errors.push(
          `Dòng ${lineNo}: Nhãn [${inner}] chứa ký tự đặc biệt ()/{} nhưng không bọc trong dấu ngoặc kép. Hãy sửa thành ["${inner.replace(/"/g, "'")}"].`
        );
      }
    }

    if (!areBracketsBalanced(strippedQuotes)) {
      errors.push(
        `Dòng ${lineNo}: Cặp dấu ngoặc [], () hoặc {} bị lệch/chưa đóng hết trong "${text}".`
      );
    }
  }

  if (subgraphDepth > 0) {
    errors.push(`Thiếu ${subgraphDepth} từ khóa "end" để đóng khối subgraph.`);
  }
}

function validateSequenceLines(
  lines: Array<{ text: string; lineNo: number }>,
  errors: string[]
): void {
  let blockDepth = 0;
  const blockOpeners = /^(loop|alt|opt|par|critical|rect|box)\b/;
  const validDirectives =
    /^(participant|actor|activate|deactivate|Note|else|and|option|break|autonumber|title)\b/i;
  const messageArrow =
    /^[A-Za-z0-9_."-]+\s*(?:->>|-->>|->|-->|-x|--x|-\)|--\)|<<->>|<<-->>)\+?-?\s*[A-Za-z0-9_."-]+\s*:\s*.+$/;
  const missingColonArrow =
    /^[A-Za-z0-9_."-]+\s*(?:->>|-->>|->|-->|-x|--x)\s*[A-Za-z0-9_."-]+\s*$/;

  for (const { text, lineNo } of lines) {
    const quoteCount = (text.match(/"/g) ?? []).length;
    if (quoteCount % 2 !== 0) {
      errors.push(`Dòng ${lineNo}: Thiếu dấu đóng ngoặc kép (") trong "${text}".`);
      continue;
    }

    if (blockOpeners.test(text)) {
      blockDepth += 1;
      continue;
    }

    if (text === "end") {
      if (blockDepth === 0) {
        errors.push(`Dòng ${lineNo}: Từ khóa "end" dư thừa trong sequenceDiagram.`);
      } else {
        blockDepth -= 1;
      }
      continue;
    }

    if (validDirectives.test(text)) {
      if (/^(participant|actor)\b/.test(text) && /[()]/.test(text) && !text.includes('"')) {
        errors.push(
          `Dòng ${lineNo}: Khai báo participant chứa dấu () nhưng chưa bọc ngoặc kép: "${text}".`
        );
      }
      continue;
    }

    if (missingColonArrow.test(text)) {
      errors.push(
        `Dòng ${lineNo}: Thông điệp trong sequenceDiagram thiếu dấu hai chấm và nội dung mô tả (ví dụ đúng: "A->>B: Gọi hàm").`
      );
      continue;
    }

    if (!messageArrow.test(text)) {
      errors.push(`Dòng ${lineNo}: Cú pháp câu lệnh sequenceDiagram không hợp lệ: "${text}".`);
    }
  }

  if (blockDepth > 0) {
    errors.push(`Thiếu ${blockDepth} từ khóa "end" để đóng khối loop/alt/opt trong sequenceDiagram.`);
  }
}

function validateGenericQuotes(
  lines: Array<{ text: string; lineNo: number }>,
  errors: string[]
): void {
  for (const { text, lineNo } of lines) {
    const quoteCount = (text.match(/"/g) ?? []).length;
    if (quoteCount % 2 !== 0) {
      errors.push(`Dòng ${lineNo}: Thiếu dấu đóng ngoặc kép (") trong "${text}".`);
    }
  }
}

function areBracketsBalanced(input: string): boolean {
  const sanitized = input.replace(/<--+|--+>|\.-+>|==+>/g, " ");
  const stack: string[] = [];
  const pairs: Record<string, string> = { "]": "[", ")": "(", "}": "{" };

  for (const ch of sanitized) {
    if (ch === "[" || ch === "(" || ch === "{") {
      stack.push(ch);
    } else if (ch === "]" || ch === ")" || ch === "}") {
      if (stack.pop() !== pairs[ch]) return false;
    }
  }
  return stack.length === 0;
}
