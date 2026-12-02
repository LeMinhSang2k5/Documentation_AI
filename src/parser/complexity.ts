import type { Node } from "web-tree-sitter";
import type { ParsedFunction } from "../types/index.js";

/**
 * Các loại nút AST đại diện cho định nghĩa hàm lồng nhau trên nhiều ngữ pháp Tree-sitter.
 * Khi tính độ phức tạp cho hàm cha, KHÔNG duyệt sâu vào bên trong hàm con/callback
 * để tránh đếm trùng nhánh rẽ của hàm con vào hàm cha.
 */
const FUNCTION_BOUNDARY_NODE_TYPES = new Set([
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "generator_function",
  "generator_function_declaration",
  "function_definition", // Python / C / C++
  "lambda", // Python
  "method_declaration", // Java / C# / Go / PHP
  "constructor_declaration", // Java / C#
  "local_function_statement", // C#
  "lambda_expression", // Java / C# / C++
  "anonymous_method_expression", // C#
  "func_literal", // Go
  "function_item", // Rust
  "closure_expression", // Rust
  "method", // Ruby
  "singleton_method", // Ruby
  "anonymous_function_creation_expression", // PHP
]);

/**
 * Các loại nút điểm rẽ nhánh phổ quát trên cây AST của 13 ngôn ngữ Tree-sitter
 * (TypeScript/JS, Python, C#, Java, Go, Rust, PHP, Ruby, C/C++).
 * Mỗi nút rẽ nhánh cộng +1 vào độ phức tạp McCabe Cyclomatic Complexity (gốc = 1).
 */
const DECISION_NODE_TYPES = new Set([
  // Câu lệnh điều kiện (if / elif / ternary)
  "if_statement",
  "elif_clause",
  "elsif",
  "if_expression",
  "conditional_expression",
  "ternary_expression",
  "conditional_operator",
  // Các nhánh switch / match (nhánh default được loại trừ riêng bên dưới)
  "switch_case",
  "case_clause",
  "case_pattern",
  "match_arm",
  "expression_case",
  "type_case",
  "communication_case",
  "switch_expression_arm",
  "when",
  // Các vòng lặp (for / while / do-while / foreach)
  "for_statement",
  "for_in_statement",
  "for_of_statement",
  "enhanced_for_statement",
  "foreach_statement",
  "while_statement",
  "do_statement",
  "do_while_statement",
  "loop_expression",
  "until",
  // Bắt ngoại lệ (catch / except / rescue)
  "catch_clause",
  "except_clause",
  "rescue",
  // Bộ lọc điều kiện trong comprehension (Python)
  "if_clause",
]);

const LOGICAL_EXPRESSION_TYPES = new Set([
  "binary_expression",
  "logical_expression",
  "boolean_operator",
  "binary_operator",
]);

const LOGICAL_BRANCH_OPERATORS = new Set(["&&", "||", "??", "and", "or"]);

function isSwitchDefaultNode(node: Node): boolean {
  if (node.type === "switch_default" || node.type === "default_case") {
    return true;
  }
  if (node.type === "switch_case" || node.type === "case_clause" || node.type === "switch_section") {
    const firstChild = node.child(0);
    if (firstChild && firstChild.text.trim() === "default") {
      return true;
    }
  }
  return false;
}

function isBranchingLogicalOperator(node: Node): boolean {
  if (!LOGICAL_EXPRESSION_TYPES.has(node.type)) {
    return false;
  }

  const opField = node.childForFieldName("operator");
  if (opField && LOGICAL_BRANCH_OPERATORS.has(opField.text.trim())) {
    return true;
  }

  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (!child.isNamed && LOGICAL_BRANCH_OPERATORS.has(child.text.trim())) {
      return true;
    }
    if (child.type === "operator" && LOGICAL_BRANCH_OPERATORS.has(child.text.trim())) {
      return true;
    }
  }

  return false;
}

/**
 * Tính độ phức tạp McCabe Cyclomatic Complexity trực tiếp từ một nút AST Tree-sitter.
 * Điểm gốc là 1 (code chạy thẳng tuần tự). Mỗi điểm rẽ nhánh (`if`, `for`, `while`,
 * `switch/case`, `?:`, `&&`, `||`, `??`, `catch`,...) cộng thêm 1.
 */
export function computeNodeCyclomaticComplexity(rootFnNode: Node): number {
  let complexity = 1;

  const visit = (node: Node, isRoot: boolean): void => {
    if (!isRoot && FUNCTION_BOUNDARY_NODE_TYPES.has(node.type)) {
      return;
    }

    if (!isRoot) {
      if (DECISION_NODE_TYPES.has(node.type) && !isSwitchDefaultNode(node)) {
        complexity += 1;
      } else if (node.type === "switch_label" || node.type === "case_switch_label") {
        // Nhãn switch trong Java / C#: chỉ đếm các nhánh `case`, bỏ qua `default`
        const text = node.text.trim();
        if (!text.startsWith("default")) {
          complexity += 1;
        }
      } else if (isBranchingLogicalOperator(node)) {
        complexity += 1;
      }
    }

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) {
        visit(child, false);
      }
    }
  };

  visit(rootFnNode, true);
  return complexity;
}

interface CandidateAstNode {
  node: Node;
  startLine: number;
  endLine: number;
  isFunctionBoundary: boolean;
}

function collectCandidateNodes(rootNode: Node): CandidateAstNode[] {
  const candidates: CandidateAstNode[] = [];

  const walk = (node: Node): void => {
    const isBoundary = FUNCTION_BOUNDARY_NODE_TYPES.has(node.type);
    if (isBoundary || node.type === "lexical_declaration" || node.type === "variable_declarator" || node.type === "pair" || node.type === "call_expression") {
      candidates.push({
        node,
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        isFunctionBoundary: isBoundary,
      });
    }
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) walk(child);
    }
  };

  walk(rootNode);
  return candidates;
}

function findMatchingAstNode(
  candidates: CandidateAstNode[],
  startLine: number,
  endLine: number
): Node | null {
  // 1. Khớp chính xác khoảng dòng [startLine, endLine] trên một nút định nghĩa hàm (lý tưởng nhất)
  const exactFn = candidates.find(
    (c) => c.isFunctionBoundary && c.startLine === startLine && c.endLine === endLine
  );
  if (exactFn) return exactFn.node;

  // 2. Nút hàm nằm gọn trong khoảng [startLine, endLine] (VD: `const fn = useCallback(() => {...})`)
  let bestContained: CandidateAstNode | null = null;
  for (const c of candidates) {
    if (c.isFunctionBoundary && c.startLine >= startLine && c.endLine <= endLine) {
      if (
        !bestContained ||
        c.endLine - c.startLine > bestContained.endLine - bestContained.startLine
      ) {
        bestContained = c;
      }
    }
  }
  if (bestContained) return bestContained.node;

  // 3. Khớp chính xác khoảng dòng trên bất kỳ nút ứng viên nào (VD: khai báo bao ngoài)
  const exactAny = candidates.find((c) => c.startLine === startLine && c.endLine === endLine);
  if (exactAny) return exactAny.node;

  return null;
}

/**
 * Bổ sung trường `cyclomatic_complexity` tính từ AST cho mảng `ParsedFunction[]`.
 * Chạy 1 lượt ngay sau khi adapter trích xuất hàm, khi cây cú pháp Tree-sitter vẫn còn trong bộ nhớ.
 */
export function enrichFunctionsWithComplexity(
  rootNode: Node,
  functions: ParsedFunction[]
): ParsedFunction[] {
  if (functions.length === 0) return functions;

  const candidates = collectCandidateNodes(rootNode);
  return functions.map((fn) => {
    const matchedNode = findMatchingAstNode(candidates, fn.start_line, fn.end_line);
    const complexity = matchedNode ? computeNodeCyclomaticComplexity(matchedNode) : 1;
    return {
      ...fn,
      cyclomatic_complexity: complexity,
    };
  });
}
