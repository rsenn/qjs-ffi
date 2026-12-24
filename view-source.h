#ifndef QJSFFI_VIEW_SOURCE_H
#define QJSFFI_VIEW_SOURCE_H

#include <quickjs-compat.h>

/* viewSource: the C declarations a binding stands for (bun:ffi's
 * viewSource, which shows the wrapper code bun generates; there is none
 * here).
 *
 * ```js
 * viewSource({ add: { args: ["i32", "i32"], returns: "i32" } });
 * // ["int32_t add(int32_t a0, int32_t a1);"]
 * viewSource({ args: ["pointer", "f64"] }, true);
 * // "void (*)(void *a0, double a1)"
 * ```
 *
 *   object   symbols     name -> spec, as for dlopen(); with isCallback,
 *                        one spec
 *   boolean  isCallback  default false
 *
 *   returns  string[], one per key in order; with isCallback a string
 *   throws   TypeError for a non-object, or a type a call would refuse
 *
 * nothing is looked up: `ptr` is ignored.
 */
JSValue js_viewsource(JSContext*, JSValueConst this_val, int argc, JSValueConst argv[]);

#endif /* defined(QJSFFI_VIEW_SOURCE_H) */
