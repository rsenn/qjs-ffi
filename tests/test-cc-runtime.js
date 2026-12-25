import * as std from 'std';
import * as ffi from 'ffi';
import { tests, eq } from './tinytest.js';

const root = scriptArgs[0].replace(/[^/]*$/, '') + '../';
const dir = root + '.tmp/cc-runtime/';

function sh(cmd) {
  const p = std.popen(cmd + ' 2>&1', 'r');
  const out = p.readAsString();
  p.close();
  return out;
}

// the ffi.so under test, from the process map (Linux only)
const maps = std.open('/proc/self/maps', 'r');
const so = maps && (maps.readAsString().match(/\/\S*\/ffi\.so$/m) || [])[0];
const beside = so && so.replace(/ffi\.so$/, '');
const runtime = so && [beside + 'ffi-tcc', beside + 'libtcc-shared/install/lib/tcc'].find(d => std.open(d + '/include/stddef.h', 'r'));

if(typeof ffi.cc != 'function' || !runtime) {
  console.log('cc() or its runtime files not available, skipping');
  await tests({ 'cc runtime skipped'() {} });
} else {
  sh(`mkdir -p ${dir}ffi-tcc && cp ${so} ${dir} && cp -r ${runtime}/. ${dir}ffi-tcc/`);

  // a header only the copy has, so no other runtime directory passes
  const marker = std.open(dir + 'ffi-tcc/include/ffi_marker.h', 'w');

  marker.puts('#define MARKER 42\n');
  marker.close();

  const script = std.open(dir + 'child.js', 'w');

  script.puts(`import { cc } from './ffi.so';
const source = new Uint8Array([...'#include <ffi_marker.h>\\nint f(void) { return MARKER; }'].map(c => c.charCodeAt(0)));
console.log('marker', cc({ source, symbols: { f: { returns: 'i32' } } }).symbols.f());
`);
  script.close();

  await tests({
    'cc() reads the runtime files from ffi-tcc next to the module'() {
      eq('marker 42\n', sh('qjsm ' + dir + 'child.js'));
    },
  });
}
