import * as std from 'std';
import * as os from 'os';
import { realpath } from 'os';
import { tests, eq, assert } from './tinytest.js';

const root = scriptArgs[0].replace(/[^/]*$/, '') + '../';
const tmp = root + '.tmp/';

function sh(cmd) {
  const p = std.popen(cmd + ' 2>&1', 'r');
  const out = p.readAsString();
  p.close();
  return out;
}

sh('mkdir -p ' + tmp);
sh('clang++ -shared -fPIC -std=c++17 -o ' + tmp + 'libvirt.so ' + root + 'tests/cxx/virt.cpp');

const lib = realpath(tmp + 'libvirt.so')[0];

function generate(name, ...flags) {
  const out = sh(['qjsm', root + 'tools/gen-bindings.js', '--no-cache', '--std=c++17', ...flags, '--library=' + lib, '-o', tmp + name, root + 'tests/cxx/virt.hpp'].join(' '));

  assert(std.loadFile(tmp + name) !== null, 'no module written, output was:\n' + out);
  return import('../.tmp/' + name);
}

/* drops 50 objects made with new, deletes one; prints [still alive, destroyed] */
const probe = tmp + 'test-gen-bindings-finalize.probe.mjs';
const out = std.open(probe, 'w');

out.puts(`const file = globalThis.Deno ? Deno.args[0] : globalThis.process ? process.argv[2] : scriptArgs[1];
const m = await import(new URL(file, import.meta.url));
const gc = globalThis.Deno ? globalThis.gc : globalThis.Bun ? () => Bun.gc(true) : globalThis.gc ?? (await import('std')).gc;
const later = globalThis.setTimeout ?? (await import('os')).setTimeout;
const alive = m.Animal.alive(), dtors = m.dog_dtors();
(() => { for(let i = 0; i < 50; i++) new m.Dog(); })();
new m.Dog().delete();
for(let i = 0; i < 20; i++) { gc(); await new Promise(r => later(r, 1)); }
console.log(JSON.stringify([m.Animal.alive() - alive, m.dog_dtors() - dtors]));
`);
out.close();

/* a node that has node:ffi (Node 26): the one on PATH, else the newest under nvm */
const nodes = ['node', ...sh('ls -d $HOME/.nvm/versions/node/v2[6-9]*/bin/node').split('\n').filter(Boolean).reverse()];
const nodeBin = nodes.find(n => sh(n + " -e \"require('node:ffi')\" --disable-warning=ExperimentalWarning && echo ffi").trim().endsWith('ffi'));
const have = cmd => sh('command -v ' + cmd).trim() !== '';

/* target -> command line that runs the probe, undefined if not installed */
const runtimes = {
  bun: have('bun') ? 'bun' : undefined,
  deno: have('deno') ? 'deno run -A --v8-flags=--expose-gc' : undefined,
  node: nodeBin && nodeBin + ' --expose-gc --experimental-ffi --disable-warning=ExperimentalWarning',
};

const plain = await generate('test-gen-bindings-finalize.plain.js');
const fin = await generate('test-gen-bindings-finalize.fin.js', '--finalize');

/* A finalization callback runs on a later turn of the event loop, not inside
 * the collection. */
async function settle() {
  for(let i = 0; i < 2; i++) {
    std.gc();
    await new Promise(r => os.setTimeout(r, 0));
  }
}

const drop = (m, n, cls = 'Dog') => {
  for(let i = 0; i < n; i++) new m[cls]();
};

await tests({
  'without --finalize a dropped object is not destroyed: only delete() does that'() {
    const alive = plain.Animal.alive();

    drop(plain, 3);

    return settle().then(() => eq(alive + 3, plain.Animal.alive()));
  },

  'with --finalize a dropped object is destroyed when collected, through the derived destructor'() {
    const alive = fin.Animal.alive();
    const dtors = fin.dog_dtors();

    drop(fin, 4);
    eq(alive + 4, fin.Animal.alive());

    return settle().then(() => {
      eq(alive, fin.Animal.alive());
      eq(dtors + 4, fin.dog_dtors());
    });
  },

  'a class that inherits its virtual destructor is destroyed too'() {
    const alive = fin.Animal.alive();

    drop(fin, 3, 'Bird');
    eq(alive + 3, fin.Animal.alive());

    return settle().then(() => eq(alive, fin.Animal.alive()));
  },

  '--finalize destroys dropped objects under bun, deno and node too'() {
    for(const [target, run] of Object.entries(runtimes)) {
      if(!run) continue;

      const name = 'test-gen-bindings-finalize.' + target + '.mjs';

      sh(['qjsm', root + 'tools/gen-bindings.js', '--no-cache', '--std=c++17', '--finalize', '--target=' + target, '--library=' + lib, '-o', tmp + name, root + 'tests/cxx/virt.hpp'].join(' '));
      eq('[0,51]', sh(run + ' ' + probe + ' ./' + name).trim(), target);
    }
  },

  'an object that is still referenced is left alone'() {
    const alive = fin.Animal.alive();
    const keep = new fin.Dog();

    return settle().then(() => {
      eq(alive + 1, fin.Animal.alive());
      eq(4, keep.legs());
      keep.delete();
    });
  },

  'delete() destroys at once and the collector does not destroy it again'() {
    const alive = fin.Animal.alive();
    const dtors = fin.dog_dtors();
    const d = new fin.Dog();

    d.delete();
    eq(dtors + 1, fin.dog_dtors());
    eq(alive, fin.Animal.alive());

    return settle().then(() => eq(dtors + 1, fin.dog_dtors()));
  },

  'a deleted object stays safe to touch until it is collected'() {
    const d = new fin.Dog();

    d.delete();
    eq(true, d instanceof ArrayBuffer && d.byteLength > 0);
    assert(d.ptr !== undefined, 'the address is still readable');

    let threw = null;

    try {
      d.legs();
    } catch(e) {
      threw = e;
    }

    assert(threw !== null, 'calling a deleted object throws');
  },

  'at() never finalizes: it wraps memory it does not own'() {
    const alive = fin.Animal.alive();
    const dtors = fin.dog_dtors();

    for(let i = 0; i < 3; i++) fin.Animal.at(fin.make_animal(1));

    return settle().then(() => {
      eq(alive + 3, fin.Animal.alive());
      eq(dtors, fin.dog_dtors());
    });
  },

  'an object of a JS subclass is finalized as its C++ class'() {
    class Pup extends fin.Dog {}

    const alive = fin.Animal.alive();
    const dtors = fin.dog_dtors();
    const p = new Pup();

    assert(p instanceof Pup && p instanceof fin.Dog && p instanceof ArrayBuffer, 'the prototype chain is kept');
    eq(4, p.legs());

    for(let i = 0; i < 2; i++) new Pup();

    return settle().then(() => {
      // p itself is still in scope
      eq(alive + 1, fin.Animal.alive());
      eq(dtors + 2, fin.dog_dtors());
      p.delete();
    });
  },

  'a constructor that fails leaves nothing behind'() {
    const alive = fin.Animal.alive();

    for(let i = 0; i < 3; i++) {
      let threw = null;

      try {
        new fin.Dog(1, 2, 3);
      } catch(e) {
        threw = e;
      }

      assert(threw instanceof TypeError, 'no overload takes three arguments');
    }

    return settle().then(() => eq(alive, fin.Animal.alive()));
  },

  '--api is not an option any more: only the CFunction output is made'() {
    const out = sh(['qjsm', root + 'tools/gen-bindings.js', '--no-cache', '--std=c++17', '--api=define', root + 'tests/cxx/virt.hpp'].join(' '));

    assert(/unknown option: --api=define/.test(out), out);
  },
});
