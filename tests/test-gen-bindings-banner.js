import * as std from 'std';
import { realpath } from 'os';
import { tests, eq } from './tinytest.js';

const root = realpath(scriptArgs[0].replace(/[^/]*$/, '') + './..')[0];
const tmp = root + '/.tmp';

function sh(cmd) {
  const p = std.popen(cmd + ' 2>&1', 'r');
  const out = p.readAsString();
  p.close();
  return out;
}

sh(`mkdir -p ${tmp}`);

const f = std.open(tmp + '/banner.h', 'w');

f.puts('int f(void);\n');
f.close();

// the command in the "regenerate with" banner, run from `cwd`
const command = cwd => (sh(`cd ${cwd} && qjsm ${root}/tools/gen-bindings.js --no-cache ${tmp}/banner.h`).match(/^ \*   (qjsm \S+)/m) || [])[1];

await tests({
  'the banner names the generator relative to the current directory'() {
    eq('qjsm tools/gen-bindings.js', command(root));
  },

  'outside of it the banner has the file name only'() {
    eq('qjsm gen-bindings.js', command(tmp));
  },
});
