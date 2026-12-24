#include "js-callback.h"
#include "js-helpers.h"
#include <cutils.h>

JSClassID js_callback_class_id;
static JSValue js_callback_proto;

static struct list_head callback_list;

/* the exception a callback threw inside the CFunction call now running on
 * this thread, if any: the first one wins. */
static __thread JSValue pending_exception;
static __thread int pending_set;
static __thread int call_depth;

void
js_callback_scope_begin(CallbackScope* scope) {
  scope->outer = pending_exception;
  scope->outer_set = pending_set;
  pending_exception = JS_UNDEFINED;
  pending_set = 0;
  call_depth++;
}

int
js_callback_scope_end(CallbackScope* scope, JSValue* thrown) {
  int set = pending_set;

  *thrown = pending_exception;
  pending_exception = scope->outer;
  pending_set = scope->outer_set;
  call_depth--;
  return set;
}

/* keeps the exception now pending in `ctx` as cl->exception, and for the
 * call that is running to throw; with no call running it stays in
 * cl->exception only. */
static void
callback_threw(JSContext* ctx, JSCallback* cl) {
  JSValue e = JS_GetException(ctx);

  JS_FreeValue(ctx, cl->exception);
  cl->exception = JS_DupValue(ctx, e);

  if(call_depth > 0 && !pending_set) {
    pending_exception = e;
    pending_set = 1;
  } else {
    JS_FreeValue(ctx, e);
  }
}

/* converts the JS function's return value into the native return slot.
 *
 * an integer narrower than a word is written as a full ffi_arg, sign- or
 * zero-extended: libffi closures require it, and a narrower write
 * corrupts the return register. arguments keep their declared size.
 *
 *   returns  0, or -1 with an exception pending
 */
static int
js_to_native_ret(JSContext* ctx, int kind, void* ret, JSValueConst v) {
  int64_t i64 = 0;
  double d = 0;

  switch(kind) {
    case K_VOID: return 0;
    case K_BOOL: *(ffi_arg*)ret = (ffi_arg)(JS_ToBool(ctx, v) > 0); return 0;

    case K_F32:
      if(JS_ToFloat64(ctx, &d, v))
        return -1;

      *(float*)ret = (float)d;
      return 0;

    case K_F64:
      if(JS_ToFloat64(ctx, &d, v))
        return -1;

      *(double*)ret = d;
      return 0;
  }

  if(JS_ToInt64Ext(ctx, &i64, v))
    return -1;

  switch(kind) {
    case K_I8: *(ffi_arg*)ret = (ffi_arg)(ffi_sarg)(int8_t)i64; break;
    case K_U8: *(ffi_arg*)ret = (ffi_arg)(uint8_t)i64; break;
    case K_I16: *(ffi_arg*)ret = (ffi_arg)(ffi_sarg)(int16_t)i64; break;
    case K_U16: *(ffi_arg*)ret = (ffi_arg)(uint16_t)i64; break;
    case K_I32: *(ffi_arg*)ret = (ffi_arg)(ffi_sarg)(int32_t)i64; break;
    case K_U32: *(ffi_arg*)ret = (ffi_arg)(uint32_t)i64; break;
    case K_I64:
    case K_I64_FAST: *(int64_t*)ret = i64; break;
    case K_U64:
    case K_U64_FAST: *(uint64_t*)ret = (uint64_t)i64; break;
    case K_POINTER:
    case K_CSTRING: *(void**)ret = (void*)(intptr_t)i64; break;
  }

  return 0;
}

static JSCallback*
callback_dup(JSCallback* cl) {
  ++cl->ref_count;
  return cl;
}

static void js_callback_free(JSRuntime* rt, JSCallback* cl);
static void js_callback_close_cl(JSContext* ctx, JSCallback* cl);

/* counts a foreign call that is not delivered; warns on the first one */
static void
callback_dropped(JSCallback* cl) {
  static int warned;

  __atomic_add_fetch(&cl->dropped, 1, __ATOMIC_RELAXED);

  if(!__atomic_exchange_n(&warned, 1, __ATOMIC_RELAXED))
    fputs("qjs-ffi: JSCallback call from a foreign thread dropped (see the threadsafe option)\n", stderr);
}

/* the libffi closure trampoline, which native code calls through
 * cl->code: converts the arguments, calls the JS function, converts
 * the result back. an exception is kept in cl->exception and thrown by
 * the CFunction call that led here (see CallbackScope). */
static void
js_callback_handler(ffi_cif* cif, void* ret, void** args, void* user_data) {
  JSCallback* cl = user_data;

  /* a foreign thread must not touch the context; C gets 0 back */
  if(cl->owner != js_callback_thread_id()) {
    if(cif->rtype != &ffi_type_void)
      memset(ret, 0, cif->rtype->size > sizeof(ffi_arg) ? cif->rtype->size : sizeof(ffi_arg));

    if(!cl->queue || js_callback_queue_post(cl->queue, &cl->sig, args))
      callback_dropped(cl);

    return;
  }

  JSContext* ctx = cl->ctx;
  JSValue argv[FFI_MAX_ARGS];
  /* fn may close() the callback, which clears cl->sig */
  int i, argc = cl->sig.argc, ret_kind = cl->sig.ret_kind;
  size_t ret_size = cl->sig.ret_size;
  JSValue ret_class = JS_DupValue(ctx, cl->sig.ret_class);

  callback_dup(cl);

  for(i = 0; i < argc; i++)
    argv[i] = cl->sig.arg_kind[i] == K_STRUCT_PTR ? js_struct_view(ctx, cl->sig.arg_class[i], cl->sig.arg_size[i], *(void**)args[i])
                                                  : ffi_native_to_js(ctx, cl->sig.arg_kind[i], args[i]);

  JS_FreeValue(ctx, cl->exception);
  cl->exception = JS_UNDEFINED;

  JSValue r = JS_Call(ctx, cl->func, JS_UNDEFINED, argc, argv);

  for(i = 0; i < argc; i++)
    JS_FreeValue(ctx, argv[i]);

  cl->called++;

  if(JS_IsException(r)) {
    callback_threw(ctx, cl);
    r = JS_UNDEFINED;
  }

  if(ret_kind == K_STRUCT_PTR ? js_struct_arg(ctx, ret_class, ret_size, r, 0, ret) : js_to_native_ret(ctx, ret_kind, ret, r)) {
    callback_threw(ctx, cl);
    memset(ret, 0, sizeof(ffi_arg));
  }

  JS_FreeValue(ctx, r);
  JS_FreeValue(ctx, ret_class);
  js_callback_free(JS_GetRuntime(ctx), cl);
}

static void
js_callback_release(JSContext* ctx, JSCallback* cl) {
  if(cl->queue)
    js_callback_queue_close(ctx, cl->queue);

  if(cl->closure) {
    ffi_closure_free(cl->closure);
    cl->closure = NULL;
    cl->code = NULL;
  }

  ffi_sig_free(JS_GetRuntime(ctx), &cl->sig);
}

static JSValue js_callback_wrap(JSContext* ctx, JSValueConst proto, JSCallback* cl);

/* the read handler of a threadsafe callback: runs one queued call. what fn
 * throws is thrown here, for the event loop to report. */
static JSValue
js_callback_drain(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic, JSValue* data) {
  JSCallback* cl = js_callback_data(data[0]);
  CallbackMessage* m;
  void* args[FFI_MAX_ARGS];
  uint64_t ret[2];

  if(!(m = js_callback_queue_take(cl->queue)))
    return JS_UNDEFINED;

  for(int i = 0; i < m->argc; i++)
    args[i] = &m->slot[i];

  js_callback_handler(&cl->cif, ret, args, cl);
  js_callback_message_free(m);

  return JS_IsUndefined(cl->exception) ? JS_UNDEFINED : JS_Throw(ctx, JS_DupValue(ctx, cl->exception));
}

/* registers the read handler of the queue, which holds a wrapper of the
 * callback and keeps the event loop alive.
 *
 *   returns  0, or -1 with an exception pending
 */
static int
js_callback_watch(JSContext* ctx, JSCallback* cl) {
  JSValue proto = JS_GetClassProto(ctx, js_callback_class_id);
  JSValue obj = js_callback_wrap(ctx, proto, callback_dup(cl));

  JS_FreeValue(ctx, proto);

  if(JS_IsException(obj)) {
    cl->ref_count--;
    return -1;
  }

  JSValue fn = JS_NewCFunctionData(ctx, js_callback_drain, 0, 0, 1, &obj);
  int ret = JS_IsException(fn) ? -1 : js_callback_queue_listen(ctx, cl->queue, fn);

  JS_FreeValue(ctx, fn);
  JS_FreeValue(ctx, obj);
  return ret;
}

/* gives a threadsafe callback its queue, with one ref()
 *
 *   returns  0, or -1 with an exception pending
 */
static int
js_callback_listen(JSContext* ctx, JSCallback* cl) {
  if(!(cl->queue = js_callback_queue_new(ctx)) || js_callback_watch(ctx, cl))
    return -1;

  cl->refs = 1;
  return 0;
}

static JSCallback*
js_callback_new(JSContext* ctx, JSValueConst func_obj, JSValueConst options) {
  JSCallback* cl;

  if(!(cl = js_mallocz(ctx, sizeof(JSCallback))))
    return NULL;

  if(ffi_sig_parse(ctx, &cl->sig, options, JS_UNDEFINED)) {
    js_free(ctx, cl);
    return NULL;
  }

  for(int i = 0; i < cl->sig.argc; i++)
    if(cl->sig.arg_kind[i] == K_BUFFER_LENGTH) {
      JS_ThrowTypeError(ctx, "JSCallback: buffer_length is not supported in a callback");
      ffi_sig_free(JS_GetRuntime(ctx), &cl->sig);
      js_free(ctx, cl);
      return NULL;
    }

  if(ffi_sig_has_struct(&cl->sig)) {
    JS_ThrowTypeError(ctx, "JSCallback: a struct passed or returned by value is not supported");
    ffi_sig_free(JS_GetRuntime(ctx), &cl->sig);
    js_free(ctx, cl);
    return NULL;
  }

  if(JS_IsObject(options)) {
    JSValue threadsafe = JS_GetPropertyStr(ctx, options, "threadsafe");

    cl->threadsafe = JS_ToBool(ctx, threadsafe) > 0;
    JS_FreeValue(ctx, threadsafe);
  }

  /* what a class pointer points to may be gone when a queued call runs */
  for(int i = 0; cl->threadsafe && i < cl->sig.argc; i++)
    if(cl->sig.arg_kind[i] == K_STRUCT_PTR) {
      JS_ThrowTypeError(ctx, "JSCallback: a struct pointer argument is not supported with threadsafe");
      ffi_sig_free(JS_GetRuntime(ctx), &cl->sig);
      js_free(ctx, cl);
      return NULL;
    }

  /* one reference for the JS object, one for being open: a callback lives
   * until close(), as in bun, so a ptr taken from it stays callable */
  cl->ref_count = 2;
  cl->open = 1;
  cl->called = 0;
  cl->ctx = ctx;
  cl->owner = js_callback_thread_id();
  cl->exception = JS_UNDEFINED;
  cl->func = JS_DupValue(ctx, func_obj);

  if(!(cl->closure = ffi_closure_alloc(sizeof(ffi_closure), &cl->code)) ||
     ffi_prep_cif(&cl->cif, FFI_DEFAULT_ABI, cl->sig.argc, cl->sig.ret_type, cl->sig.arg_types) !=
         FFI_OK ||
     ffi_prep_closure_loc(cl->closure, &cl->cif, js_callback_handler, cl, cl->code) != FFI_OK) {
    JS_FreeValue(ctx, cl->func);
    js_callback_release(ctx, cl);
    js_free(ctx, cl);
    return NULL;
  }

  if(!callback_list.next)
    init_list_head(&callback_list);

  list_add(&cl->link, &callback_list);

  if(cl->threadsafe && js_callback_listen(ctx, cl)) {
    js_callback_close_cl(ctx, cl);
    js_callback_free(JS_GetRuntime(ctx), cl);
    return NULL;
  }

  return cl;
}

static void
js_callback_free(JSRuntime* rt, JSCallback* cl) {
  if(--cl->ref_count <= 0) {
    JS_FreeValueRT(rt, cl->func);
    JS_FreeValueRT(rt, cl->exception);

    if(cl->closure)
      ffi_closure_free(cl->closure);

    ffi_sig_free(rt, &cl->sig);

    if(cl->queue)
      js_callback_queue_free(cl->queue);

    list_del(&cl->link);
    js_free_rt(rt, cl);
  }
}

/* close(): frees the trampoline and drops the reference that kept the
 * callback alive. idempotent. */
static void
js_callback_close_cl(JSContext* ctx, JSCallback* cl) {
  if(!cl->open)
    return;

  cl->open = 0;
  cl->refs = 0;
  js_callback_release(ctx, cl);
  js_callback_free(JS_GetRuntime(ctx), cl);
}

static JSValue
js_callback_wrap(JSContext* ctx, JSValueConst proto, JSCallback* cl) {
  JSValue obj = JS_NewObjectProtoClass(ctx, proto, js_callback_class_id);

  if(JS_IsException(obj))
    return JS_EXCEPTION;

  JS_SetOpaque(obj, cl);
  return obj;
}

static JSValue
js_callback_constructor(JSContext* ctx, JSValueConst new_target, int argc, JSValueConst argv[]) {
  JSCallback* cl;
  JSValueConst func_obj = argc > 0 ? argv[0] : JS_UNDEFINED;
  JSValueConst options = argc > 1 ? argv[1] : JS_UNDEFINED;

  if(!JS_IsFunction(ctx, func_obj))
    return JS_ThrowTypeError(ctx, "JSCallback: argument 1 must be a function");

  if(!(cl = js_callback_new(ctx, func_obj, options)))
    return JS_EXCEPTION;

  JSValue proto = JS_GetPropertyStr(ctx, new_target, "prototype");

  if(JS_IsException(proto)) {
    js_callback_close_cl(ctx, cl);
    js_callback_free(JS_GetRuntime(ctx), cl);
    return JS_EXCEPTION;
  }

  JSValue obj = js_callback_wrap(ctx, proto, cl);
  JS_FreeValue(ctx, proto);

  if(JS_IsException(obj)) {
    js_callback_close_cl(ctx, cl);
    js_callback_free(JS_GetRuntime(ctx), cl);
  }

  return obj;
}

static JSValue
js_callback_close(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  JSCallback* cl;

  if(!(cl = js_callback_data2(ctx, this_val)))
    return JS_EXCEPTION;

  js_callback_close_cl(ctx, cl);
  return JS_UNDEFINED;
}

/* cb.ref() (magic 0) and cb.unref() (magic 1): the new count. 0 and no
 * effect for a callback that is closed or not threadsafe. */
static JSValue
js_callback_ref(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  JSCallback* cl;

  if(!(cl = js_callback_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(!cl->open || !cl->queue)
    return JS_NewInt32(ctx, 0);

  if(!magic) {
    if(cl->refs == 0 && js_callback_watch(ctx, cl))
      return JS_EXCEPTION;

    cl->refs++;
  } else if(cl->refs > 0 && --cl->refs == 0) {
    if(js_callback_queue_listen(ctx, cl->queue, JS_NULL))
      return JS_EXCEPTION;
  }

  return JS_NewInt32(ctx, cl->refs);
}

static JSValue
js_callback_tostring(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  JSCallback* cl;
  char buf[64];

  if(!(cl = js_callback_data2(ctx, this_val)))
    return JS_EXCEPTION;

  snprintf(buf, sizeof(buf), "#JSCallback (%p)(*%p)", cl->code, cl);
  return JS_NewString(ctx, buf);
}

enum {
  PROP_LIST,
  PROP_PTR,
  PROP_CALLED,
  PROP_FUNCOBJ,
  PROP_EXCEPTION,
  PROP_THREADSAFE,
  PROP_DROPPED,
};

static JSValue
js_callback_get(JSContext* ctx, JSValueConst this_val, int magic) {
  JSCallback* cl;

  if(magic != PROP_LIST)
    if(!(cl = js_callback_data2(ctx, this_val)))
      return JS_EXCEPTION;

  switch(magic) {
    case PROP_LIST: {
      JSValue ret = JS_NewArray(ctx);
      struct list_head* el;
      uint32_t i = 0;

      if(callback_list.next)
        list_for_each(el, &callback_list) {
          JSValue element = js_callback_wrap(ctx, js_callback_proto,
                                             callback_dup(list_entry(el, JSCallback, link)));
          JS_SetPropertyUint32(ctx, ret, i++, element);
        }

      return ret;
    }

    case PROP_PTR: return js_new_pointer(ctx, cl->code);
    case PROP_CALLED: return JS_NewInt32(ctx, cl->called);
    case PROP_FUNCOBJ: return JS_DupValue(ctx, cl->func);
    case PROP_EXCEPTION: return JS_DupValue(ctx, cl->exception);
    case PROP_THREADSAFE: return JS_NewBool(ctx, cl->threadsafe);
    case PROP_DROPPED: return JS_NewInt32(ctx, __atomic_load_n(&cl->dropped, __ATOMIC_RELAXED));
  }

  return JS_UNDEFINED;
}

static void
js_callback_finalizer(JSRuntime* rt, JSValue val) {
  JSCallback* cl;

  if((cl = JS_GetOpaque(val, js_callback_class_id)))
    js_callback_free(rt, cl);
}

static JSClassDef js_callback_class = {
    .class_name = "JSCallback",
    .finalizer = js_callback_finalizer,
};

/* an open callback holds its function for ever, so when the runtime goes
 * (the prototype, and with it this object, is freed with the context) the
 * callbacks left open are closed, or the function objects would leak. */
static JSClassID js_callback_registry_class_id;

static void
js_callback_registry_finalizer(JSRuntime* rt, JSValue val) {
  struct list_head *el, *next;

  if(!callback_list.next)
    return;

  list_for_each_safe(el, next, &callback_list) {
    JSCallback* cl = list_entry(el, JSCallback, link);

    if(cl->open && JS_GetRuntime(cl->ctx) == rt) {
      cl->open = 0;

      if(cl->queue)
        js_callback_queue_close(NULL, cl->queue);

      if(cl->closure) {
        ffi_closure_free(cl->closure);
        cl->closure = NULL;
        cl->code = NULL;
      }

      ffi_sig_free(rt, &cl->sig);
      js_callback_free(rt, cl);
    }
  }
}

static JSClassDef js_callback_registry_class = {
    .class_name = "JSCallbackRegistry",
    .finalizer = js_callback_registry_finalizer,
};

/* cb[Symbol.toPrimitive](): the function pointer as a Number, 0 once
 * closed, so `+cb` is what to give C. */
static JSValue
js_callback_toprimitive(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  JSCallback* cl;

  if(!(cl = JS_GetOpaque2(ctx, this_val, js_callback_class_id)))
    return JS_EXCEPTION;

  return JS_NewInt64(ctx, (int64_t)(intptr_t)cl->code);
}

static const JSCFunctionListEntry js_callback_proto_funcs[] = {
    JS_CFUNC_DEF("[Symbol.toPrimitive]", 1, js_callback_toprimitive),
    JS_CFUNC_DEF("close", 0, js_callback_close),
    JS_CFUNC_MAGIC_DEF("ref", 0, js_callback_ref, 0),
    JS_CFUNC_MAGIC_DEF("unref", 0, js_callback_ref, 1),
    JS_CFUNC_DEF("toString", 0, js_callback_tostring),
    JS_CGETSET_MAGIC_DEF("ptr", js_callback_get, 0, PROP_PTR),
    JS_CGETSET_MAGIC_DEF("called", js_callback_get, 0, PROP_CALLED),
    JS_CGETSET_MAGIC_DEF("funcObj", js_callback_get, 0, PROP_FUNCOBJ),
    JS_CGETSET_MAGIC_DEF("exception", js_callback_get, 0, PROP_EXCEPTION),
    JS_CGETSET_MAGIC_DEF("threadsafe", js_callback_get, 0, PROP_THREADSAFE),
    JS_CGETSET_MAGIC_DEF("dropped", js_callback_get, 0, PROP_DROPPED),
    JS_PROP_STRING_DEF("[Symbol.toStringTag]", "JSCallback", JS_PROP_CONFIGURABLE),
};

static const JSCFunctionListEntry js_callback_static_funcs[] = {
    JS_CGETSET_MAGIC_DEF("list", js_callback_get, 0, PROP_LIST),
};

/* sets `proto[Symbol.dispose]` to `proto.close`, so `using` works.
 * the symbol is Symbol.dispose, or when the engine has none (QuickJS
 * does not yet) Symbol.for("Symbol.dispose"), as polyfills install it. */
void
js_callback_define_dispose(JSContext* ctx, JSValueConst proto) {
  JSValue global = JS_GetGlobalObject(ctx);
  JSValue Symbol = JS_GetPropertyStr(ctx, global, "Symbol");
  JSValue sym = JS_IsObject(Symbol) ? JS_GetPropertyStr(ctx, Symbol, "dispose") : JS_UNDEFINED;

  if(!JS_IsSymbol(sym) && JS_IsObject(Symbol)) {
    JSValue key = JS_NewString(ctx, "Symbol.dispose");
    JSAtom for_ = JS_NewAtom(ctx, "for");

    JS_FreeValue(ctx, sym);
    sym = JS_Invoke(ctx, Symbol, for_, 1, &key);
    JS_FreeAtom(ctx, for_);
    JS_FreeValue(ctx, key);
  }

  if(JS_IsSymbol(sym)) {
    JSAtom atom = JS_ValueToAtom(ctx, sym);

    JS_DefinePropertyValue(ctx, proto, atom, JS_GetPropertyStr(ctx, proto, "close"),
                           JS_PROP_CONFIGURABLE | JS_PROP_WRITABLE);
    JS_FreeAtom(ctx, atom);
  }

  JS_FreeValue(ctx, sym);
  JS_FreeValue(ctx, Symbol);
  JS_FreeValue(ctx, global);
}

int
js_callback_init(JSContext* ctx, JSModuleDef* m, JSValueConst defaults) {
  JS_NewClassID(JS_GetRuntime(ctx), &js_callback_class_id);
  JS_NewClass(JS_GetRuntime(ctx), js_callback_class_id, &js_callback_class);

  js_callback_proto = JS_NewObject(ctx);
  JS_SetPropertyFunctionList(ctx, js_callback_proto, js_callback_proto_funcs,
                             countof(js_callback_proto_funcs));
  js_callback_define_dispose(ctx, js_callback_proto);

  if(!js_callback_registry_class_id) {
    JS_NewClassID(JS_GetRuntime(ctx), &js_callback_registry_class_id);
    JS_NewClass(JS_GetRuntime(ctx), js_callback_registry_class_id, &js_callback_registry_class);
  }

  JS_DefinePropertyValueStr(ctx, js_callback_proto, "[[open callbacks]]",
                            JS_NewObjectClass(ctx, js_callback_registry_class_id), 0);
  JS_SetClassProto(ctx, js_callback_class_id, js_callback_proto);

  JSValue ctor =
      JS_NewCFunction2(ctx, js_callback_constructor, "JSCallback", 1, JS_CFUNC_constructor, 0);

  JS_SetConstructor(ctx, ctor, js_callback_proto);
  JS_SetPropertyFunctionList(ctx, ctor, js_callback_static_funcs,
                             countof(js_callback_static_funcs));

  if(JS_IsObject(defaults))
    JS_SetPropertyStr(ctx, defaults, "JSCallback", JS_DupValue(ctx, ctor));

  if(m)
    JS_SetModuleExport(ctx, m, "JSCallback", ctor);
  else
    JS_FreeValue(ctx, ctor);

  return 0;
}
