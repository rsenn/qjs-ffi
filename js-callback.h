#ifndef QJSFFI_JS_CALLBACK_H
#define QJSFFI_JS_CALLBACK_H

#include <quickjs-compat.h>
#include <list.h>
#include <ffi.h>
#include "ffi-type.h"
#include "js-callback-thread.h"

/* JSCallback: a native function pointer that calls a JS function
 * (bun:ffi's JSCallback).
 *
 * ```js
 * const cb = new JSCallback(fn, { args: ["i32"], returns: "i32" });
 * nativeApi(cb.ptr); // when C calls it, fn runs with the C arguments
 * cb.close();
 * ```
 *
 *   function  fn       receives the native arguments, converted
 *   type[]    args     argument types, default none
 *   type      returns  default "void"
 *   boolean   threadsafe  C may call from any thread, default false
 *
 *   cb.ptr        the function pointer; null once closed
 *   cb.called     how many times C has called it
 *   cb.dropped    calls from a foreign thread that were not delivered
 *   cb.exception  what fn threw in the last call, else undefined
 *   cb.funcObj    fn
 *   cb.ref()      threadsafe: keeps the event loop alive; returns the count
 *   cb.unref()    threadsafe: drops one ref; at 0 calls wait for a ref()
 *   cb.close()    frees the trampoline; same as [Symbol.dispose]
 *
 *   throws  TypeError if fn is not a function, or a threadsafe callback
 *           has a `struct *` argument
 *
 * a threadsafe call from a foreign thread is queued and runs later on the
 * JS thread; C gets 0 back, and the event loop stays alive until unref() or
 * close(). without the option such a call is dropped.
 *
 * each instance owns its ffi_closure and cif, built from `args` and
 * `returns`, so .ptr is a real trampoline.
 */
typedef struct JSCallback {
  int ref_count, called;
  int threadsafe; /* the option, as a boolean */
  CallbackQueue* queue; /* calls from foreign threads; NULL unless threadsafe */
  uintptr_t owner;      /* js_callback_thread_id() of the JS thread */
  int refs;             /* ref() count; the loop is held while above 0 */
  int dropped;          /* foreign calls not delivered; atomic */
  int open;       /* not closed: the callback keeps itself alive until close() */
  JSContext* ctx;
  struct list_head link;
  JSValue exception, func;
  ffi_cif cif;
  ffi_closure* closure;
  void* code;
  FFISignature sig;
} JSCallback;

extern JSClassID js_callback_class_id;

/* exports JSCallback from the module.
 *
 *   JSModuleDef*  m         receives the export; may be NULL
 *   JSValueConst  defaults  if an object, also gets JSCallback (the
 *                           default export)
 */
int js_callback_init(JSContext*, JSModuleDef*, JSValueConst defaults);

/* the exception of a callback that threw during a CFunction call, which
 * the call throws when the native function returns, as in bun. a call
 * opens a scope before ffi_call() and closes it after; calls nest.
 *
 * ```c
 * CallbackScope scope;
 * JSValue thrown;
 *
 * js_callback_scope_begin(&scope);
 * ffi_call(...);
 * if(js_callback_scope_end(&scope, &thrown))
 *   return JS_Throw(ctx, thrown);
 * ```
 *
 *   returns  1 with the exception in *thrown (the caller owns it), else 0
 */
typedef struct {
  JSValue outer;
  int outer_set;
} CallbackScope;

void js_callback_scope_begin(CallbackScope* scope);
int js_callback_scope_end(CallbackScope* scope, JSValue* thrown);

/* sets `proto[Symbol.dispose]` to `proto.close`, so `using` works. */
void js_callback_define_dispose(JSContext*, JSValueConst proto);

static inline JSCallback*
js_callback_data(JSValueConst value) {
  return JS_GetOpaque(value, js_callback_class_id);
}

static inline JSCallback*
js_callback_data2(JSContext* ctx, JSValueConst value) {
  return JS_GetOpaque2(ctx, value, js_callback_class_id);
}

#endif /* defined(QJSFFI_JS_CALLBACK_H) */
