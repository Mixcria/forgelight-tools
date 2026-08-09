// fx-disasm — disassemble every DXBC shader inside a ForgeLight effect binary.
//
// A .dx11efb is a container, not a shader: it holds the parameter table plus a
// run of independent DXBC blobs, one per shader permutation. D3DDisassemble
// works on a single blob, so the container is scanned for 'DXBC' magic and each
// blob is handed over separately.
//
// Blob length comes from the DXBC header's own totalSize field at +24 rather
// than from scanning forward to the next magic. The bytecode can contain the
// literal bytes 'DXBC' inside a string table, so magic-to-magic would split a
// shader in half and silently disassemble garbage.
//
// D3DCompiler_47.dll is taken from System32. The copies shipped in the game's
// LaunchPad.libs are 43 and 46; both export D3DDisassemble and would work, but
// the system one is the version actually serviced by Windows.

using System;
using System.IO;
using System.Runtime.InteropServices;

[ComImport, Guid("8BA5FB08-5195-40e2-AC58-0D989C3A0102"),
 InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ID3DBlob
{
    [PreserveSig] IntPtr GetBufferPointer();
    [PreserveSig] UIntPtr GetBufferSize();
}

static class Program
{
    [DllImport(@"C:\Windows\System32\D3DCompiler_47.dll", CallingConvention = CallingConvention.StdCall)]
    static extern int D3DDisassemble(IntPtr pSrcData, UIntPtr SrcDataSize, uint Flags,
                                     IntPtr szComments, out ID3DBlob ppDisassembly);

    static int Main(string[] args)
    {
        if (args.Length < 2)
        {
            Console.Error.WriteLine("usage: fx-disasm <effect-binary> <out-dir>");
            return 2;
        }

        string path = args[0], outDir = args[1];
        if (!File.Exists(path)) { Console.Error.WriteLine($"no such file: {path}"); return 2; }

        byte[] file = File.ReadAllBytes(path);
        Directory.CreateDirectory(outDir);
        string stem = Path.GetFileNameWithoutExtension(path);

        int found = 0, ok = 0, failed = 0;
        for (int i = 0; i + 32 <= file.Length; i++)
        {
            if (file[i] != 'D' || file[i+1] != 'X' || file[i+2] != 'B' || file[i+3] != 'C') continue;

            uint total = BitConverter.ToUInt32(file, i + 24);
            if (total < 32 || i + total > file.Length) continue;   // not a real header
            found++;

            byte[] blob = new byte[total];
            Array.Copy(file, i, blob, 0, (int)total);

            GCHandle pin = GCHandle.Alloc(blob, GCHandleType.Pinned);
            try
            {
                int hr = D3DDisassemble(pin.AddrOfPinnedObject(), (UIntPtr)total, 0, IntPtr.Zero,
                                        out ID3DBlob asm);
                if (hr != 0)
                {
                    Console.Error.WriteLine($"  blob {found} @{i} ({total} B): D3DDisassemble failed 0x{hr:X8}");
                    failed++;
                }
                else
                {
                    int n = (int)asm.GetBufferSize();
                    // PtrToStringAnsi over the reported size keeps the trailing
                    // NUL, which makes every output file read as binary to grep.
                    string text = Marshal.PtrToStringAnsi(asm.GetBufferPointer(), n).TrimEnd('\0');
                    string profile = Profile(text);
                    string name = $"{stem}_{found:D2}_{profile}_off{i}.asm";
                    File.WriteAllText(Path.Combine(outDir, name), text);
                    Console.WriteLine($"  {name}  ({total} B DXBC -> {text.Length} B asm)");
                    ok++;
                    Marshal.ReleaseComObject(asm);
                }
            }
            finally { pin.Free(); }

            i += (int)total - 1;    // blobs do not overlap
        }

        Console.WriteLine($"{stem}: {found} DXBC blobs, {ok} disassembled, {failed} failed");
        return failed == 0 && ok > 0 ? 0 : 1;
    }

    /// <summary>Shader profile from the disassembly, e.g. ps_5_0. "unknown" if absent.</summary>
    static string Profile(string asm)
    {
        foreach (string line in asm.Split('\n'))
        {
            string t = line.Trim();
            if (t.Length > 0 && !t.StartsWith("//") &&
                (t.StartsWith("ps_") || t.StartsWith("vs_") || t.StartsWith("gs_") ||
                 t.StartsWith("hs_") || t.StartsWith("ds_") || t.StartsWith("cs_")))
                return t;
        }
        return "unknown";
    }
}
