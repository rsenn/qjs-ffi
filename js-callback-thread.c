#include "js-callback-thread.h"
#include "js-callback.h"
#include <cutils.h>
#include <stdlib.h>
#include <string.h>

uintptr_t
js_callback_thread_id(void) {
  static __thread char marker;

  return (uintptr_t)&marker;
}

/* quickjs-libc's poll loop watches only the console on windows */
#if !defined(_WIN32) && !defined(__EMSCRIPTEN__) && !defined(__wasi__)

#include <fcntl.h>
#include <pthread.h>
#include <unistd.h>

struct CallbackQueue {
  pthread_mutex_t lock;
  CallbackMessage *head, *tail;
  int fd[2]; /* [0] watched by the JS thread, [1] written to wake it */
  int closed;
};

/* a full pipe means a wake-up is pending already */
static void
queue_wake(CallbackQueue* q) {
  char c = 0;
  ssize_t r = write(q->fd[1], &c, 1);

  (void)r;
}

/* os.setReadHandler, or JS_UNDEFINED. evaluating a module that only
 * re-exports it is synchronous, so no pending job runs in between. */
static JSValue
queue_import_read_handler(JSContext* ctx) {
  static const char* const source[] = {
      "export { setReadHandler } from 'os';",
      "export { setReadHandler } from 'qjs:os';",
  };
  JSValue fn = JS_UNDEFINED;

  for(int i = 0; i < 2 && !JS_IsFunction(ctx, fn); i++) {
    JSValue code = JS_Eval(ctx, source[i], strlen(source[i]), "<ffi:os>",
                           JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);

    if(JS_IsException(code)) {
      JS_FreeValue(ctx, JS_GetException(ctx));
      continue;
    }

    JSModuleDef* m = JS_VALUE_GET_PTR(code);
    JSValue result = JS_EvalFunction(ctx, code);

    if(JS_IsException(result)) {
      JS_FreeValue(ctx, JS_GetException(ctx));
      continue;
    }

    JS_FreeValue(ctx, result);

    JSValue ns = JS_GetModuleNamespace(ctx, m);

    JS_FreeValue(ctx, fn);
    fn = JS_GetPropertyStr(ctx, ns, "setReadHandler");
    JS_FreeValue(ctx, ns);
  }

  return fn;
}

/* os.setReadHandler, imported once per context: a module stays loaded,
 * so the function is kept on the JSCallback prototype */
static JSValue
queue_read_handler(JSContext* ctx) {
  JSValue proto = JS_GetClassProto(ctx, js_callback_class_id);
  JSValue fn = JS_GetPropertyStr(ctx, proto, "[[setReadHandler]]");

  if(!JS_IsFunction(ctx, fn)) {
    JS_FreeValue(ctx, fn);
    fn = queue_import_read_handler(ctx);

    if(JS_IsFunction(ctx, fn))
      JS_DefinePropertyValueStr(ctx, proto, "[[setReadHandler]]", JS_DupValue(ctx, fn), 0);
  }

  JS_FreeValue(ctx, proto);
  return fn;
}

CallbackQueue*
js_callback_queue_new(JSContext* ctx) {
  CallbackQueue* q;
  JSValue fn = queue_read_handler(ctx);
  int ok = JS_IsFunction(ctx, fn);

  JS_FreeValue(ctx, fn);

  if(!ok) {
    JS_ThrowTypeError(ctx, "JSCallback: threadsafe needs os.setReadHandler");
    return NULL;
  }

  if(!(q = calloc(1, sizeof(*q)))) {
    JS_ThrowOutOfMemory(ctx);
    return NULL;
  }

  if(pipe(q->fd)) {
    free(q);
    JS_ThrowInternalError(ctx, "JSCallback: pipe() failed");
    return NULL;
  }

  for(int i = 0; i < 2; i++) {
    fcntl(q->fd[i], F_SETFL, O_NONBLOCK);
    fcntl(q->fd[i], F_SETFD, FD_CLOEXEC);
  }

  pthread_mutex_init(&q->lock, NULL);
  return q;
}

int
js_callback_queue_listen(JSContext* ctx, CallbackQueue* q, JSValueConst handler) {
  JSValue args[2] = {JS_NewInt32(ctx, q->fd[0]), handler};
  JSValue fn = queue_read_handler(ctx);
  JSValue ret = JS_Call(ctx, fn, JS_UNDEFINED, 2, args);

  JS_FreeValue(ctx, fn);

  if(JS_IsException(ret))
    return -1;

  JS_FreeValue(ctx, ret);
  return 0;
}

void
js_callback_message_free(CallbackMessage* m) {
  for(int i = 0; i < m->argc; i++)
    if(m->strings & (1u << i))
      free((void*)(uintptr_t)m->slot[i]);

  free(m);
}

int
js_callback_queue_post(CallbackQueue* q, const FFISignature* sig, void** args) {
  pthread_mutex_lock(&q->lock);

  CallbackMessage* m = q->closed ? NULL : calloc(1, sizeof(*m));
  int lost = !q->closed && !m;

  if(m) {
    m->argc = sig->argc;

    for(int i = 0; i < m->argc; i++) {
      memcpy(&m->slot[i], args[i], sig->arg_types[i]->size < sizeof(m->slot[i]) ? sig->arg_types[i]->size : sizeof(m->slot[i]));

      /* the caller's string may be gone by the time the call runs */
      if(sig->arg_kind[i] == K_CSTRING && *(char**)args[i]) {
        char* copy = strdup(*(char**)args[i]);

        memcpy(&m->slot[i], &copy, sizeof(copy));
        m->strings |= 1u << i;
        lost |= !copy;
      }
    }

    if(lost) {
      js_callback_message_free(m);
    } else {
      if(q->tail)
        q->tail->next = m;
      else
        q->head = m;

      q->tail = m;
      queue_wake(q);
    }
  }

  pthread_mutex_unlock(&q->lock);
  return lost ? -1 : 0;
}

CallbackMessage*
js_callback_queue_take(CallbackQueue* q) {
  char buf[64];
  CallbackMessage* m = NULL;

  pthread_mutex_lock(&q->lock);

  if(!q->closed) {
    while(read(q->fd[0], buf, sizeof(buf)) > 0) {}

    if((m = q->head)) {
      if(!(q->head = m->next))
        q->tail = NULL;
      else
        queue_wake(q); /* one call per wake-up */
    }
  }

  pthread_mutex_unlock(&q->lock);
  return m;
}

void
js_callback_queue_close(JSContext* ctx, CallbackQueue* q) {
  CallbackMessage *m, *next;

  if(q->closed)
    return;

  if(ctx && js_callback_queue_listen(ctx, q, JS_NULL))
    JS_FreeValue(ctx, JS_GetException(ctx));

  pthread_mutex_lock(&q->lock);
  q->closed = 1;

  for(m = q->head; m; m = next) {
    next = m->next;
    js_callback_message_free(m);
  }

  q->head = q->tail = NULL;
  close(q->fd[0]);
  close(q->fd[1]);
  pthread_mutex_unlock(&q->lock);
}

void
js_callback_queue_free(CallbackQueue* q) {
  pthread_mutex_destroy(&q->lock);
  free(q);
}

#else

CallbackQueue*
js_callback_queue_new(JSContext* ctx) {
  JS_ThrowTypeError(ctx, "JSCallback: threadsafe is not supported on this platform");
  return NULL;
}

int
js_callback_queue_listen(JSContext* ctx, CallbackQueue* q, JSValueConst handler) {
  return 0;
}

int
js_callback_queue_post(CallbackQueue* q, const FFISignature* sig, void** args) {
  return 0;
}

CallbackMessage*
js_callback_queue_take(CallbackQueue* q) {
  return NULL;
}

void
js_callback_message_free(CallbackMessage* m) {}

void
js_callback_queue_close(JSContext* ctx, CallbackQueue* q) {}

void
js_callback_queue_free(CallbackQueue* q) {}

#endif
