// cnk-decompress — unwrap a ForgeLight .cnk container and inflate its payload.
//
// Container layout, measured against H1Z1 Z2_*.cnk (little-endian unless noted):
//
//   0   char[4]   magic             'CNK' + LOD digit, matching _<n>.cnk in the name
//   4   uint32    version           3 in H1Z1
//   8   uint32    uncompressedSize
//   12  uint32    compressedSize    == fileSize - 16, and INCLUDES the trailer below
//   16  byte[]    LZHAM stream      zlib-style 2-byte header, CM=14, dict 2^20
//   end uint32be  uncompressedSize  big-endian repeat of the field at offset 8
//
// Two independent checks fall out of that and are enforced here: the trailer
// must agree with offset 8, and the codec's own output length must agree with
// both. A decode that merely returns without error proves nothing.
//
// The codec is LZHAM *alpha* (as bundled in psemu/cnkdec), not LZHAM 1.0 —
// the bitstreams are not compatible. The alpha's compressor emits a
// send_configuration() bit field that 1.0 dropped, and 1.0 fails these streams
// with FAILED_BAD_SYNC_BLOCK under every dictionary/table-rate combination.

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LZHAM_DEFINE_ZLIB_API
#include "lzham_static_lib.h"

// From the CMF byte: cmf = LZHAM_Z_LZHAM | ((dict_size_log2 - 15) << 4),
// and every H1Z1 chunk measures cmf == 0x5e, so dict_size_log2 == 20.
#define WINDOW_BITS 20

static unsigned rd32le(const unsigned char* p) {
    return (unsigned)p[0]|((unsigned)p[1]<<8)|((unsigned)p[2]<<16)|((unsigned)p[3]<<24);
}
static unsigned rd32be(const unsigned char* p) {
    return ((unsigned)p[0]<<24)|((unsigned)p[1]<<16)|((unsigned)p[2]<<8)|(unsigned)p[3];
}

int main(int argc, char** argv) {
    int quiet = 0;
    const char* in_path = 0;
    const char* out_path = 0;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--quiet")) quiet = 1;
        else if (!in_path) in_path = argv[i];
        else out_path = argv[i];
    }
    if (!in_path || !out_path) {
        fprintf(stderr, "usage: cnk-decompress <in.cnk> <out.bin> [--quiet]\n");
        return 2;
    }

    FILE* f = fopen(in_path, "rb");
    if (!f) { fprintf(stderr, "%s: cannot open\n", in_path); return 1; }
    fseek(f, 0, SEEK_END); long fsize = ftell(f); fseek(f, 0, SEEK_SET);
    if (fsize < 20) { fprintf(stderr, "%s: too short\n", in_path); fclose(f); return 1; }
    unsigned char* in = (unsigned char*)malloc((size_t)fsize);
    if (fread(in, 1, (size_t)fsize, f) != (size_t)fsize) {
        fprintf(stderr, "%s: short read\n", in_path); fclose(f); return 1;
    }
    fclose(f);

    if (memcmp(in, "CNK", 3) != 0) { fprintf(stderr, "%s: bad magic\n", in_path); return 1; }
    int lod = in[3] - '0';
    unsigned version  = rd32le(in + 4);
    unsigned uncSize  = rd32le(in + 8);
    unsigned compSize = rd32le(in + 12);
    unsigned trailer  = rd32be(in + fsize - 4);

    if (compSize + 16 != (unsigned)fsize) {
        fprintf(stderr, "%s: compressedSize %u + 16 != %ld\n", in_path, compSize, fsize); return 1;
    }
    if (trailer != uncSize) {
        fprintf(stderr, "%s: trailer %u != uncompressedSize %u\n", in_path, trailer, uncSize); return 1;
    }
    unsigned cmf = in[16], flg = in[17];
    if (((cmf << 8) + flg) % 31 != 0 || (cmf & 15) != 14) {
        fprintf(stderr, "%s: not an LZHAM z-stream (cmf=%02x flg=%02x)\n", in_path, cmf, flg); return 1;
    }

    unsigned char* out = (unsigned char*)malloc(uncSize ? uncSize : 1);

    z_stream stream;
    memset(&stream, 0, sizeof(stream));
    stream.next_in   = in + 16;
    stream.avail_in  = compSize - 4;   // the 4-byte size trailer is not part of the stream
    stream.next_out  = out;
    stream.avail_out = uncSize;

    if (inflateInit2(&stream, WINDOW_BITS) != Z_OK) {
        fprintf(stderr, "%s: inflateInit2 failed\n", in_path); return 1;
    }
    int st = inflate(&stream, Z_FINISH);
    inflateEnd(&stream);

    if (st != Z_STREAM_END) {
        fprintf(stderr, "%s: inflate returned %d (wanted Z_STREAM_END=%d)\n", in_path, st, Z_STREAM_END);
        return 1;
    }
    if (stream.total_out != uncSize) {
        fprintf(stderr, "%s: produced %lu bytes, header said %u\n", in_path,
                (unsigned long)stream.total_out, uncSize);
        return 1;
    }

    FILE* o = fopen(out_path, "wb");
    if (!o) { fprintf(stderr, "%s: cannot write\n", out_path); return 1; }
    fwrite(out, 1, uncSize, o);
    fclose(o);

    if (!quiet) {
        printf("%s: lod=%d version=%u %ld -> %u bytes (%.1fx), header/trailer/codec all agree\n",
               in_path, lod, version, fsize, uncSize, (double)uncSize / (double)fsize);
    }
    free(in); free(out);
    return 0;
}
