// repack — a tiny Prepack, rebuilt from scratch.
//
// Idea (partial evaluation): some of a program can be computed before it
// ever runs. `1 + 2 * 3` is always 7, `const x = 3; x * 2` is always 6,
// `if (false) { ... }` never runs. Compute those parts at build time and
// write the answers into the output, so the shipped code does less work.
//
// Safety rule that makes this tractable where Prepack drowned: only fold
// when the result is *provably* the same for every run. Anything unknown —
// user input, DOM, network, a `let` that might change — is left untouched.

import * as acorn from "acorn";
import { generate } from "astring";

const UNKNOWN = { ok: false };
let inlineDepth = 0;
const known = (value) => ({ ok: true, value });

const MATH_CONSTS = { PI: Math.PI, E: Math.E, LN2: Math.LN2, LN10: Math.LN10, SQRT2: Math.SQRT2 };
const MATH_FNS = new Set([
  "abs", "ceil", "floor", "round", "trunc", "sign", "sqrt", "cbrt",
  "max", "min", "pow", "hypot", "log", "log2", "log10", "exp",
]);
const PURE_GLOBALS = new Set(["Number", "String", "Boolean", "parseInt", "parseFloat"]);

/** Try to compute an expression's value at build time. */
function evalConst(node, env) {
  switch (node.type) {
    case "Literal": {
      const v = node.value;
      return v === null || ["number", "string", "boolean"].includes(typeof v)
        ? known(v)
        : UNKNOWN;
    }
    case "Identifier": {
      if (!env.has(node.name)) return UNKNOWN;
      const v = env.get(node.name);
      return v !== null && typeof v === "object" ? UNKNOWN : known(v);
    }
    case "TemplateLiteral": {
      let out = "";
      for (let i = 0; i < node.quasis.length; i++) {
        out += node.quasis[i].value.cooked ?? "";
        if (i < node.expressions.length) {
          const e = evalConst(node.expressions[i], env);
          if (!e.ok) return UNKNOWN;
          out += String(e.value);
        }
      }
      return known(out);
    }
    case "UnaryExpression": {
      if (node.operator === "typeof") {
        const a = evalConst(node.argument, env);
        return a.ok ? known(a.value === null ? "object" : typeof a.value) : UNKNOWN;
      }
      const a = evalConst(node.argument, env);
      if (!a.ok) return UNKNOWN;
      switch (node.operator) {
        case "-": return known(-a.value);
        case "+": return known(+a.value);
        case "!": return known(!a.value);
        case "~": return known(~a.value);
        case "void": return UNKNOWN; // undefined has no literal form we emit
        default: return UNKNOWN;
      }
    }
    case "BinaryExpression": {
      const l = evalConst(node.left, env);
      const r = evalConst(node.right, env);
      if (!l.ok || !r.ok) return UNKNOWN;
      const a = l.value, b = r.value;
      switch (node.operator) {
        case "+": return known(a + b);
        case "-": return known(a - b);
        case "*": return known(a * b);
        case "/": return known(a / b);
        case "%": return known(a % b);
        case "**": return known(a ** b);
        case "===": return known(a === b);
        case "!==": return known(a !== b);
        case "==": return known(a == b); // eslint-disable-line eqeqeq
        case "!=": return known(a != b); // eslint-disable-line eqeqeq
        case "<": return known(a < b);
        case "<=": return known(a <= b);
        case ">": return known(a > b);
        case ">=": return known(a >= b);
        case "&": return known(a & b);
        case "|": return known(a | b);
        case "^": return known(a ^ b);
        case "<<": return known(a << b);
        case ">>": return known(a >> b);
        case ">>>": return known(a >>> b);
        default: return UNKNOWN;
      }
    }
    case "LogicalExpression": {
      const l = evalConst(node.left, env);
      if (!l.ok) return UNKNOWN;
      // Short-circuit: when the left side decides, the right side never
      // runs in the original either, so dropping it changes nothing.
      if (node.operator === "&&") return l.value ? evalConst(node.right, env) : l;
      if (node.operator === "||") return l.value ? l : evalConst(node.right, env);
      if (node.operator === "??") return l.value != null ? l : evalConst(node.right, env);
      return UNKNOWN;
    }
    case "ConditionalExpression": {
      const t = evalConst(node.test, env);
      if (!t.ok) return UNKNOWN;
      return evalConst(t.value ? node.consequent : node.alternate, env);
    }
    case "MemberExpression": {
      if (!node.computed && node.object.type === "Identifier" && node.object.name === "Math") {
        const name = node.property.name;
        if (name in MATH_CONSTS) return known(MATH_CONSTS[name]);
      }
      if (!node.computed && node.property.name === "length") {
        const o = evalConst(node.object, env);
        if (o.ok && typeof o.value === "string") return known(o.value.length);
      }
      return UNKNOWN;
    }
    case "CallExpression": {
      const args = [];
      for (const a of node.arguments) {
        const v = evalConst(a, env);
        if (!v.ok) return UNKNOWN;
        args.push(v.value);
      }
      const callee = node.callee;
      if (
        !callee.computed &&
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.object.name === "Math" &&
        MATH_FNS.has(callee.property.name)
      ) {
        return known(Math[callee.property.name](...args));
      }
      if (callee.type === "Identifier" && PURE_GLOBALS.has(callee.name)) {
        return known(globalThis[callee.name](...args));
      }
      // Inline a const arrow/function whose body is a single expression:
      // double(21) where const double = x => x * 2 becomes 42. Only when
      // every argument is already known, so nothing is duplicated or
      // reordered; recursion is cut by removing the name and capping depth.
      if (callee.type === "Identifier" && env.has(callee.name)) {
        const fn = env.get(callee.name);
        if (fn && fn.__repackFn && inlineDepth < 16) {
          const def = fn.__repackFn;
          if (def.params.length === args.length &&
              def.params.every((p) => p.type === "Identifier")) {
            const body = def.body.type === "BlockStatement"
              ? (def.body.body.length === 1 && def.body.body[0].type === "ReturnStatement"
                  ? def.body.body[0].argument
                  : null)
              : def.body;
            if (body) {
              const inner = new Map(env);
              inner.delete(callee.name);
              def.params.forEach((p, i) => inner.set(p.name, args[i]));
              inlineDepth++;
              try {
                return evalConst(body, inner);
              } finally {
                inlineDepth--;
              }
            }
          }
        }
      }
      return UNKNOWN;
    }
    default:
      return UNKNOWN;
  }
}

/** A computed value we can safely write back as a literal. */
function emittable(v) {
  if (typeof v === "number") return Number.isFinite(v) && !Object.is(v, -0);
  return v === null || ["string", "boolean"].includes(typeof v);
}

const FOLDABLE = new Set([
  "BinaryExpression", "LogicalExpression", "UnaryExpression",
  "ConditionalExpression", "TemplateLiteral", "CallExpression",
  "MemberExpression", "Identifier",
]);

// Child slots that are names, not expressions — never fold or rewrite them.
function isNameSlot(parent, key) {
  if (key === "id" || key === "label") return true;
  if (parent.type === "MemberExpression" && key === "property" && !parent.computed) return true;
  if (parent.type === "Property" && key === "key" && !parent.computed) return true;
  if (parent.type === "MethodDefinition" && key === "key" && !parent.computed) return true;
  if (parent.type === "PropertyDefinition" && key === "key" && !parent.computed) return true;
  if (key === "imported" || key === "exported" || key === "local") return true;
  return false;
}

export function transform(code, stats = { folds: 0 }) {
  const ast = acorn.parse(code, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowHashBang: true,
  });
  visit(ast, new Map(), stats);
  pruneDeadConsts(ast, stats);
  return generate(ast);
}

function visit(node, env, stats) {
  if (!node || typeof node.type !== "string") return node;

  // Dead branches: the test is provably constant.
  if (node.type === "IfStatement") {
    const t = evalConst(node.test, env);
    if (t.ok) {
      stats.folds++;
      const branch = t.value ? node.consequent : node.alternate;
      if (!branch) return { type: "EmptyStatement" };
      return visit(branch, new Map(env), stats);
    }
  }
  if (node.type === "WhileStatement") {
    const t = evalConst(node.test, env);
    if (t.ok && !t.value) {
      stats.folds++;
      return { type: "EmptyStatement" };
    }
  }
  if (node.type === "DoWhileStatement") {
    const t = evalConst(node.test, env);
    if (t.ok && !t.value) {
      stats.folds++;
      return visit(node.body, new Map(env), stats);
    }
  }

  // Blocks get their own scope; consts are learned in statement order so a
  // use before its declaration (a TDZ error in the original) is never folded.
  if (node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock") {
    const scope = node.type === "Program" ? env : new Map(env);
    node.body = node.body.map((stmt) => {
      const out = visit(stmt, scope, stats);
      learnConsts(stmt, scope);
      return out;
    });
    return node;
  }

  // Functions: parameters shadow outer consts.
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    const scope = new Map(env);
    for (const p of node.params) {
      for (const name of patternNames(p)) scope.delete(name);
      visitPatternDefaults(p, scope, stats);
    }
    node.body = visit(node.body, scope, stats);
    return node;
  }

  if (node.type === "CatchClause" && node.param) {
    const scope = new Map(env);
    for (const name of patternNames(node.param)) scope.delete(name);
    node.body = visit(node.body, scope, stats);
    return node;
  }

  // Generic recursion over child nodes.
  for (const key of Object.keys(node)) {
    if (isNameSlot(node, key)) continue;
    const child = node[key];
    if (Array.isArray(child)) {
      node[key] = child.map((c) =>
        c && typeof c.type === "string" ? visit(c, env, stats) : c,
      );
    } else if (child && typeof child.type === "string") {
      node[key] = visit(child, env, stats);
    }
  }

  if (FOLDABLE.has(node.type)) {
    const v = evalConst(node, env);
    if (v.ok && emittable(v.value)) {
      stats.folds++;
      return { type: "Literal", value: v.value };
    }
  }
  return node;
}

/** After a statement, remember `const name = <known primitive>` for later. */
function learnConsts(stmt, scope) {
  if (stmt.type !== "VariableDeclaration" || stmt.kind !== "const") return;
  for (const d of stmt.declarations) {
    if (d.id.type === "Identifier" && d.init) {
      if (d.init.type === "ArrowFunctionExpression" || d.init.type === "FunctionExpression") {
        scope.set(d.id.name, { __repackFn: d.init });
      } else {
        const v = evalConst(d.init, scope);
        if (v.ok && emittable(v.value)) scope.set(d.id.name, v.value);
      }
    }
  }
}

function patternNames(p) {
  switch (p.type) {
    case "Identifier": return [p.name];
    case "RestElement": return patternNames(p.argument);
    case "AssignmentPattern": return patternNames(p.left);
    case "ArrayPattern": return p.elements.flatMap((e) => (e ? patternNames(e) : []));
    case "ObjectPattern":
      return p.properties.flatMap((prop) =>
        patternNames(prop.type === "RestElement" ? prop.argument : prop.value),
      );
    default: return [];
  }
}

function visitPatternDefaults(p, scope, stats) {
  if (!p || typeof p.type !== "string") return;
  if (p.type === "AssignmentPattern") {
    p.right = visit(p.right, scope, stats);
    visitPatternDefaults(p.left, scope, stats);
  } else if (p.type === "ArrayPattern") {
    p.elements.forEach((e) => visitPatternDefaults(e, scope, stats));
  } else if (p.type === "ObjectPattern") {
    p.properties.forEach((prop) =>
      visitPatternDefaults(prop.type === "RestElement" ? prop.argument : prop.value, scope, stats),
    );
  }
}

/** Remove `const x = <literal>` declarations nothing references anymore
 *  (usually because every use was folded to the literal itself).
 *  Exported declarations and initializers with possible side effects stay. */
function pruneDeadConsts(ast, stats) {
  // Direct eval / with can reach scope bindings by name at runtime;
  // reference counting cannot see those uses, so prune nothing.
  let unsafe = false;
  const scan = (node) => {
    if (!node || typeof node.type !== "string" || unsafe) return;
    if (node.type === "WithStatement") unsafe = true;
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "eval"
    ) unsafe = true;
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(scan);
      else if (child && typeof child.type === "string") scan(child);
    }
  };
  scan(ast);
  if (unsafe) return;
  for (let pass = 0; pass < 8; pass++) {
    const refs = new Set();
    collectRefs(ast, refs);
    let removed = 0;
    const pruneBody = (body) =>
      body.filter((stmt) => {
        if (stmt.type !== "VariableDeclaration" || stmt.kind !== "const") return true;
        const before = stmt.declarations.length;
        stmt.declarations = stmt.declarations.filter(
          (d) =>
            d.id.type !== "Identifier" ||
            refs.has(d.id.name) ||
            !d.init ||
            !["Literal", "ArrowFunctionExpression", "FunctionExpression"].includes(d.init.type),
        );
        removed += before - stmt.declarations.length;
        return stmt.declarations.length > 0;
      });
    const walk = (node) => {
      if (!node || typeof node.type !== "string") return;
      if (node.type === "Program" || node.type === "BlockStatement") {
        node.body = pruneBody(node.body);
      }
      for (const key of Object.keys(node)) {
        const child = node[key];
        if (Array.isArray(child)) child.forEach(walk);
        else if (child && typeof child.type === "string") walk(child);
      }
    };
    walk(ast);
    stats.folds += removed;
    if (removed === 0) break;
  }
}

function collectRefs(node, refs) {
  if (!node || typeof node.type !== "string") return;
  if (node.type === "Identifier") {
    refs.add(node.name);
    return;
  }
  for (const key of Object.keys(node)) {
    if (isNameSlot(node, key)) continue;
    if (node.type === "VariableDeclarator" && key === "id") continue;
    const child = node[key];
    if (Array.isArray(child)) child.forEach((c) => collectRefs(c, refs));
    else if (child && typeof child.type === "string") collectRefs(child, refs);
  }
}
