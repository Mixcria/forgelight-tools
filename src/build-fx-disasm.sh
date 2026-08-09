#!/bin/sh
# Builds bin/fx-disasm/fx-disasm.exe.
#
# Framework-dependent on purpose: a self-contained publish drags ~70MB of
# runtime into bin/ for a tool that is a few hundred lines, and the .NET SDK is
# already a prerequisite here.
#
# The tool P/Invokes D3DDisassemble out of C:\Windows\System32\D3DCompiler_47.dll,
# so it is Windows-x64 only and cannot be cross-built.
#
# obj/ and bin/ are redirected out of src/ so the source tree holds only the two
# files that are actually source. Everything the launcher needs — the dll, the
# deps.json and the runtimeconfig.json — has to stay together in bin/fx-disasm/;
# the .exe alone will not run.
#
# Usage: sh build-fx-disasm.sh
set -e

TOOLS=$(cd "$(dirname "$0")/.." && pwd)
WORK=${TMPDIR:-/tmp}/fx-disasm-build

rm -rf "$TOOLS/src/fx-disasm/obj" "$TOOLS/src/fx-disasm/bin"

dotnet publish "$TOOLS/src/fx-disasm/fx-disasm.csproj" \
    -c Release -r win-x64 --self-contained false \
    -p:BaseIntermediateOutputPath="$WORK/obj/" \
    -p:BaseOutputPath="$WORK/bin/" \
    -o "$TOOLS/bin/fx-disasm"

rm -f "$TOOLS/bin/fx-disasm/fx-disasm.pdb"

echo "built $TOOLS/bin/fx-disasm/fx-disasm.exe"
