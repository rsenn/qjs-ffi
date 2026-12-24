#ifndef QJSFFI_JS_CALLBACK_THREAD_H
#define QJSFFI_JS_CALLBACK_THREAD_H

#include <ffi.h>
#include <quickjs-compat.h>
#include <stdint.h>
#include "ffi-type.h"

/* the queue of a threadsafe JSCallback: a call made on a foreign thread
 * is copied here and run later by the JS thread, which a pipe watched with
 * os.setReadHandler() wakes. the watch keeps the event loop alive until
 * the queue is closed. */
typedef struct CallbackQueue CallbackQueue;

/* one queued call */
typedef struct CallbackMessage {
  struct CallbackMessage* next;
  int argc;
  uint32_t strings; /* bit i: slot[i] is a string copy to free */
  uint64_t slot[FFI_MAX_ARGS];
} CallbackMessage;

/* identifies the calling thread; distinct among running threads */
uintptr_t js_callback_thread_id(void);

/* a queue.
 *
 *   returns  the queue, or NULL with an exception pending (TypeError where
 *            unsupported, InternalError if the pipe fails)
 */
CallbackQueue* js_callback_queue_new(JSContext*);

/* registers `handler` to run on the JS thread while calls are queued.
 *
 *   returns  0, or -1 with an exception pending
 */
int js_callback_queue_listen(JSContext*, CallbackQueue* q, JSValueConst handler);

/* copies the arguments of a native call into the queue and wakes the JS
 * thread; does nothing once closed. safe on any thread, no QuickJS calls.
 *
 *   const FFISignature*  sig   the argument types; read under the lock
 *   void**               args  libffi's argument pointers
 *
 *   returns  0, or -1 if the call is lost for lack of memory
 */
int js_callback_queue_post(CallbackQueue* q, const FFISignature* sig, void** args);

/* the oldest queued call, or NULL; free it with js_callback_message_free() */
CallbackMessage* js_callback_queue_take(CallbackQueue* q);

void js_callback_message_free(CallbackMessage* m);

/* drops the queued calls and stops the watch; idempotent.
 *
 *   JSContext*  ctx  NULL while the runtime is being freed: no JS is run
 */
void js_callback_queue_close(JSContext* ctx, CallbackQueue* q);

void js_callback_queue_free(CallbackQueue* q);

#endif /* defined(QJSFFI_JS_CALLBACK_THREAD_H) */
