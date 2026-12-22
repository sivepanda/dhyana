# CEF off-screen rendering spike (Dhanya multi-engine M0).
# Standalone: not part of the Dhanya/Firefox build. See README.md.
cmake_minimum_required(VERSION 3.21)
project(cef_osr_spike C CXX)

set(CMAKE_CONFIGURATION_TYPES Release CACHE STRING "" FORCE)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

set(CEF_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/third_party/cef" CACHE PATH
    "CEF binary distribution (run scripts/fetch-cef.sh)")
if(NOT EXISTS "${CEF_ROOT}/include/cef_version.h")
  message(FATAL_ERROR "CEF not found at ${CEF_ROOT}; run scripts/fetch-cef.sh")
endif()
set(CMAKE_MODULE_PATH ${CMAKE_MODULE_PATH} "${CEF_ROOT}/cmake")
find_package(CEF REQUIRED)
add_subdirectory(${CEF_LIBCEF_DLL_WRAPPER_PATH} libcef_dll_wrapper)

find_package(PkgConfig REQUIRED)
pkg_check_modules(SPIKE_DEPS REQUIRED IMPORTED_TARGET
  gtk+-3.0 glib-2.0 epoxy libdrm gdk-pixbuf-2.0)

set(SPIKE_SRCS
  src/main.cc
  src/app.cc
  src/client.cc
  src/pump.cc
  src/gl_import.cc
  src/scripts.cc
  src/util.cc
)

ADD_LOGICAL_TARGET("libcef_lib" "${CEF_LIB_DEBUG}" "${CEF_LIB_RELEASE}")
set(SPIKE_TARGET cef_spike)
SET_CEF_TARGET_OUT_DIR()
add_executable(${SPIKE_TARGET} ${SPIKE_SRCS})
SET_EXECUTABLE_TARGET_PROPERTIES(${SPIKE_TARGET})
add_dependencies(${SPIKE_TARGET} libcef_dll_wrapper)
target_link_libraries(${SPIKE_TARGET} libcef_lib libcef_dll_wrapper
  ${CEF_STANDARD_LIBS} PkgConfig::SPIKE_DEPS)
# CEF's flags disable RTTI/exceptions; GTK/GLib headers are fine with that.
set_target_properties(${SPIKE_TARGET} PROPERTIES
  INSTALL_RPATH "$ORIGIN" BUILD_WITH_INSTALL_RPATH TRUE)

COPY_FILES("${SPIKE_TARGET}" "${CEF_BINARY_FILES}" "${CEF_BINARY_DIR}" "${CEF_TARGET_OUT_DIR}")
COPY_FILES("${SPIKE_TARGET}" "${CEF_RESOURCE_FILES}" "${CEF_RESOURCE_DIR}" "${CEF_TARGET_OUT_DIR}")
# chrome-sandbox is copied but NOT made setuid; see REPORT.md "Sandbox".

PRINT_CEF_CONFIG()
