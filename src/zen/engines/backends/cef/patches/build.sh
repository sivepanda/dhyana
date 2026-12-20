#!/bin/sh
# Dhanya patched CEF: build libcef + what the minimal distribution needs.
# Shared host: low priority, -j10, one link at a time (concurrent_links=1 in GN_DEFINES).
# The patched objects go first so compile errors show up early.
cd "$(dirname "$0")"
. ./gn-env.sh
cd chromium_git/chromium/src
O=out/Release_GN_x64
nice -n 15 ionice -c3 autoninja -j 10 -C $O \
  obj/cef/libcef_static/device_chooser.o obj/cef/libcef_static/chrome_browser_main_extra_parts_cef.o \
  obj/chrome/browser/ui/views/permissions/impl/chooser_bubble_ui.o obj/chrome/browser/usb/impl/web_usb_chooser_desktop.o \
  obj/chrome/browser/hid/impl/chrome_hid_delegate.o obj/chrome/browser/serial/impl/web_serial_chooser_desktop.o \
  obj/chrome/browser/bluetooth/impl/chrome_bluetooth_delegate_impl_client.o \
  obj/cef/libcef/device_chooser_cpptoc.o obj/cef/libcef/permission_handler_ctocpp.o \
  obj/cef/libcef_dll_wrapper/device_chooser_ctocpp.o obj/cef/libcef_dll_wrapper/permission_handler_cpptoc.o || exit $?
echo "=== patched objects OK"
exec nice -n 15 ionice -c3 autoninja -j 10 -C $O cefsimple chrome_sandbox
