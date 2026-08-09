#!/bin/sh
# Builds bin/cnk-decompress.exe.
#
# The codec matters: ForgeLight .cnk payloads are LZHAM *alpha*, not LZHAM 1.0.
# The two bitstreams are not compatible — 1.0 rejects these files with
# FAILED_BAD_SYNC_BLOCK under every dictionary size and table-update rate, and
# its decoder still carries the commented-out read of the "configuration" bits
# that the alpha compressor actually emits (lzham_lzdecomp.cpp, the block
# labelled "Was written by lzcompressor::send_configuration()"). psemu/cnkdec
# vendors the alpha, so that is what is built here.
#
# Usage: sh build-cnk-decompress.sh [workdir]
set -e

TOOLS=$(cd "$(dirname "$0")/.." && pwd)
WORK=${1:-/tmp/cnk-build}
mkdir -p "$WORK"
cd "$WORK"

[ -d cnkdec ] || git clone --depth 1 https://github.com/psemu/cnkdec.git

# MinGW supplies sprintf_s/vsprintf_s itself, so the vendored definitions
# (guarded only against _MSC_VER) collide. Neutralise that one guard.
sed -i 's|^#ifndef _MSC_VER$|#if 0 // MinGW already provides sprintf_s/vsprintf_s|' \
    cnkdec/lzhamdecomp/lzham_platform.cpp

mkdir -p "$TOOLS/bin"
g++ -O2 -w -o "$TOOLS/bin/cnk-decompress.exe" \
    "$TOOLS/src/cnk-decompress.cpp" \
    cnkdec/lzhamdecomp/*.cpp cnkdec/lzhamcomp/*.cpp cnkdec/lzhamlib/*.cpp \
    -I cnkdec/include -I cnkdec/lzhamdecomp -I cnkdec/lzhamcomp

echo "built $TOOLS/bin/cnk-decompress.exe"
