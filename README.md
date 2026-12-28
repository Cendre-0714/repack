# repack

JavaScript **部分求值**优化器：打包时把能算的先算完，
把答案写死进成品，用户打开页面时就少算一遍。

灵感来自 Meta 的 [Prepack](https://github.com/facebookarchive/prepack)——
它想在打包时提前算完整个程序，最终因为 JavaScript 太动态而被归档。
repack 只做其中能证明正确的那部分：常量、const、死分支、纯函数，
能证明每次运行结果都一样才折叠，其余原样保留。宁可少优化，不可算错。

```js
// 输入
const PRICE = 19.9;
const double = x => x * 2;
console.log(double(21), PRICE * 3);

// 输出
console.log(42, 59.699999999999996);
```

## 安装与使用

需要 Node.js ≥ 18。

```bash
git clone https://github.com/Cendre-0714/repack.git
cd repack
npm install

node bin/repack.js input.js                # 输出优化后的代码到 stdout
node bin/repack.js input.js -o output.js   # 写到文件
cat input.js | node bin/repack.js          # 或从 stdin 读
npm test                                    # 15 项测试
```

也可以当库用：

```js
import { transform } from "./src/index.js";

const stats = { folds: 0 };
const out = transform("console.log(1 + 2 * 3);", stats);
// out === "console.log(7);\n"，stats.folds === 2（2*3 和 1+6 各算一处）
```

命令行会在 stderr 报告折叠了多少处、体积从多少字节变到多少字节。

## 它会算什么

- **常量运算**：`1 + 2 * 3` → `7`，`"a" + "b"` → `"ab"`，模板字符串同理
- **const 传播**：`const x = 3; x * 2` → `6`（只认 const，let 不碰）
- **死分支**：`if (1 > 2) { ... } else { ... }` 只留 else 那半边，`while (false)` 整段删
- **短路**：`false && f()` → `false`（f 本来就不会执行，删掉不改变行为）
- **纯函数**：`Math.max(3, 17, 9)` → `17`，`Math.PI * 10 ** 2` → `314.159...`
- **函数内联**：`const double = x => x * 2; double(21)` → `42`（参数全已知才内联，递归有深度上限不会死循环）
- **无用声明删除**：用途全被折叠掉的 const 一并删掉；export 的保留

## 它不算什么（这是活下来的关键）

Prepack 死在想理解整个 JavaScript。repack 只折叠**能证明每次运行结果都一样**的
表达式，其余一律原样保留：

- **未知值**：`Date.now()`、用户输入、DOM、网络——不碰
- **let / var 变量**：可能被改，不传播
- **参数同名遮蔽**：函数参数和外层 const 同名时按参数算，不套用外层的值
- **声明前使用 const（TDZ）**：原程序会报错，折叠会把错误变没，所以不折
- **Infinity / NaN**：`1 / 0` 没有字面量写法，不折
- **名字不是表达式**：对象属性名、声明名、标签——不动
- **eval / with**：文件里出现直接 eval 或 with 时，无用声明删除整份停用——
  eval 能按名字摸到作用域里的变量，引用计数看不见这种用法，删了会出事

浮点数照 JavaScript 原样算：`19.9 * 3` 折叠成 `59.699999999999996`，
和运行时算出来的一模一样——折叠改变的是**什么时候算**，不是**算出什么**。

## 已知限制

- 单文件处理，不跨模块追踪 import 的值
- 只传播 const 的原始值（数字/字符串/布尔/null），对象和数组还不行
- 输出不保留注释和原始格式（经语法树重新生成），暂无 source map
- 不是压缩器：不改变量名、不做混淆，体积收益来自把计算换成答案，
  真要压体积请配合 esbuild / terser 一起用

## 结构

- `src/index.js` — 全部逻辑：acorn 解析成语法树 → 遍历折叠 → astring 生成代码
- `bin/repack.js` — 命令行
- `test/` — 每条安全规则一项测试
- 依赖只有 acorn（解析）和 astring（生成），解析器不自己写

## 下一步可以加的

- 对象/数组字面量传播：`const cfg = { port: 8080 }; cfg.port` → `8080`
- 循环展开：`for (let i = 0; i < 3; i++)` 这种次数写死的循环
- 跨模块 const 追踪：import 进来的常量也折叠
- source map：让优化后的代码还能对应回源码位置

## License

MIT
