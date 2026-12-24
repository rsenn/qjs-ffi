#include "view-source.h"
#include "c-function.h"
#include "ffi-type.h"
#include <cutils.h>
#include <string.h>

static void
put(DynBuf* d, const char* s) {
  dbuf_put(d, (const uint8_t*)s, strlen(s));
}

static void
put_uint(DynBuf* d, unsigned n) {
  if(n >= 10)
    put_uint(d, n / 10);

  dbuf_putc(d, '0' + n % 10);
}

/* appends the C type of a libffi type; a struct lists its members.
 * a name ends in a blank or a '*', ready for an identifier */
static void
put_type(DynBuf* d, const ffi_type* t) {
  static const struct {
    const ffi_type* type;
    const char* name;
  } names[] = {
      {&ffi_type_void, "void "},        {&ffi_type_sint8, "int8_t "},   {&ffi_type_uint8, "uint8_t "},
      {&ffi_type_sint16, "int16_t "},   {&ffi_type_uint16, "uint16_t "}, {&ffi_type_sint32, "int32_t "},
      {&ffi_type_uint32, "uint32_t "},  {&ffi_type_sint64, "int64_t "},  {&ffi_type_uint64, "uint64_t "},
      {&ffi_type_float, "float "},      {&ffi_type_double, "double "},   {&ffi_type_pointer, "void *"},
  };

  if(t->type == FFI_TYPE_STRUCT) {
    put(d, "struct { ");

    for(int i = 0; t->elements[i]; i++) {
      put_type(d, t->elements[i]);
      dbuf_putc(d, 'm');
      put_uint(d, i);
      put(d, "; ");
    }

    put(d, "} ");
    return;
  }

  for(size_t i = 0; i < countof(names); i++)
    if(names[i].type == t) {
      put(d, names[i].name);
      return;
    }
}

/* the kinds whose C type the libffi type does not tell */
static void
put_kind(DynBuf* d, int kind, const ffi_type* t) {
  if(kind == K_BOOL)
    put(d, "bool ");
  else if(kind == K_CSTRING)
    put(d, "const char *");
  else
    put_type(d, t);
}

static void
put_params(DynBuf* d, const FFISignature* sig, int variadic) {
  dbuf_putc(d, '(');

  for(int i = 0; i < sig->argc; i++) {
    if(i)
      put(d, ", ");

    put_kind(d, sig->arg_kind[i], sig->arg_types[i]);
    dbuf_putc(d, 'a');
    put_uint(d, i);
  }

  if(variadic)
    put(d, sig->argc ? ", ..." : "...");
  else if(!sig->argc)
    put(d, "void");

  dbuf_putc(d, ')');
}

/* appends the prototype of a function spec, or with no name the pointer
 * type of a callback.
 *
 *   returns  0, or -1 with an exception pending
 */
static int
put_function(JSContext* ctx, DynBuf* d, const char* name, JSValueConst spec) {
  FFISignature sig;
  int variadic = 0;

  if(ffi_sig_parse(ctx, &sig, spec, JS_UNDEFINED))
    return -1;

  if(JS_IsObject(spec)) {
    JSValue v = JS_GetPropertyStr(ctx, spec, "variadic");

    variadic = JS_ToBool(ctx, v) > 0;
    JS_FreeValue(ctx, v);
  }

  put_kind(d, sig.ret_kind, sig.ret_type);

  if(name) {
    put(d, name);
    put_params(d, &sig, variadic);
    dbuf_putc(d, ';');
  } else {
    put(d, "(*)");
    put_params(d, &sig, variadic);
  }

  ffi_sig_free(JS_GetRuntime(ctx), &sig);
  return 0;
}

/* appends `#define X 4096` or `enum X { RED = 0, BLUE = 4 };` */
static int
put_constant(JSContext* ctx, DynBuf* d, const char* name, JSValueConst value, JSValueConst members) {
  if(JS_IsUndefined(members)) {
    const char* s = JS_ToCString(ctx, value);

    if(!s)
      return -1;

    put(d, "#define ");
    put(d, name);
    dbuf_putc(d, ' ');
    put(d, s);
    JS_FreeCString(ctx, s);
    return 0;
  }

  JSPropertyEnum* tab = NULL;
  uint32_t len = 0;
  int ret = 0;

  if(JS_GetOwnPropertyNames(ctx, &tab, &len, members, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY))
    return -1;

  put(d, "enum ");
  put(d, name);
  put(d, " { ");

  for(uint32_t i = 0; i < len; i++) {
    const char* key = JS_AtomToCString(ctx, tab[i].atom);
    JSValue v = JS_GetProperty(ctx, members, tab[i].atom);
    const char* s = JS_ToCString(ctx, v);

    if(key && s) {
      if(i)
        put(d, ", ");

      put(d, key);
      put(d, " = ");
      put(d, s);
    } else {
      ret = -1;
    }

    if(key)
      JS_FreeCString(ctx, key);
    if(s)
      JS_FreeCString(ctx, s);

    JS_FreeValue(ctx, v);
    JS_FreeAtom(ctx, tab[i].atom);
  }

  js_free(ctx, tab);
  put(d, " };");
  return ret;
}

/* appends the declaration for one entry of a symbols object */
static int
put_symbol(JSContext* ctx, DynBuf* d, const char* name, JSValueConst spec) {
  if(!JS_IsObject(spec))
    return put_function(ctx, d, name, spec);

  JSValue value = JS_GetPropertyStr(ctx, spec, "value"), members = JS_GetPropertyStr(ctx, spec, "enum");
  JSValue type = JS_GetPropertyStr(ctx, spec, "type");
  int ret;

  if(!JS_IsUndefined(value) || !JS_IsUndefined(members)) {
    ret = put_constant(ctx, d, name, value, members);
  } else if(!JS_IsUndefined(type)) {
    JSValue options = JS_NewObject(ctx);
    FFISignature sig;

    JS_SetPropertyStr(ctx, options, "returns", JS_DupValue(ctx, type));

    if(!(ret = ffi_sig_parse(ctx, &sig, options, JS_UNDEFINED))) {
      put(d, "extern ");
      put_kind(d, sig.ret_kind, sig.ret_type);
      put(d, name);
      dbuf_putc(d, ';');
      ffi_sig_free(JS_GetRuntime(ctx), &sig);
    }

    JS_FreeValue(ctx, options);
  } else {
    ret = put_function(ctx, d, name, spec);
  }

  JS_FreeValue(ctx, value);
  JS_FreeValue(ctx, members);
  JS_FreeValue(ctx, type);
  return ret;
}

/* the text of `d` as a string; frees `d` */
static JSValue
take_string(JSContext* ctx, DynBuf* d, int failed) {
  JSValue ret = failed ? JS_EXCEPTION
                : dbuf_error(d) ? JS_ThrowOutOfMemory(ctx)
                                : JS_NewStringLen(ctx, (const char*)d->buf, d->size);

  dbuf_free(d);
  return ret;
}

JSValue
js_viewsource(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  DynBuf d;

  if(argc < 1 || !JS_IsObject(argv[0]))
    return JS_ThrowTypeError(ctx, "viewSource: argument 1 must be an object");

  if(argc > 1 && JS_ToBool(ctx, argv[1]) > 0) {
    dbuf_init(&d);
    int failed = put_function(ctx, &d, NULL, argv[0]);
    return take_string(ctx, &d, failed);
  }

  JSPropertyEnum* tab = NULL;
  uint32_t len = 0;

  if(JS_GetOwnPropertyNames(ctx, &tab, &len, argv[0], JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY))
    return JS_EXCEPTION;

  JSValue ret = JS_NewArray(ctx);

  for(uint32_t i = 0; i < len; i++) {
    if(!JS_IsException(ret)) {
      const char* name = JS_AtomToCString(ctx, tab[i].atom);
      JSValue spec = JS_GetProperty(ctx, argv[0], tab[i].atom);
      int failed = !name || JS_IsException(spec);

      dbuf_init(&d);

      if(!failed)
        failed = put_symbol(ctx, &d, name, spec);

      JSValue line = take_string(ctx, &d, failed);

      if(JS_IsException(line)) {
        JS_FreeValue(ctx, ret);
        ret = JS_EXCEPTION;
      } else {
        JS_SetPropertyUint32(ctx, ret, i, line);
      }

      if(name)
        JS_FreeCString(ctx, name);

      JS_FreeValue(ctx, spec);
    }

    JS_FreeAtom(ctx, tab[i].atom);
  }

  js_free(ctx, tab);
  return ret;
}
