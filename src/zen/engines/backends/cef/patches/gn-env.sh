# Dhanya patched CEF: lean release build (see src/zen/engines/backends/cef/patches/).
export GN_DEFINES="is_official_build=true use_thin_lto=false is_cfi=false chrome_pgo_phase=0 symbol_level=0 blink_symbol_level=0 v8_symbol_level=0 use_sysroot=true proprietary_codecs=true ffmpeg_branding=Chrome concurrent_links=1 use_siso=false"
export GN_OUT_CONFIGS=Release_GN_x64
export CEF_ARCHIVE_FORMAT=tar.bz2
export PATH="$HOME/files/dev/cef-src/depot_tools:$PATH"
export DEPOT_TOOLS_UPDATE=0
