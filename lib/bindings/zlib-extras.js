import { zlibVersion, deflateInit_, deflateInit2_, inflateInit_, inflateInit2_, inflateBackInit_, z_stream, Z_DEFAULT_COMPRESSION } from './zlib.js';

/* hand-written companion to the generated zlib.js: zlib.h defines these as
 * macros around the *_ functions, passing the library version and
 * sizeof(z_stream), so the generator cannot bind them. */
export * from './zlib.js';

export function deflateInit(strm, level = Z_DEFAULT_COMPRESSION, version = zlibVersion(), stream_size = z_stream.size) {
  return deflateInit_(strm, level, version, stream_size);
}

export function inflateInit(strm, version = zlibVersion(), stream_size = z_stream.size) {
  return inflateInit_(strm, version, stream_size);
}

export function deflateInit2(strm, level, method, windowBits, memLevel, strategy, version = zlibVersion(), stream_size = z_stream.size) {
  return deflateInit2_(strm, level, method, windowBits, memLevel, strategy, version, stream_size);
}

export function inflateInit2(strm, windowBits, version = zlibVersion(), stream_size = z_stream.size) {
  return inflateInit2_(strm, windowBits, version, stream_size);
}

export function inflateBackInit(strm, windowBits, window, version = zlibVersion(), stream_size = z_stream.size) {
  return inflateBackInit_(strm, windowBits, window, version, stream_size);
}
