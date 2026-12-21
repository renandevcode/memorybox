import * as crypto from 'node:crypto';
import * as path from 'node:path';
import ts from 'typescript';
import type {
  CodeLanguage,
  CodeParser,
  CodeParserContext,
  CodeSymbolKind,
  ParsedCodeEdge,
  ParsedCodeFile,
  ParsedCodeSymbol,
} from './types.js';

const EXTENSION_TO_LANGUAGE: Readonly<Record<string, CodeLanguage>> = {
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.mts': 'mts',
  '.cts': 'cts',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'mjs',
  '.cjs': 'cjs',
};

const EXTENSION_TO_SCRIPT_KIND: Readonly<Record<CodeLanguage, ts.ScriptKind>> = {
  ts: ts.ScriptKind.TS,
  tsx: ts.ScriptKind.TSX,
  mts: ts.ScriptKind.TS,
  cts: ts.ScriptKind.TS,
  js: ts.ScriptKind.JS,
  jsx: ts.ScriptKind.JSX,
  mjs: ts.ScriptKind.JS,
  cjs: ts.ScriptKind.JS,
};

const RESOLVABLE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function normalizePosix(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isTestFilePath(relativePath: string): boolean {
  const normalized = normalizePosix(relativePath);
  return (
    /(?:^|\/)(?:tests?|__tests__)\//.test(normalized) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(normalized)
  );
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildCompactSignature(text: string): string {
  const firstLines = text
    .split(/\r?\n/)
    .slice(0, 3)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ');
  const withoutBody = firstLines.replace(/\{[\s\S]*$/, '').trim();
  const candidate = withoutBody.length > 0 ? withoutBody : firstLines;
  const normalized = candidate.replace(/\s+/g, ' ').trim();
  if (normalized.length <= 220) {
    return normalized;
  }
  return `${normalized.slice(0, 219).trimEnd()}…`;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  if (modifiers === undefined) {
    return false;
  }
  return modifiers.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
}

function resolveImportTarget(
  fromPath: string,
  specifier: string,
  knownRepoFiles: ReadonlySet<string>,
): string | null {
  if (specifier.startsWith('.')) {
    const baseDir = path.posix.dirname(fromPath);
    const joined = normalizePosix(path.posix.join(baseDir, specifier));

    if (knownRepoFiles.has(joined)) {
      return joined;
    }

    // Handle TypeScript NodeNext `.js` / `.mjs` / `.cjs` import specifiers pointing to `.ts` sources
    const stripped = joined.replace(/\.(?:[cm]?js|jsx)$/, '');
    for (const ext of RESOLVABLE_EXTENSIONS) {
      const candidate = `${stripped}${ext}`;
      if (knownRepoFiles.has(candidate)) {
        return candidate;
      }
    }

    for (const ext of RESOLVABLE_EXTENSIONS) {
      const idxCandidate = `${joined}/index${ext}`;
      if (knownRepoFiles.has(idxCandidate)) {
        return idxCandidate;
      }
    }
    return null;
  }

  // Handle workspace package imports (e.g. `@memorybox/daemon` -> `packages/daemon/src/index.ts`)
  const scopedMatch = /^@[^/]+\/([^/]+)(?:\/(.*))?$/.exec(specifier);
  if (scopedMatch !== null) {
    const pkgName = scopedMatch[1];
    const subPath = scopedMatch[2];
    if (pkgName !== undefined) {
      if (subPath === undefined || subPath.length === 0) {
        const directEntry = `packages/${pkgName}/src/index.ts`;
        if (knownRepoFiles.has(directEntry)) {
          return directEntry;
        }
      } else {
        const strippedSub = subPath.replace(/\.(?:[cm]?js|jsx)$/, '');
        for (const ext of RESOLVABLE_EXTENSIONS) {
          const candidate = `packages/${pkgName}/src/${strippedSub}${ext}`;
          if (knownRepoFiles.has(candidate)) {
            return candidate;
          }
        }
      }
    }
  }

  return null;
}

function getLineSpan(
  sourceFile: ts.SourceFile,
  node: ts.Node,
): { readonly startLine: number; readonly endLine: number } {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    startLine: start.line + 1,
    endLine: Math.max(start.line + 1, end.line + 1),
  };
}

/**
 * Syntax-only TypeScript/JavaScript parser built on `ts.createSourceFile`.
 * NEVER invokes `ts.createProgram` or the TypeScript type-checker (fast, zero-ABI, pure JS).
 */
export class TypeScriptCodeParser implements CodeParser {
  public readonly name = 'typescript-syntax-only';

  public supports(relativePath: string): boolean {
    const ext = path.extname(relativePath).toLowerCase();
    return ext in EXTENSION_TO_LANGUAGE;
  }

  public parse(context: CodeParserContext): ParsedCodeFile {
    const relativePath = normalizePosix(context.relativePath);
    const ext = path.extname(relativePath).toLowerCase();
    const language: CodeLanguage = EXTENSION_TO_LANGUAGE[ext] ?? 'ts';
    const isTest = isTestFilePath(relativePath);
    const lineCount = context.content.length === 0 ? 1 : context.content.split(/\r?\n/).length;

    const sourceFile = ts.createSourceFile(
      relativePath,
      context.content,
      ts.ScriptTarget.Latest,
      true,
      EXTENSION_TO_SCRIPT_KIND[language],
    );

    const symbols: ParsedCodeSymbol[] = [];
    const seenSymbolKeys = new Set<string>();
    const edges: ParsedCodeEdge[] = [];
    const seenEdgeKeys = new Set<string>();

    const fileSymbolKey = `${relativePath}#file`;
    const addSymbol = (sym: ParsedCodeSymbol): void => {
      if (seenSymbolKeys.has(sym.symbol_key)) {
        return;
      }
      seenSymbolKeys.add(sym.symbol_key);
      symbols.push(sym);
    };

    const addEdge = (edge: ParsedCodeEdge): void => {
      const key = `${edge.from_symbol_key}|${edge.to_symbol_key}|${edge.edge_kind}`;
      if (seenEdgeKeys.has(key)) {
        return;
      }
      seenEdgeKeys.add(key);
      edges.push(edge);
    };

    // File-level anchor symbol
    addSymbol({
      symbol_key: fileSymbolKey,
      path: relativePath,
      name: path.posix.basename(relativePath),
      kind: 'file',
      start_line: 1,
      end_line: Math.max(1, lineCount),
      signature: `file ${relativePath}`,
      body_hash: sha256Hex(context.content),
      exported: false,
    });

    // Track imported identifiers -> resolved repo path for call/extends resolution
    const importedIdentifiers = new Map<
      string,
      { readonly targetPath: string | null; readonly importedName: string }
    >();
    const importedTargetPaths = new Set<string>();
    const localSymbolByName = new Map<string, string>();
    let testIndex = 0;

    // Pass 1: collect imports, exports, and declarations
    const recordImportSpecifier = (
      specifier: string,
      bindings?: readonly { readonly local: string; readonly imported: string }[],
    ): void => {
      const resolvedPath = resolveImportTarget(relativePath, specifier, context.knownRepoFiles);
      const toSymbolKey = resolvedPath !== null ? `${resolvedPath}#file` : `external:${specifier}`;
      addEdge({
        from_symbol_key: fileSymbolKey,
        to_symbol_key: toSymbolKey,
        edge_kind: 'imports',
        from_path: relativePath,
        to_path: resolvedPath,
        target_name: specifier,
      });

      if (resolvedPath !== null) {
        importedTargetPaths.add(resolvedPath);
        if (isTest && !isTestFilePath(resolvedPath)) {
          addEdge({
            from_symbol_key: fileSymbolKey,
            to_symbol_key: `${resolvedPath}#file`,
            edge_kind: 'tests',
            from_path: relativePath,
            to_path: resolvedPath,
            target_name: path.posix.basename(resolvedPath),
          });
        }
      }

      if (bindings !== undefined) {
        for (const binding of bindings) {
          importedIdentifiers.set(binding.local, {
            targetPath: resolvedPath,
            importedName: binding.imported,
          });
        }
      }
    };

    const registerDeclaration = (
      kind: CodeSymbolKind,
      name: string,
      qualifiedName: string,
      node: ts.Node,
      exported: boolean,
    ): string => {
      const span = getLineSpan(sourceFile, node);
      const text = node.getText(sourceFile);
      const symbolKey = `${relativePath}#${kind}:${qualifiedName}`;
      addSymbol({
        symbol_key: symbolKey,
        path: relativePath,
        name,
        kind,
        start_line: span.startLine,
        end_line: span.endLine,
        signature: buildCompactSignature(text),
        body_hash: sha256Hex(text),
        exported,
      });
      if (!localSymbolByName.has(name)) {
        localSymbolByName.set(name, symbolKey);
      }
      return symbolKey;
    };

    const recordHeritage = (
      fromSymbolKey: string,
      heritageClauses: ts.NodeArray<ts.HeritageClause> | undefined,
    ): void => {
      if (heritageClauses === undefined) {
        return;
      }
      for (const clause of heritageClauses) {
        for (const expr of clause.types) {
          const baseName = expr.expression.getText(sourceFile).trim();
          if (baseName.length === 0) continue;
          const imported = importedIdentifiers.get(baseName);
          const localKey = localSymbolByName.get(baseName);
          const targetPath = imported?.targetPath ?? (localKey !== undefined ? relativePath : null);
          const toSymbolKey =
            localKey ??
            (imported?.targetPath !== null && imported?.targetPath !== undefined
              ? `${imported.targetPath}#symbol:${imported.importedName}`
              : `symbol:${baseName}`);

          addEdge({
            from_symbol_key: fromSymbolKey,
            to_symbol_key: toSymbolKey,
            edge_kind: 'extends',
            from_path: relativePath,
            to_path: targetPath,
            target_name: imported?.importedName ?? baseName,
          });
        }
      }
    };

    const collectCallsInNode = (ownerSymbolKey: string, root: ts.Node): void => {
      const visitCalls = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          // Dynamic import() or require()
          if (
            node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require')
          ) {
            const firstArg = node.arguments[0];
            if (firstArg !== undefined && ts.isStringLiteral(firstArg)) {
              recordImportSpecifier(firstArg.text);
            }
          } else if (ts.isIdentifier(node.expression)) {
            const callee = node.expression.text;
            const imported = importedIdentifiers.get(callee);
            if (imported !== undefined) {
              const toSymbolKey =
                imported.targetPath !== null
                  ? `${imported.targetPath}#symbol:${imported.importedName}`
                  : `symbol:${imported.importedName}`;
              addEdge({
                from_symbol_key: ownerSymbolKey,
                to_symbol_key: toSymbolKey,
                edge_kind: 'calls',
                from_path: relativePath,
                to_path: imported.targetPath,
                target_name: imported.importedName,
              });
            } else {
              const localTarget = localSymbolByName.get(callee);
              if (localTarget !== undefined && localTarget !== ownerSymbolKey) {
                addEdge({
                  from_symbol_key: ownerSymbolKey,
                  to_symbol_key: localTarget,
                  edge_kind: 'calls',
                  from_path: relativePath,
                  to_path: relativePath,
                  target_name: callee,
                });
              }
            }
          } else if (ts.isPropertyAccessExpression(node.expression)) {
            if (ts.isIdentifier(node.expression.expression)) {
              const objName = node.expression.expression.text;
              const propName = node.expression.name.text;
              const imported = importedIdentifiers.get(objName);
              if (imported !== undefined && imported.targetPath !== null) {
                addEdge({
                  from_symbol_key: ownerSymbolKey,
                  to_symbol_key: `${imported.targetPath}#symbol:${propName}`,
                  edge_kind: 'calls',
                  from_path: relativePath,
                  to_path: imported.targetPath,
                  target_name: propName,
                });
              }
            }
          }
        }
        ts.forEachChild(node, visitCalls);
      };
      ts.forEachChild(root, visitCalls);
    };

    // First collect imports + top-level declarations so local calls resolve even for forward references
    const callableNodes: Array<{ readonly ownerKey: string; readonly node: ts.Node }> = [];
    const heritageNodes: Array<{
      readonly ownerKey: string;
      readonly clauses: ts.NodeArray<ts.HeritageClause> | undefined;
    }> = [];

    for (const stmt of sourceFile.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const bindings: Array<{ readonly local: string; readonly imported: string }> = [];
        const clause = stmt.importClause;
        if (clause !== undefined) {
          if (clause.name !== undefined) {
            bindings.push({ local: clause.name.text, imported: 'default' });
          }
          if (clause.namedBindings !== undefined) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              bindings.push({ local: clause.namedBindings.name.text, imported: '*' });
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                bindings.push({
                  local: el.name.text,
                  imported: el.propertyName?.text ?? el.name.text,
                });
              }
            }
          }
        }
        recordImportSpecifier(stmt.moduleSpecifier.text, bindings);
        continue;
      }

      if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier !== undefined &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        recordImportSpecifier(stmt.moduleSpecifier.text);
        continue;
      }

      if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
        const key = registerDeclaration(
          'function',
          stmt.name.text,
          stmt.name.text,
          stmt,
          hasExportModifier(stmt),
        );
        callableNodes.push({ ownerKey: key, node: stmt });
        continue;
      }

      if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
        const className = stmt.name.text;
        const classKey = registerDeclaration(
          'class',
          className,
          className,
          stmt,
          hasExportModifier(stmt),
        );
        heritageNodes.push({ ownerKey: classKey, clauses: stmt.heritageClauses });
        for (const member of stmt.members) {
          if (ts.isMethodDeclaration(member) && member.name !== undefined) {
            const methodName = member.name.getText(sourceFile).replace(/['"`]/g, '');
            const methodKey = registerDeclaration(
              'method',
              methodName,
              `${className}.${methodName}`,
              member,
              hasExportModifier(stmt),
            );
            callableNodes.push({ ownerKey: methodKey, node: member });
          }
        }
        continue;
      }

      if (ts.isInterfaceDeclaration(stmt)) {
        const key = registerDeclaration(
          'interface',
          stmt.name.text,
          stmt.name.text,
          stmt,
          hasExportModifier(stmt),
        );
        heritageNodes.push({ ownerKey: key, clauses: stmt.heritageClauses });
        continue;
      }

      if (ts.isTypeAliasDeclaration(stmt)) {
        registerDeclaration('type', stmt.name.text, stmt.name.text, stmt, hasExportModifier(stmt));
        continue;
      }

      if (ts.isEnumDeclaration(stmt)) {
        registerDeclaration('enum', stmt.name.text, stmt.name.text, stmt, hasExportModifier(stmt));
        continue;
      }

      if (ts.isVariableStatement(stmt)) {
        const exported = hasExportModifier(stmt);
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            const varName = decl.name.text;
            const isFunctionLike =
              decl.initializer !== undefined &&
              (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
            const key = registerDeclaration(
              isFunctionLike ? 'function' : 'const',
              varName,
              varName,
              stmt,
              exported,
            );
            if (decl.initializer !== undefined) {
              callableNodes.push({ ownerKey: key, node: decl.initializer });
            }
          }
        }
        continue;
      }

      if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
        const expr = stmt.expression;
        if (
          ts.isIdentifier(expr.expression) &&
          (expr.expression.text === 'describe' ||
            expr.expression.text === 'it' ||
            expr.expression.text === 'test')
        ) {
          const firstArg = expr.arguments[0];
          const label =
            firstArg !== undefined && ts.isStringLiteral(firstArg)
              ? firstArg.text.slice(0, 80)
              : `${expr.expression.text}_${String(++testIndex)}`;
          const key = registerDeclaration(
            'test',
            label,
            `${expr.expression.text}:${String(++testIndex)}:${label.replace(/[^a-zA-Z0-9_.-]+/g, '_')}`,
            stmt,
            false,
          );
          callableNodes.push({ ownerKey: key, node: stmt });
        } else {
          callableNodes.push({ ownerKey: fileSymbolKey, node: stmt });
        }
      }
    }

    // Pass 2: resolve heritage and calls
    for (const item of heritageNodes) {
      recordHeritage(item.ownerKey, item.clauses);
    }
    for (const item of callableNodes) {
      collectCallsInNode(item.ownerKey, item.node);
    }

    // Naming-convention test edge fallback (e.g. `foo.test.ts` -> `src/foo.ts`)
    if (isTest) {
      const baseStem = path.posix
        .basename(relativePath)
        .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, '');
      if (baseStem.length > 0) {
        const pkgPrefix = relativePath.startsWith('packages/')
          ? relativePath.split('/').slice(0, 2).join('/')
          : '';
        for (const candidate of context.knownRepoFiles) {
          if (isTestFilePath(candidate) || importedTargetPaths.has(candidate)) {
            continue;
          }
          if (pkgPrefix.length > 0 && !candidate.startsWith(`${pkgPrefix}/`)) {
            continue;
          }
          const candidateStem = path.posix.basename(candidate).replace(/\.[cm]?[jt]sx?$/, '');
          if (candidateStem === baseStem) {
            addEdge({
              from_symbol_key: fileSymbolKey,
              to_symbol_key: `${candidate}#file`,
              edge_kind: 'tests',
              from_path: relativePath,
              to_path: candidate,
              target_name: path.posix.basename(candidate),
            });
          }
        }
      }
    }

    return {
      path: relativePath,
      language,
      is_test: isTest,
      line_count: lineCount,
      symbols,
      edges,
    };
  }
}
