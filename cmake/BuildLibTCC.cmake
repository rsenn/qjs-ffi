include(ExternalProject)

# Pinned TinyCC commit (mob branch) - upstream has no tag newer than the 2017
# release_0_9_27, which predates much of the x86_64/aarch64 work.
set(LIBTCC_COMMIT 9db1105c32afd3dcf0c28b8186f08e63c761b2b5)

# Fetches TinyCC's source once into third_party/tinycc. build_libtcc() (below)
# is called against this single checkout once or twice, each call driving its
# own out-of-tree configure && make in a separate BINARY_DIR.
function(checkout_libtcc)
  set(LIBTCC_SOURCE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/tinycc" PARENT_SCOPE)

  if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/third_party/tinycc/libtcc.c")
    find_package(Git REQUIRED)
    message("-- Checking out TinyCC into third_party/tinycc")
    set(dir "${CMAKE_CURRENT_SOURCE_DIR}/third_party/tinycc")
    file(MAKE_DIRECTORY "${dir}")
    execute_process(COMMAND "${GIT_EXECUTABLE}" init -q WORKING_DIRECTORY "${dir}" RESULT_VARIABLE r1)
    execute_process(COMMAND "${GIT_EXECUTABLE}" fetch -q --depth 1 https://github.com/TinyCC/tinycc ${LIBTCC_COMMIT}
                    WORKING_DIRECTORY "${dir}" RESULT_VARIABLE r2)
    execute_process(COMMAND "${GIT_EXECUTABLE}" checkout -q FETCH_HEAD WORKING_DIRECTORY "${dir}" RESULT_VARIABLE r3)
    if(NOT (r1 EQUAL 0 AND r2 EQUAL 0 AND r3 EQUAL 0))
      file(REMOVE_RECURSE "${dir}")
      message(FATAL_ERROR "Failed to checkout TinyCC into third_party/tinycc")
    endif()
  endif()
endfunction(checkout_libtcc)

# build_libtcc(<target> [PIC])
#
# Builds a static libtcc.a (plus libtcc1.a and TinyCC's private headers, which
# the in-memory compiler needs at runtime) from the shared third_party/tinycc
# checkout via ExternalProject_Add. Pass PIC to compile with -fPIC (for linking
# into the quickjs-ffi MODULE); omit it for the quickjs-ffi-static target.
#
# Sets, in the parent scope: <target>_LIBRARY, <target>_INCLUDE_DIR,
# <target>_LIB_DIR (TinyCC's runtime directory: libtcc1.a, include/).
macro(build_libtcc TARGET)
  cmake_parse_arguments(BUILD_LIBTCC "PIC" "" "" ${ARGN})

  checkout_libtcc()

  set(${TARGET}_BINARY_DIR "${CMAKE_CURRENT_BINARY_DIR}/${TARGET}")
  set(${TARGET}_INSTALL_DIR "${${TARGET}_BINARY_DIR}/install")

  if(BUILD_LIBTCC_PIC)
    set(${TARGET}_C_FLAGS "-fPIC")
  else()
    set(${TARGET}_C_FLAGS "")
  endif()
  message("-- Building TinyCC from source (${TARGET}, ${${TARGET}_C_FLAGS})")

  # tcc compiles libtcc1.a against bionic's headers, which #error unless __ANDROID_MIN_SDK_VERSION__ is defined (clang
  # predefines it, tcc does not); --enable-static: tcc's configure defaults to a shared libtcc on Android, the install
  # below wants libtcc.a
  set(_LIBTCC1_FLAGS)
  if(ANDROID)
    if(NOT LIBTCC_ANDROID_API)
      set(LIBTCC_ANDROID_API 24)
    endif(NOT LIBTCC_ANDROID_API)
    set(_LIBTCC1_FLAGS "XFLAGS-unx=-B${LIBTCC_SOURCE_DIR} -D__ANDROID_MIN_SDK_VERSION__=${LIBTCC_ANDROID_API}")
  endif(ANDROID)

  set(_TCC_CC "${CMAKE_C_COMPILER}")
  set(_TCC_CROSS_CONFIGURE)
  set(_TCC_CROSS_MAKE)
  set(_TCC_HOST_STEP)

  # cross: the helpers make runs (c2str, the target tcc) cannot run here, so
  # c2str comes from the host cc and libtcc1.a from the cross compiler
  if(CMAKE_CROSSCOMPILING)
    if(CMAKE_C_COMPILER_TARGET)
      string(APPEND _TCC_CC " --target=${CMAKE_C_COMPILER_TARGET}")
    endif()
    if(CMAKE_SYSROOT)
      string(APPEND _TCC_CC " --sysroot=${CMAKE_SYSROOT}")
    endif()

    set(_TCC_CROSS_CONFIGURE "--cpu=${CMAKE_SYSTEM_PROCESSOR}" "--ar=${CMAKE_AR}")
    if(WIN32)
      list(APPEND _TCC_CROSS_CONFIGURE "--targetos=WIN32")
    elseif(ANDROID)
      list(APPEND _TCC_CROSS_CONFIGURE "--targetos=Android")
    endif()

    foreach(_t arm arm64 i386 x86_64 i386-win32 x86_64-win32 arm64-win32 riscv64)
      list(APPEND _TCC_CROSS_MAKE "${_t}-libtcc1-usegcc=yes")
    endforeach()
    set(_LIBTCC1_FLAGS)
    # tcc's armflush.c calls __arm64_clear_cache undeclared, an error in clang
    string(APPEND ${TARGET}_C_FLAGS " -Wno-implicit-function-declaration")

    find_program(LIBTCC_HOST_CC NAMES cc gcc clang NO_CMAKE_FIND_ROOT_PATH)
    set(_TCC_HOST_STEP COMMAND make -C "${${TARGET}_BINARY_DIR}" c2str.exe "CC=${LIBTCC_HOST_CC}")
  endif()

  set(_TCC_DIRS)
  set(_TCC_INCLUDE_DIR "${${TARGET}_INSTALL_DIR}/include")

  if(WIN32)
    # tcc's windows layout differs; its install puts libtcc.h next to libtcc.a
    set(_TCC_DIRS "--libdir=${${TARGET}_INSTALL_DIR}/lib" "--tccdir=${${TARGET}_INSTALL_DIR}/lib/tcc")
    set(_TCC_INCLUDE_DIR "${${TARGET}_INSTALL_DIR}/lib")
  endif()

  if(MINGW)
    # gas rejects the elf `.type` and `.size` of atomic.S in a PE object; make
    # takes this copy from the build directory before the source one
    file(READ "${LIBTCC_SOURCE_DIR}/lib/atomic.S" _atomic)
    string(REGEX REPLACE "\n[ \t]*\\.(type|size)[ \t][^\n]*" "" _atomic "${_atomic}")
    file(WRITE "${${TARGET}_BINARY_DIR}/lib/atomic.S" "${_atomic}")
  endif()

  ExternalProject_Add(
    "${TARGET}"
    SOURCE_DIR "${LIBTCC_SOURCE_DIR}"
    BINARY_DIR "${${TARGET}_BINARY_DIR}"
    DOWNLOAD_COMMAND ""
    CONFIGURE_COMMAND
      "${LIBTCC_SOURCE_DIR}/configure" "--prefix=${${TARGET}_INSTALL_DIR}"
      "--cc=${_TCC_CC}" ${_TCC_CROSS_CONFIGURE} ${_TCC_DIRS} "--extra-cflags=${${TARGET}_C_FLAGS}"
      --config-bcheck=no --config-backtrace=no --enable-static
    BUILD_COMMAND "${CMAKE_COMMAND}" -E true ${_TCC_HOST_STEP}
    COMMAND make -C "${${TARGET}_BINARY_DIR}" libtcc.a libtcc1.a ${_LIBTCC1_FLAGS} ${_TCC_CROSS_MAKE}
    INSTALL_COMMAND make -C "${${TARGET}_BINARY_DIR}" install ${_TCC_CROSS_MAKE}
    BUILD_BYPRODUCTS "${${TARGET}_INSTALL_DIR}/lib/libtcc.a"
    USES_TERMINAL_CONFIGURE ON
    USES_TERMINAL_BUILD ON)

  set(${TARGET}_LIBRARY "${${TARGET}_INSTALL_DIR}/lib/libtcc.a")
  set(${TARGET}_INCLUDE_DIR "${_TCC_INCLUDE_DIR}")
  set(${TARGET}_LIB_DIR "${${TARGET}_INSTALL_DIR}/lib/tcc")
endmacro(build_libtcc)
