import { test } from "node:test";
import assert from "node:assert/strict";
import { transform } from "../src/index.js";

const run = (code) => transform(code).replace(/\s+/g, " ").trim();

test("folds arithmetic", () => {
  assert.equal(run("console.log(1 + 2 * 3);"), "console.log(7);");
});

test("propagates const primitives", () => {
  const out = run("const x = 3; console.log(x * 2);");
  assert.match(out, /console\.log\(6\)/);
});

test("does not propagate let", () => {
  const out = run("let x = 3; x = 4; console.log(x * 2);");
  assert.match(out, /console\.log\(x \* 2\)/);
});

test("parameter shadows outer const", () => {
  const out = run("const x = 3; function f(x) { return x * 2; }");
  assert.match(out, /return x \* 2/);
});

test("removes dead branches", () => {
  const out = run("if (1 > 2) { a(); } else { b(); }");
  assert.doesNotMatch(out, /a\(\)/);
  assert.match(out, /b\(\)/);
});

test("while(false) disappears", () => {
  assert.doesNotMatch(run("while (false) { a(); } b();"), /a\(\)/);
});

test("short-circuit drops only what never runs", () => {
  assert.equal(run("console.log(false && sideEffect());"), "console.log(false);");
  // Unknown left side: right side must stay.
  assert.match(run("console.log(x && sideEffect());"), /sideEffect\(\)/);
});

test("folds Math and string building", () => {
  assert.match(run("console.log(Math.max(3, 17, 9));"), /console\.log\(17\)/);
  assert.match(run('console.log("a" + "b" + `c${1 + 1}`);'), /console\.log\("abc2"\)/);
});

test("does not fold Infinity or NaN", () => {
  assert.match(run("console.log(1 / 0);"), /1 \/ 0/);
  assert.match(run("console.log(0 / 0);"), /0 \/ 0/);
});

test("unknown values are left alone", () => {
  const out = run("const t = Date.now(); console.log(t + 1);");
  assert.match(out, /console\.log\(t \+ 1\)/);
});

test("use before const declaration is not folded (TDZ)", () => {
  const out = run("function f() { return x; } const x = 3;");
  assert.match(out, /return x/);
});

test("property names are not folded", () => {
  const out = run("const x = 3; const o = { x: 1 }; console.log(o.x);");
  assert.match(out, /o\.x/);
  assert.match(out, /\{ x: 1 \}/);
});

test("inlines const pure functions with known arguments", () => {
  assert.equal(run("const double = x => x * 2; console.log(double(21));"), "console.log(42);");
  assert.match(
    run("const double = x => x * 2; console.log(double(input));"),
    /double\(input\)/,
  );
});

test("recursive const function does not hang or fold", () => {
  const out = run("const f = x => f(x); console.log(f(1));");
  assert.match(out, /f\(1\)/);
});

test("removes consts whose uses were all folded", () => {
  assert.equal(run("const x = 3; console.log(x * 2);"), "console.log(6);");
  // Use inside unknown code still folds the identifier itself.
  assert.equal(run("const x = 3; console.log(x + input);"), "console.log(3 + input);");
  // Direct eval can reach the binding by name: stays.
  assert.match(run('const x = 3; console.log(eval("x"));'), /const x = 3/);
  // Exported: stays.
  assert.match(run("export const x = 3;"), /export const x = 3/);
});
