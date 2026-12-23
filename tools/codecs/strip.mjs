// npm install --no-save binaryen@123.0.0
// node strip.mjs target/wasm32-unknown-unknown/release/kaibao_codecs.wasm ../../vendor/codecs.wasm
import binaryen from 'binaryen';
import { readFileSync, writeFileSync } from 'node:fs';

const module = binaryen.readBinary(readFileSync(process.argv[2]));
module.setFeatures(binaryen.Features.All);
// Other codecs in unarc-rs bring their own unused wasm-bindgen exports.
for (let i = module.getNumExports() - 1; i >= 0; i--) {
  const { name } = binaryen.getExportInfo(module.getExportByIndex(i));
  if (!['memory', 'allocate', 'decode'].includes(name)) module.removeExport(name);
}
// The indirect function table still refers to glue for unrelated codecs.
// Fail closed if that code is ever reached instead of providing JS bindings.
const unused = [];
for (let i = 0; i < module.getNumFunctions(); i++) {
  const fn = binaryen.getFunctionInfo(module.getFunctionByIndex(i));
  if (fn.module?.startsWith('__wbindgen')) unused.push(fn);
}
for (const { name, params, results } of unused) {
  module.removeFunction(name);
  module.addFunction(name, params, results, [], module.unreachable());
}
module.runPasses(['remove-unused-module-elements', 'dce', 'remove-unused-module-elements']);
const bytes = module.emitBinary();
const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
if (imports.length !== 1 || imports[0].name !== 'emit') throw Error('Unexpected wasm imports');
writeFileSync(process.argv[3], bytes);
