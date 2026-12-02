/**
 * Shared AST + text helpers.
 *
 * Every rule goes through this module instead of touching the TypeScript API
 * directly, so two things stay true:
 *   1. A rule can never be non-deterministic (no clock, no ordering surprises —
 *      walks are depth-first and stable).
 *   2. Line numbers are computed the ONE way (`lineOf`), which is what makes the
 *      fixture harness able to assert an exact `expectedLine`.
 */
import ts from 'typescript';

export type Ast = ts.SourceFile;

const KIND_BY_EXT: Record<string, ts.ScriptKind> = {
  '.ts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
};

export function isScriptExt(ext: string): boolean {
  return ext in KIND_BY_EXT;
}

/**
 * Parse one file. Deliberately `createSourceFile`, NOT a `Program`: a Program
 * type-checks the whole graph (seconds), while a bare parse is ~1ms and is all
 * any of these rules need (they read syntax, not types).
 */
export function parse(text: string, path: string, ext: string): Ast {
  return ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    KIND_BY_EXT[ext] ?? ts.ScriptKind.TS,
  );
}

/** 1-based line number of a node/piece of text. */
export function lineOf(sf: Ast, node: { getStart(sf?: Ast): number }): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** 1-based line number of a raw character offset. */
export function lineAt(sf: Ast, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

/** Walk every node depth-first, in source order. */
export function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  const go = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, go);
  };
  go(root);
}

/** First node matching a predicate, in source order. */
export function findFirst<T extends ts.Node>(
  sf: Ast,
  predicate: (node: ts.Node) => node is T,
): T | undefined;
export function findFirst(
  sf: Ast,
  predicate: (node: ts.Node) => boolean,
): ts.Node | undefined;
export function findFirst(
  sf: Ast,
  predicate: (node: ts.Node) => boolean,
): ts.Node | undefined {
  let hit: ts.Node | undefined;
  walk(sf, (node) => {
    if (hit) return;
    if (predicate(node)) hit = node;
  });
  return hit;
}

/** All nodes matching a predicate, in source order. */
export function findAll(sf: Ast, predicate: (node: ts.Node) => boolean): ts.Node[] {
  const out: ts.Node[] = [];
  walk(sf, (node) => {
    if (predicate(node)) out.push(node);
  });
  return out;
}

export function isCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node);
}

/** Dotted callee text: `supabase.auth.getSession`, `db.transaction`, `auth.protect`. */
export function calleeText(node: ts.CallExpression): string {
  const parts: string[] = [];
  let expr: ts.Expression = node.expression;
  for (;;) {
    if (ts.isPropertyAccessExpression(expr)) {
      parts.unshift(expr.name.text);
      expr = expr.expression;
    } else if (ts.isIdentifier(expr)) {
      parts.unshift(expr.text);
      break;
    } else if (ts.isCallExpression(expr)) {
      // e.g. `auth().protect()` — descend into the inner call's callee.
      parts.unshift('()');
      expr = expr.expression;
    } else {
      break;
    }
  }
  return parts.join('.');
}

/** `auth()` / `auth().protect()` / `supabase.auth.getSession()` */
export function callsNamed(sf: Ast, dotted: string): ts.CallExpression[] {
  return findAll(sf, (n) => ts.isCallExpression(n) && calleeText(n) === dotted) as ts.CallExpression[];
}

/** Any call whose dotted callee ENDS with the given suffix. */
export function callsEndingWith(sf: Ast, suffix: string): ts.CallExpression[] {
  return findAll(
    sf,
    (n) => ts.isCallExpression(n) && calleeText(n).endsWith(suffix),
  ) as ts.CallExpression[];
}

/** Module specifiers imported by the file. */
export function importSpecifiers(sf: Ast): string[] {
  const out: string[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = stmt.moduleSpecifier;
    if (ts.isStringLiteral(spec)) out.push(spec.text);
  }
  return out;
}

/** True when the module has a top-level `'use client'` / `'use server'` directive. */
export function hasDirective(sf: Ast, directive: 'use client' | 'use server'): boolean {
  for (const stmt of sf.statements) {
    if (!ts.isExpressionStatement(stmt)) continue;
    const expr = stmt.expression;
    if (ts.isStringLiteral(expr) && expr.text === directive) return true;
  }
  return false;
}

/**
 * Names destructured/named out of `await auth()` or `auth()`.
 *
 * Returns the declaration nodes so a rule can both decide (is `sessionClaims`
 * read?) and report the right line.
 */
export function authDestructuredNames(sf: Ast): string[] {
  const names: string[] = [];
  walk(sf, (node) => {
    if (!ts.isVariableDeclaration(node)) return;
    const init = node.initializer;
    if (!init) return;
    // `await auth()` or `auth()`
    const call = ts.isAwaitExpression(init) ? init.expression : init;
    if (!ts.isCallExpression(call)) return;
    if (calleeText(call) !== 'auth') return;
    if (!ts.isObjectBindingPattern(node.name)) return;
    for (const el of node.name.elements) {
      if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) names.push(el.name.text);
    }
  });
  return names;
}

/** Text of a string literal, or a template literal with no substitutions. */
export function stringLiteralText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

/**
 * Resolve an identifier to a same-file string literal initializer.
 *
 * The pooler rules need this: the URL is usually a `const url = '...'` on an
 * earlier line and the `postgres(url, ...)` call is a different node.
 */
export function resolveStringConst(sf: Ast, name: string): string | null {
  let value: string | null = null;
  walk(sf, (node) => {
    if (value !== null) return;
    if (!ts.isVariableDeclaration(node)) return;
    if (!ts.isIdentifier(node.name) || node.name.text !== name) return;
    value = stringLiteralText(node.initializer);
  });
  return value;
}

/** True when `node` is (lexically) inside a function whose name matches. */
export function enclosingFunctionNames(node: ts.Node): string[] {
  const names: string[] = [];
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) names.push(cur.name.text);
    else if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) names.push(cur.name.text);
    else if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) names.push('<anonymous>');
    cur = cur.parent;
  }
  return names;
}

/** True when any ancestor is a function-like node. */
export function isInsideFunction(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isConstructorDeclaration(cur) ||
      ts.isGetAccessorDeclaration(cur) ||
      ts.isSetAccessorDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

/** JSX opening elements whose tag text equals `tag` (e.g. `UserProfile.Page`). */
export function jsxElements(sf: Ast, tag: string): ts.JsxOpeningElement[] {
  return findAll(sf, (n) => ts.isJsxOpeningElement(n) && jsxTagText(n) === tag) as ts.JsxOpeningElement[];
}

export function jsxTagText(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): string {
  const tag = node.tagName;
  if (ts.isIdentifier(tag)) return tag.text;
  if (ts.isPropertyAccessExpression(tag)) return `${jsxTagText2(tag.expression)}.${tag.name.text}`;
  return '';
}

function jsxTagText2(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return `${jsxTagText2(expr.expression)}.${expr.name.text}`;
  return '';
}

/** Attribute names present on a JSX opening/self-closing element. */
export function jsxAttributeNames(node: ts.JsxAttributes): string[] {
  const out: string[] = [];
  for (const prop of node.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name)) out.push(prop.name.text);
  }
  return out;
}

/** 1-based line of the first line whose trimmed text contains `needle`. */
export function firstLineContaining(lines: string[], needle: string): number | null {
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? '').includes(needle)) return i + 1;
  }
  return null;
}

/** Every 1-based line whose text contains `needle`. */
export function allLinesContaining(lines: string[], needle: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? '').includes(needle)) out.push(i + 1);
  }
  return out;
}

/**
 * Text with comments removed, keeping LINE STRUCTURE intact.
 *
 * Comment stripping is not cosmetic: this repo's own rules are annotated with
 * examples of the bad pattern, and a comment must never be able to make a rule
 * fire (or suppress one). Blanking rather than deleting keeps line numbers
 * honest.
 */
export function stripCommentsKeepLines(sf: Ast, text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ false, sf.languageVariant, text);
  let out = '';
  let last = 0;
  let tok = scanner.scan();
  while (tok !== ts.SyntaxKind.EndOfFileToken) {
    if (tok === ts.SyntaxKind.SingleLineCommentTrivia || tok === ts.SyntaxKind.MultiLineCommentTrivia) {
      const start = scanner.getTokenStart();
      const end = scanner.getTokenEnd();
      out += text.slice(last, start);
      out += text.slice(start, end).replace(/[^\n]/g, ' ');
      last = end;
    }
    tok = scanner.scan();
  }
  out += text.slice(last);
  return out;
}
