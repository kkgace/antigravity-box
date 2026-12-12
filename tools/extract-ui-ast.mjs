import ts from 'typescript';
import { UI_PROPERTIES, GENERIC_PROP_NAMES, isEnglishSource, isFragmentLiteral } from '../dist/core/bundle.js';

const JSX_RUNTIME_CALLEES = new Set(['jsx', 'jsxs', 'jsxDEV', '_jsx', '_jsxs']);
const MAX_LOCAL_VAR_DEPTH = 8;

function resolveCalleeName(expr) {
  if (!expr) return '';
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isParenthesizedExpression(expr)) return resolveCalleeName(expr.expression);
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    return resolveCalleeName(expr.right);
  }
  return '';
}

function collectStaticStrings(node, depth = 0, out = []) {
  if (!node || depth > MAX_LOCAL_VAR_DEPTH) return out;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text);
    return out;
  }
  if (ts.isParenthesizedExpression(node)) {
    return collectStaticStrings(node.expression, depth + 1, out);
  }
  if (ts.isConditionalExpression(node)) {
    collectStaticStrings(node.whenTrue, depth + 1, out);
    collectStaticStrings(node.whenFalse, depth + 1, out);
    return out;
  }
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  ) {
    collectStaticStrings(node.left, depth + 1, out);
    collectStaticStrings(node.right, depth + 1, out);
  }
  return out;
}

function isFunctionBoundary(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** Developer-only extraction using public TypeScript AST APIs; never executes the source. */
export function extractUiStringsAst(source, options = {}) {
  const includeJsxRuntime = options?.includeJsxRuntime === true;
  const resolveLocalVars = options?.resolveLocalVars === true;
  const allowPlusPrefix = options?.allowPlusPrefix === true;
  const file = ts.createSourceFile('official-ui.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (file.parseDiagnostics.length) throw Error('界面包未通过AST语法解析，未登记提取结果');
  const found = new Map();
  const record = (text, kind) => {
    if (!allowPlusPrefix && /^\+/.test(text)) return;
    if (!isEnglishSource(text.replace(/\$\{[^}]+\}/g, 'variable'))) return;
    const row = found.get(text) ?? { text, kinds: new Set(), count: 0 };
    row.kinds.add(kind);
    if (isFragmentLiteral(text)) row.kinds.add('fragment');
    row.count++;
    found.set(text, row);
  };
  const tagKind = tag => (tag === 'button' ? 'button' : /^h[1-6]$/.test(tag) ? 'heading' : 'text');
  const properties = new Set([...UI_PROPERTIES, ...GENERIC_PROP_NAMES]);

  const scopeStack = [{ vars: new Map(), shadows: new Set(), isFn: true }];
  const pushScope = isFn => scopeStack.push({ vars: new Map(), shadows: new Set(), isFn });
  const popScope = () => { if (scopeStack.length > 1) scopeStack.pop(); };
  const shadowVar = (name, frame = scopeStack[scopeStack.length - 1]) => {
    if (!name || frame.vars.has(name)) return;
    frame.shadows.add(name);
  };
  const collectBindingNames = (nameNode, out = []) => {
    if (!nameNode) return out;
    if (ts.isIdentifier(nameNode)) out.push(nameNode.text);
    else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const el of nameNode.elements) {
        if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
      }
    }
    return out;
  };
  const shadowBindingPattern = (nameNode, frame = scopeStack[scopeStack.length - 1]) => {
    for (const name of collectBindingNames(nameNode)) shadowVar(name, frame);
  };
  const setVarValues = (name, values, { isDeclaration = false } = {}) => {
    if (!name || !values.length) return;
    if (!isDeclaration) {
      for (let i = scopeStack.length - 1; i >= 0; i--) {
        if (scopeStack[i].vars.has(name)) {
          const prev = scopeStack[i].vars.get(name);
          for (const v of values) if (!prev.includes(v)) prev.push(v);
          return;
        }
        if (scopeStack[i].shadows.has(name) || scopeStack[i].isFn) break;
      }
    }
    const cur = scopeStack[scopeStack.length - 1].vars;
    const prev = cur.get(name) ?? [];
    for (const v of values) if (!prev.includes(v)) prev.push(v);
    cur.set(name, prev);
  };
  const lookupVarValues = name => {
    let crossedFn = false;
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      const frame = scopeStack[i];
      // 跨函数边界后仅允许读取模块顶层（i === 0）静态常量，避免不同函数同名压缩变量互串
      if (crossedFn && i !== 0) continue;
      if (frame.vars.has(name)) return frame.vars.get(name);
      if (frame.shadows.has(name)) return null;
      if (frame.isFn) crossedFn = true;
    }
    return null;
  };

  const literal = (node, kind) => {
    if (!node) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) record(node.text, kind);
    else if (ts.isTemplateExpression(node)) record(node.getText(file).slice(1, -1), 'template');
    else if (resolveLocalVars && ts.isIdentifier(node)) {
      const vals = lookupVarValues(node.text);
      if (vals) for (const v of vals) record(v, kind);
    } else if (includeJsxRuntime && ts.isParenthesizedExpression(node)) literal(node.expression, kind);
    else if (includeJsxRuntime && ts.isConditionalExpression(node)) {
      literal(node.whenTrue, kind);
      literal(node.whenFalse, kind);
    } else if (includeJsxRuntime && ts.isArrayLiteralExpression(node)) {
      for (const el of node.elements) literal(el, kind);
    }
  };

  const prebindStatements = statements => {
    if (!resolveLocalVars || !Array.isArray(statements)) return;
    for (const st of statements) {
      if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            const vals = decl.initializer ? collectStaticStrings(decl.initializer) : [];
            if (vals.length) setVarValues(decl.name.text, vals, { isDeclaration: true });
            else shadowVar(decl.name.text);
          } else {
            shadowBindingPattern(decl.name);
          }
        }
      } else if (ts.isExpressionStatement(st)) {
        const expr = st.expression;
        if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(expr.left)) {
          const vals = collectStaticStrings(expr.right);
          if (vals.length) setVarValues(expr.left.text, vals);
        }
      }
    }
  };

  const walk = node => {
    if (resolveLocalVars) {
      if (isFunctionBoundary(node)) {
        pushScope(true);
        if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name && ts.isIdentifier(node.name)) {
          shadowVar(node.name.text);
        }
        if (Array.isArray(node.parameters)) {
          for (const param of node.parameters) shadowBindingPattern(param.name);
        }
        if (node.body && ts.isBlock(node.body)) {
          prebindStatements(node.body.statements);
          ts.forEachChild(node, child => {
            if (child === node.body) ts.forEachChild(child, walk);
            else walk(child);
          });
        } else {
          ts.forEachChild(node, walk);
        }
        popScope();
        return;
      }
      if (ts.isCatchClause(node)) {
        pushScope(false);
        if (node.variableDeclaration) shadowBindingPattern(node.variableDeclaration.name);
        ts.forEachChild(node, walk);
        popScope();
        return;
      }
      if (ts.isBlock(node)) {
        pushScope(false);
        prebindStatements(node.statements);
        ts.forEachChild(node, walk);
        popScope();
        return;
      }
      if (ts.isVariableDeclaration(node)) {
        if (ts.isIdentifier(node.name)) {
          const vals = node.initializer ? collectStaticStrings(node.initializer) : [];
          if (vals.length) setVarValues(node.name.text, vals, { isDeclaration: true });
          else shadowVar(node.name.text);
        } else {
          shadowBindingPattern(node.name);
        }
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        const vals = collectStaticStrings(node.right);
        if (vals.length) setVarValues(node.left.text, vals);
      }
    }
    if (ts.isPropertyAssignment(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : '';
      if (properties.has(name)) literal(node.initializer, name);
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : (includeJsxRuntime ? resolveCalleeName(node.expression) : '');
      if (callee === 'createElement') {
        const tag = node.arguments[0] && ts.isStringLiteral(node.arguments[0]) ? node.arguments[0].text : '';
        for (const argument of node.arguments.slice(2)) literal(argument, tagKind(tag));
      } else if (includeJsxRuntime && JSX_RUNTIME_CALLEES.has(callee)) {
        const tag = node.arguments[0] && ts.isStringLiteral(node.arguments[0]) ? node.arguments[0].text : '';
        const propsArg = node.arguments[1];
        if (propsArg && ts.isObjectLiteralExpression(propsArg)) {
          for (const prop of propsArg.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const pName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : '';
              if (pName === 'children') literal(prop.initializer, tagKind(tag));
            }
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  if (resolveLocalVars) prebindStatements(file.statements);
  walk(file);
  return [...found.values()].map(row => ({ ...row, kinds: [...row.kinds].sort() })).sort((a, b) => a.text.localeCompare(b.text));
}
