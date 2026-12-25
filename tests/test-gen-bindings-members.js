import * as std from 'std';
import { tests, eq } from './tinytest.js';

const root = scriptArgs[0].replace(/[^/]*$/, '') + '../';
const tmp = root + '.tmp/';
const hdr = tmp + 'test-gen-bindings-members.h';
const name = 'test-gen-bindings-members.gen.js';

std.popen('mkdir -p ' + tmp, 'r').close();

const f = std.open(hdr, 'w');

const inc = std.open(tmp + 'test-gen-bindings-members-types.h', 'w');

inc.puts('typedef void *handle_t;\n');
inc.close();

f.puts('#include "test-gen-bindings-members-types.h"\nstruct box { handle_t opaque; void *plain; };\n');
f.close();

const p = std.popen(['qjsm', root + 'tools/gen-bindings.js', '--no-cache', '--structs', '-o', tmp + name, hdr, '2>&1'].join(' '), 'r');

p.readAsString();
p.close();

const m = await import('../.tmp/' + name);

await tests({
  'a member of a void pointer typedef is a pointer, not bytes'() {
    const b = new m.box();

    eq(null, b.opaque);

    b.opaque = 0x1234;
    eq(0x1234, b.opaque);
    eq(null, b.plain);
  },
});
