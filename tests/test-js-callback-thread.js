import { tests, eq, assert } from './tinytest.js';
import { dlsym, CFunction, JSCallback, ptr, RTLD_DEFAULT } from 'ffi';
import * as os from 'os';
import * as std from 'std';

const create = CFunction({ ptr: dlsym(RTLD_DEFAULT, 'pthread_create'), args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' });
const join = CFunction({ ptr: dlsym(RTLD_DEFAULT, 'pthread_join'), args: ['u64', 'ptr'], returns: 'i32' });

/* runs cb(arg) on new threads and waits for them to end */
function onThreads(cb, ...args) {
  const ids = args.map(arg => {
    const id = new BigUint64Array(1);
    eq(0, create(ptr(id), null, cb.ptr, arg));
    return id[0];
  });

  for(const id of ids) join(id, null);
}

const sleep = ms => new Promise(resolve => os.setTimeout(resolve, ms));

/* runs `source` under qjsm with a time limit; returns its output and
 * "exit N", 124 when the limit killed it */
function run(source) {
  const file = './.test-js-callback-thread-' + os.getpid() + '.js';
  const f = std.open(file, 'w');

  f.puts("import { JSCallback } from 'ffi';\nconst cb = new JSCallback(() => 0, { threadsafe: true });\n" + source);
  f.close();

  const p = std.popen('timeout 3 qjsm ' + file + ' 2>&1; echo "exit $?"', 'r');
  const out = p.readAsString();

  p.close();
  os.remove(file);
  return out;
}

await tests({
  async 'a foreign call without threadsafe is dropped, not run'() {
    let ran = 0;
    const cb = new JSCallback(() => (ran++, 7), { args: ['ptr'], returns: 'ptr' });

    onThreads(cb, 1, 2);
    await sleep(20);
    eq(0, ran);
    eq(0, cb.called);
    eq(2, cb.dropped);
    cb.close();
  },

  'a threadsafe callback refuses a class pointer argument'() {
    class Point extends ArrayBuffer {
      static size = 8;
    }

    let e;

    try {
      new JSCallback(() => {}, { args: [Point], threadsafe: true });
    } catch(err) {
      e = err;
    }

    assert(e instanceof TypeError, 'expected TypeError, got ' + e);
  },

  'ref() and unref() return the count, 0 without threadsafe or once closed'() {
    const cb = new JSCallback(() => 0, { threadsafe: true });

    eq(2, cb.ref());
    eq(1, cb.unref());
    eq(0, cb.unref());
    eq(0, cb.unref());
    cb.close();
    eq(0, cb.ref());

    const plain = new JSCallback(() => 0);

    eq(0, plain.ref());
    eq(0, plain.unref());
    plain.close();
  },

  'an open threadsafe callback keeps the process alive until unref() or close()'() {
    eq('exit 124\n', run(''));
    eq('exit 0\n', run('cb.unref();'));
    eq('exit 0\n', run('cb.close();'));
    eq('exit 124\n', run('cb.unref();\ncb.ref();'));
  },

  async 'calls queued while unref\'ed run after ref()'() {
    let calls = 0;
    const cb = new JSCallback(() => void calls++, { args: ['ptr'], threadsafe: true });

    cb.unref();
    onThreads(cb, 1, 2);
    await sleep(20);
    eq(0, calls);
    cb.ref();
    await sleep(20);
    eq(2, calls);
    cb.close();
  },

  async 'calls from other threads run later on the JS thread'() {
    const got = [];
    const cb = new JSCallback(a => void got.push(a), { args: ['ptr'], threadsafe: true });

    onThreads(cb, ...Array.from({ length: 100 }, (_, i) => i + 1));
    eq(0, got.length);
    await sleep(50);
    cb.close();

    eq(100, got.length);
    eq(5050, got.reduce((a, b) => a + b));
  },

  /* the joined cases above post while the JS thread is blocked; this one
   * posts while it allocates */
  async 'calls arrive while JS is allocating'() {
    const got = new Set();
    const keep = [];
    const cb = new JSCallback(i => void got.add(i), { args: ['i64_fast'], threadsafe: true });
    const ids = [];

    for(let i = 0; i < 200; i++) {
      const id = new BigUint64Array(1);

      eq(0, create(ptr(id), null, cb.ptr, i));
      ids.push(id[0]);

      for(let j = 0; j < 500; j++) keep.push({ i, j, s: String(j) });
      if(keep.length > 5000) keep.length = 0;
    }

    for(let n = 0; got.size < 200 && n < 1000; n++) await sleep(5);
    for(const id of ids) join(id, null);
    cb.close();

    eq(200, got.size);
  },

  async 'a cstring argument is copied'() {
    const text = new Uint8Array([104, 105, 0]);
    let got;
    const cb = new JSCallback(s => (got = s), { args: ['cstring'], threadsafe: true });

    onThreads(cb, ptr(text));
    text[0] = 120;
    await sleep(20);
    cb.close();

    eq('hi', got);
  },

  async 'close() in fn drops the queued calls'() {
    let calls = 0;
    const cb = new JSCallback(() => (calls++, cb.close()), { args: ['ptr'], threadsafe: true });

    onThreads(cb, 1, 2, 3);
    await sleep(20);

    eq(1, calls);
    eq(null, cb.ptr);
  },

  async 'what fn throws is kept in .exception'() {
    const cb = new JSCallback(
      () => {
        throw new RangeError('boom');
      },
      { args: ['ptr'], threadsafe: true },
    );

    onThreads(cb, 1);
    await sleep(20);
    assert(cb.exception instanceof RangeError);
    cb.close();
  },

  'a call on the JS thread runs at once'() {
    const cb = new JSCallback(() => 5, { returns: 'i32', threadsafe: true });

    eq(5, CFunction({ ptr: cb.ptr, returns: 'i32' })());
    cb.close();
  },
});
