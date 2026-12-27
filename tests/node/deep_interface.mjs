// Run by tests/depth.test.ts under Node, with its default stack: a linked
// list through interface values, the stack-hungriest shape, at the default
// maxDepth encodes and decodes, and one level more is a GobEncodeError.
const { encode, decode, GobInterface, GobObject, GobEncodeError, Schema, GOB_INT, GOB_INTERFACE, DEFAULT_MAX_DEPTH } =
  await import(process.argv[2]);

// Each Box's V is an interface value: one level each, the last holding an int.
const Box = new Schema('Box', { V: GOB_INTERFACE });
const chain = levels => {
  let v = new GobInterface('int', GOB_INT, 1n);
  for (let i = 1; i < levels; i++) v = new GobObject('Box', { V: v }, Box, 'main.Box');
  return new GobObject('Box', { V: v }, Box, 'main.Box');
};

let depth = 0;
for (let v = decode(encode(chain(DEFAULT_MAX_DEPTH))); v instanceof GobObject; v = v.get('V')) depth++;
let over;
try {
  encode(chain(DEFAULT_MAX_DEPTH + 1));
} catch (e) {
  over = e instanceof GobEncodeError ? 'GobEncodeError' : `${e.name}: ${e.message}`;
}
console.log(JSON.stringify({ depth, over }));
