import { tests, eq, assert } from './tinytest.js';
import { viewSource, FFIType } from 'ffi';

const same = (a, b) => eq(JSON.stringify(a), JSON.stringify(b));

function assertThrows(fn) {
  try {
    fn();
  } catch(e) {
    return e;
  }
  throw new Error('expected to throw');
}

await tests({
  'one declaration per key, in order'() {
    same(['int32_t add(int32_t a0, int32_t a1);', 'void v(void);'], viewSource({ add: { args: ['i32', 'int'], returns: 'i32' }, v: {} }));
  },

  'isCallback gives a pointer type'() {
    eq('void (*)(void *a0, double a1)', viewSource({ args: ['pointer', 'f64'], returns: 'void' }, true));
  },

  'structs, aliases, FFIType numbers and variadics'() {
    same(
      ['void *s(struct { float m0; struct { uint8_t m0; } m1; } a0, const char *a1, bool a2, uint64_t a3, ...);'],
      viewSource({ s: { args: [['f32', ['u8']], 'cstring', 'bool', FFIType.u64], returns: 'ptr', variadic: true } }),
    );
  },

  'variables and constants'() {
    same(['extern int64_t n;', '#define K 4096', 'enum E { A = 0, B = 4 };'], viewSource({ n: { type: 'i64' }, K: { value: 4096 }, E: { enum: { A: 0, B: 4 } } }));
  },

  'a non-object or an unknown type is a TypeError'() {
    assert(assertThrows(() => viewSource(1)) instanceof TypeError);
    assert(assertThrows(() => viewSource({ f: { args: ['nope'] } })) instanceof TypeError);
  },
});
