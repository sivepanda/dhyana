# Dhanya's patched CEF: GN arguments of the build that ships
# (DHANYA_CEF_CONFIG=release in scripts/build-patched-cef.sh).
#
# CEF's own Linux x64 distribution uses
#   is_official_build=true use_sysroot=true symbol_level=1 is_cfi=false
# with Chromium's PGO profiles, which gives ThinLTO, whole-program vtables and
# PGO (https://chromiumembedded.github.io/cef/automated_build_setup.html).
# Differences here, all on purpose:
#   proprietary_codecs, ffmpeg_branding   H.264 and AAC, which stock CEF lacks
#   enable_widevine=false                 see README.md
#   symbol_level=0                        no debug info; the code is the same
#   use_siso                              how it is built, not what
# GN limits links by itself with ThinLTO (concurrent_links is an error then).
# Don't add use_thin_lto=false or chrome_pgo_phase=0: those make it slower.
export GN_DEFINES="is_official_build=true use_sysroot=true symbol_level=0 blink_symbol_level=0 v8_symbol_level=0 is_cfi=false proprietary_codecs=true ffmpeg_branding=Chrome enable_widevine=false use_siso=false"
export GN_OUT_CONFIGS=Release_GN_x64
