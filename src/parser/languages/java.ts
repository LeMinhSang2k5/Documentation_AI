import type { Node } from "web-tree-sitter";
import type { ParsedFunction, ParsedImport } from "../../types/index.js";
import type { ExtractedAstData, ImportResolveContext, LanguageAdapter } from "./types.js";

function stripGenerics(rawType: string): string {
  return rawType
    .replace(/<.*>/g, "")
    .replace(/\[\]/g, "")
    .trim();
}

function extractSimpleTypeName(typeNode: Node | null): string | null {
  if (!typeNode) return null;
  const cleaned = stripGenerics(typeNode.text);
  if (!cleaned || cleaned === "var" || cleaned === "void") return null;
  const parts = cleaned.split(".");
  const simple = parts[parts.length - 1]?.trim() ?? "";
  return /^[A-Z][A-Za-z0-9_]*$/.test(simple) ? simple : null;
}

function extractJavaModifiers(node: Node): Set<string> {
  const mods = new Set<string>();
  for (const child of node.namedChildren) {
    if (child?.type === "modifiers") {
      for (let i = 0; i < child.childCount; i++) {
        const token = child.child(i);
        if (token && !token.isNamed) {
          mods.add(token.text);
        }
      }
    }
  }
  return mods;
}

function extractJavaParams(
  node: Node
): { params: string[]; paramTypes: Map<string, string> } {
  const params: string[] = [];
  const paramTypes = new Map<string, string>();
  const paramList = node.childForFieldName("parameters");
  if (!paramList) return { params, paramTypes };

  for (const child of paramList.namedChildren) {
    if (!child) continue;
    if (child.type === "formal_parameter" || child.type === "spread_parameter") {
      const nameNode =
        child.childForFieldName("name") ??
        child.namedChildren.find((c): c is Node => c !== null && c.type === "variable_declarator")?.childForFieldName("name");
      const typeNode = child.childForFieldName("type") ?? child.namedChildren[0] ?? null;
      if (nameNode) {
        params.push(nameNode.text);
        const typeName = extractSimpleTypeName(typeNode);
        if (typeName) {
          paramTypes.set(nameNode.text, typeName);
        }
      }
    }
  }
  return { params, paramTypes };
}

function extractClassFieldTypes(bodyNode: Node | null): Map<string, string> {
  const fieldTypes = new Map<string, string>();
  if (!bodyNode) return fieldTypes;

  for (const member of bodyNode.namedChildren) {
    if (!member || member.type !== "field_declaration") continue;
    const typeName = extractSimpleTypeName(member.childForFieldName("type"));
    if (!typeName) continue;

    for (const child of member.namedChildren) {
      if (child?.type === "variable_declarator") {
        const nameNode = child.childForFieldName("name");
        if (nameNode) {
          fieldTypes.set(nameNode.text, typeName);
        }
      }
    }
  }

  return fieldTypes;
}

function extractJavaCalls(
  bodyNode: Node | null,
  inheritedTypes: Map<string, string>
): string[] {
  if (!bodyNode) return [];

  const varTypes = new Map<string, string>(inheritedTypes);
  const rawCalls = new Set<string>();

  // Lượt 1: thu thập kiểu dữ liệu của biến cục bộ (`AuthService svc = ...;` hoặc `var svc = new AuthService();`)
  const typeStack: Node[] = [bodyNode];
  while (typeStack.length > 0) {
    const current = typeStack.pop();
    if (!current) continue;

    if (current.type === "local_variable_declaration") {
      const declaredType = extractSimpleTypeName(current.childForFieldName("type"));
      for (const child of current.namedChildren) {
        if (child?.type === "variable_declarator") {
          const nameNode = child.childForFieldName("name");
          if (!nameNode) continue;
          if (declaredType) {
            varTypes.set(nameNode.text, declaredType);
          } else {
            const valueNode = child.childForFieldName("value");
            if (valueNode?.type === "object_creation_expression") {
              const ctorType = extractSimpleTypeName(valueNode.childForFieldName("type"));
              if (ctorType) {
                varTypes.set(nameNode.text, ctorType);
              }
            }
          }
        }
      }
    }

    const children = current.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) typeStack.push(child);
    }
  }

  // Lượt 2: thu thập lời gọi hàm & khởi tạo lớp, mở rộng tên biến sang tên Class đã khai báo
  const callStack: Node[] = [bodyNode];
  while (callStack.length > 0) {
    const current = callStack.pop();
    if (!current) continue;

    if (current.type === "method_invocation") {
      const nameNode = current.childForFieldName("name");
      const objNode = current.childForFieldName("object");
      if (nameNode) {
        const methodName = nameNode.text;
        if (objNode) {
          const objText = objNode.text.trim();
          const rawCallee = `${objText}.${methodName}`;
          if (rawCallee.length <= 120 && !rawCallee.includes("\n")) {
            rawCalls.add(rawCallee);
          }

          // Quy đổi `this.field` hoặc `localVar` về đúng tên Class đã khai báo
          const lookupKey = objText.startsWith("this.") ? objText.slice(5) : objText;
          const resolvedClass = varTypes.get(lookupKey);
          if (resolvedClass) {
            rawCalls.add(`${resolvedClass}.${methodName}`);
          }
        } else {
          rawCalls.add(methodName);
        }
      }
    } else if (current.type === "object_creation_expression") {
      const ctorType = extractSimpleTypeName(current.childForFieldName("type"));
      if (ctorType) {
        rawCalls.add(`new ${ctorType}`);
      }
    }

    const children = current.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) callStack.push(child);
    }
  }

  return Array.from(rawCalls);
}

function walkJavaNode(
  node: Node,
  imports: ParsedImport[],
  functions: ParsedFunction[],
  currentClass?: string,
  classFieldTypes: Map<string, string> = new Map()
): void {
  switch (node.type) {
    case "import_declaration": {
      const cleaned = node.text
        .replace(/^import\s+(?:static\s+)?/, "")
        .replace(/;\s*$/, "")
        .trim();
      if (!cleaned) return;

      if (cleaned.endsWith(".*")) {
        imports.push({
          source: cleaned.slice(0, -2),
          imported_names: [],
        });
      } else {
        const parts = cleaned.split(".");
        const simpleName = parts[parts.length - 1] ?? "";
        imports.push({
          source: cleaned,
          imported_names: simpleName ? [simpleName] : [],
        });
      }
      return;
    }

    case "class_declaration":
    case "interface_declaration":
    case "record_declaration":
    case "enum_declaration": {
      const nameNode = node.childForFieldName("name");
      const className = nameNode?.text ?? currentClass ?? "AnonymousClass";
      const body = node.childForFieldName("body");
      const mergedFields = new Map<string, string>(classFieldTypes);
      for (const [k, v] of extractClassFieldTypes(body).entries()) {
        mergedFields.set(k, v);
      }

      if (body) {
        for (const member of body.namedChildren) {
          if (member) walkJavaNode(member, imports, functions, className, mergedFields);
        }
      }
      return;
    }

    case "method_declaration":
    case "constructor_declaration": {
      const nameNode = node.childForFieldName("name");
      if (!nameNode) return;
      const isCtor = node.type === "constructor_declaration";
      const rawName = isCtor ? "constructor" : nameNode.text;
      const fullName = currentClass ? `${currentClass}.${rawName}` : rawName;
      const { params, paramTypes } = extractJavaParams(node);
      const scopedTypes = new Map<string, string>(classFieldTypes);
      for (const [k, v] of paramTypes.entries()) {
        scopedTypes.set(k, v);
      }

      const bodyNode = node.childForFieldName("body");
      const mods = extractJavaModifiers(node);

      functions.push({
        name: fullName,
        kind: "method",
        ...(currentClass ? { class_name: currentClass } : {}),
        start_line: node.startPosition.row + 1,
        end_line: node.endPosition.row + 1,
        params,
        is_exported: mods.has("public") || mods.has("protected") || mods.size === 0,
        raw_calls: extractJavaCalls(bodyNode, scopedTypes),
      });
      return;
    }

    default: {
      for (const child of node.namedChildren) {
        if (child) walkJavaNode(child, imports, functions, currentClass, classFieldTypes);
      }
    }
  }
}

export const javaAdapter: LanguageAdapter = {
  id: "java",

  extract(rootNode: Node): ExtractedAstData {
    const imports: ParsedImport[] = [];
    const functions: ParsedFunction[] = [];
    walkJavaNode(rootNode, imports, functions);
    return { imports, functions };
  },

  resolveImportTarget(ctx: ImportResolveContext): string | null {
    const rawSource = ctx.importSource.trim();
    if (!rawSource || rawSource.startsWith("java.") || rawSource.startsWith("javax.")) {
      return null;
    }

    // `com.app.service.AuthService` -> `com/app/service/AuthService.java`
    const relSuffix = `${rawSource.replace(/\./g, "/")}.java`;
    for (const filePath of ctx.allFilePaths) {
      if (filePath === relSuffix || filePath.endsWith(`/${relSuffix}`)) {
        return filePath;
      }
    }

    // Dự phòng cho static import: `com.app.util.CryptoUtil.hash` -> `com/app/util/CryptoUtil.java`
    const lastDot = rawSource.lastIndexOf(".");
    if (lastDot > 0) {
      const parentSuffix = `${rawSource.slice(0, lastDot).replace(/\./g, "/")}.java`;
      for (const filePath of ctx.allFilePaths) {
        if (filePath === parentSuffix || filePath.endsWith(`/${parentSuffix}`)) {
          return filePath;
        }
      }
    }

    return null;
  },
};
