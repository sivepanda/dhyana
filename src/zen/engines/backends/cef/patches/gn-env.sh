# Dhanya's patched CEF: GN arguments (scripts/build-patched-cef.sh).
# A lean release build: official, without LTO, CFI and PGO, no symbols, one
# link at a time. H.264/AAC are on. CEF's gn_args.py turns enable_widevine on
# by itself, so it isn't repeated here.
export GN_DEFINES="is_official_build=true use_thin_lto=false is_cfi=false chrome_pgo_phase=0 symbol_level=0 blink_symbol_level=0 v8_symbol_level=0 use_sysroot=true proprietary_codecs=true ffmpeg_branding=Chrome concurrent_links=1 use_siso=false"
export GN_OUT_CONFIGS=Release_GN_x64
