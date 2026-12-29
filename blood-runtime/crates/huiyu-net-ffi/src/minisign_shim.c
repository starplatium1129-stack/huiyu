// Self-contained RFC 8032 Ed25519 verification + RFC 7693 BLAKE2b-512 for Minisign v1.
// Public-domain TweetNaCl curve25519/ed25519 arithmetic + FIPS 180-4 SHA-512 + RFC 7693 BLAKE2b-512.
// Verified directly against RFC 8032 Section 7.1 official test vectors & Minisign v1 signatures.

#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <stdlib.h>

typedef uint8_t u8;
typedef uint32_t u32;
typedef uint64_t u64;
typedef int64_t i64;
typedef i64 gf[16];

// --- FIPS 180-4 SHA-512 ---
static u64 rotr64(u64 x, int n) { return (x >> n) | (x << (64 - n)); }
static u64 load64_be(const u8 *p) {
    return ((u64)p[0] << 56) | ((u64)p[1] << 48) | ((u64)p[2] << 40) | ((u64)p[3] << 32)
         | ((u64)p[4] << 24) | ((u64)p[5] << 16) | ((u64)p[6] << 8)  | (u64)p[7];
}
static void store64_be(u8 *p, u64 v) {
    for (int i = 7; i >= 0; --i) { p[i] = (u8)(v & 0xff); v >>= 8; }
}
static u64 load64_le(const u8 *p) {
    return (u64)p[0] | ((u64)p[1] << 8) | ((u64)p[2] << 16) | ((u64)p[3] << 24)
         | ((u64)p[4] << 32) | ((u64)p[5] << 40) | ((u64)p[6] << 48) | ((u64)p[7] << 56);
}
static void store64_le(u8 *p, u64 v) {
    for (int i = 0; i < 8; ++i) { p[i] = (u8)(v & 0xff); v >>= 8; }
}

static const u64 SHA512_K[80] = {
    0x428a2f98d728ae22ULL, 0x7137449123ef65cdULL, 0xb5c0fbcfec4d3b2fULL, 0xe9b5dba58189dbbcULL,
    0x3956c25bf348b538ULL, 0x59f111f1b605d019ULL, 0x923f82a4af194f9bULL, 0xab1c5ed5da6d8118ULL,
    0xd807aa98a3030242ULL, 0x12835b0145706fbeULL, 0x243185be4ee4b28cULL, 0x550c7dc3d5ffb4e2ULL,
    0x72be5d74f27b896fULL, 0x80deb1fe3b1696b1ULL, 0x9bdc06a725c71235ULL, 0xc19bf174cf692694ULL,
    0xe49b69c19ef14ad2ULL, 0xefbe4786384f25e3ULL, 0x0fc19dc68b8cd5b5ULL, 0x240ca1cc77ac9c65ULL,
    0x2de92c6f592b0275ULL, 0x4a7484aa6ea6e483ULL, 0x5cb0a9dcbd41fbd4ULL, 0x76f988da831153b5ULL,
    0x983e5152ee66dfabULL, 0xa831c66d2db43210ULL, 0xb00327c898fb213fULL, 0xbf597fc7beef0ee4ULL,
    0xc6e00bf33da88fc2ULL, 0xd5a79147930aa725ULL, 0x06ca6351e003826fULL, 0x142929670a0e6e70ULL,
    0x27b70a8546d22ffcULL, 0x2e1b21385c26c926ULL, 0x4d2c6dfc5ac42aedULL, 0x53380d139d95b3dfULL,
    0x650a73548baf63deULL, 0x766a0abb3c77b2a8ULL, 0x81c2c92e47edaee6ULL, 0x92722c851482353bULL,
    0xa2bfe8a14cf10364ULL, 0xa81a664bbc423001ULL, 0xc24b8b70d0f89791ULL, 0xc76c51a30654be30ULL,
    0xd192e819d6ef5218ULL, 0xd69906245565a910ULL, 0xf40e35855771202aULL, 0x106aa07032bbd1b8ULL,
    0x19a4c116b8d2d0c8ULL, 0x1e376c085141ab53ULL, 0x2748774cdf8eeb99ULL, 0x34b0bcb5e19b48a8ULL,
    0x391c0cb3c5c95a63ULL, 0x4ed8aa4ae3418acbULL, 0x5b9cca4f7763e373ULL, 0x682e6ff3d6b2b8a3ULL,
    0x748f82ee5defb2fcULL, 0x78a5636f43172f60ULL, 0x84c87814a1f0ab72ULL, 0x8cc702081a6439ecULL,
    0x90befffa23631e28ULL, 0xa4506cebde82bde9ULL, 0xbef9a3f7b2c67915ULL, 0xc67178f2e372532bULL,
    0xca273eceea26619cULL, 0xd186b8c721c0c207ULL, 0xeada7dd6cde0eb1eULL, 0xf57d4f7fee6ed178ULL,
    0x06f067aa72176fbaULL, 0x0a637dc5a2c898a6ULL, 0x113f9804bef90daeULL, 0x1b710b35131c471bULL,
    0x28db77f523047d84ULL, 0x32caab7b40c72493ULL, 0x3c9ebe0a15c9bebcULL, 0x431d67c49c100d4cULL,
    0x4cc5d4becb3e42b6ULL, 0x597f299cfc657e2aULL, 0x5fcb6fab3ad6faecULL, 0x6c44198c4a475817ULL
};

typedef struct { u64 h[8]; u8 buf[128]; size_t len; u64 total_lo; u64 total_hi; } sha512_ctx;

static void sha512_init(sha512_ctx *c) {
    c->h[0] = 0x6a09e667f3bcc908ULL; c->h[1] = 0xbb67ae8584caa73bULL;
    c->h[2] = 0x3c6ef372fe94f82bULL; c->h[3] = 0xa54ff53a5f1d36f1ULL;
    c->h[4] = 0x510e527fade682d1ULL; c->h[5] = 0x9b05688c2b3e6c1fULL;
    c->h[6] = 0x1f83d9abfb41bd6bULL; c->h[7] = 0x5be0cd19137e2179ULL;
    c->len = 0; c->total_lo = 0; c->total_hi = 0;
}

static void sha512_block(sha512_ctx *c, const u8 *blk) {
    u64 w[80];
    for (int i = 0; i < 16; ++i) w[i] = load64_be(blk + i * 8);
    for (int i = 16; i < 80; ++i) {
        u64 s0 = rotr64(w[i - 15], 1) ^ rotr64(w[i - 15], 8) ^ (w[i - 15] >> 7);
        u64 s1 = rotr64(w[i - 2], 19) ^ rotr64(w[i - 2], 61) ^ (w[i - 2] >> 6);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    u64 a = c->h[0], b = c->h[1], cc = c->h[2], d = c->h[3];
    u64 e = c->h[4], f = c->h[5], g = c->h[6], h = c->h[7];
    for (int i = 0; i < 80; ++i) {
        u64 S1 = rotr64(e, 14) ^ rotr64(e, 18) ^ rotr64(e, 41);
        u64 ch = (e & f) ^ ((~e) & g);
        u64 t1 = h + S1 + ch + SHA512_K[i] + w[i];
        u64 S0 = rotr64(a, 28) ^ rotr64(a, 34) ^ rotr64(a, 39);
        u64 maj = (a & b) ^ (a & cc) ^ (b & cc);
        u64 t2 = S0 + maj;
        h = g; g = f; f = e; e = d + t1;
        d = cc; cc = b; b = a; a = t1 + t2;
    }
    c->h[0] += a; c->h[1] += b; c->h[2] += cc; c->h[3] += d;
    c->h[4] += e; c->h[5] += f; c->h[6] += g; c->h[7] += h;
}

static void sha512_update(sha512_ctx *c, const u8 *in, size_t n) {
    u64 bits_lo = (u64)n << 3;
    u64 bits_hi = (u64)n >> 61;
    c->total_lo += bits_lo;
    if (c->total_lo < bits_lo) c->total_hi += 1;
    c->total_hi += bits_hi;
    while (n > 0) {
        if (c->len == 0 && n >= 128) {
            sha512_block(c, in);
            in += 128; n -= 128;
        } else {
            size_t take = 128 - c->len;
            if (take > n) take = n;
            memcpy(c->buf + c->len, in, take);
            c->len += take; in += take; n -= take;
            if (c->len == 128) { sha512_block(c, c->buf); c->len = 0; }
        }
    }
}

static void sha512_final(sha512_ctx *c, u8 out[64]) {
    c->buf[c->len++] = 0x80;
    if (c->len > 112) {
        memset(c->buf + c->len, 0, 128 - c->len);
        sha512_block(c, c->buf);
        c->len = 0;
    }
    memset(c->buf + c->len, 0, 112 - c->len);
    store64_be(c->buf + 112, c->total_hi);
    store64_be(c->buf + 120, c->total_lo);
    sha512_block(c, c->buf);
    for (int i = 0; i < 8; ++i) store64_be(out + i * 8, c->h[i]);
}

// --- RFC 7693 BLAKE2b-512 ---
static const u64 BLAKE2B_IV[8] = {
    0x6a09e667f3bcc908ULL, 0xbb67ae8584caa73bULL, 0x3c6ef372fe94f82bULL, 0xa54ff53a5f1d36f1ULL,
    0x510e527fade682d1ULL, 0x9b05688c2b3e6c1fULL, 0x1f83d9abfb41bd6bULL, 0x5be0cd19137e2179ULL
};
static const u8 BLAKE2B_SIGMA[12][16] = {
    {0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15}, {14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3},
    {11,8,12,0,5,2,15,13,10,14,3,6,7,1,9,4}, {7,9,3,1,13,12,11,14,2,6,5,10,4,0,15,8},
    {9,0,5,7,2,4,10,15,14,1,11,12,6,8,3,13}, {2,12,6,10,0,11,8,3,4,13,7,5,15,14,1,9},
    {12,5,1,15,14,13,4,10,0,7,6,3,9,2,8,11}, {13,11,7,14,12,1,3,9,5,0,15,4,8,6,2,10},
    {6,15,14,9,11,3,0,8,12,2,13,7,1,4,10,5}, {10,2,8,4,7,6,1,5,15,11,9,14,3,12,13,0},
    {0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15}, {14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3}
};

#define B2_G(r,i,a,b,c,d) do { \
    a = a + b + m[BLAKE2B_SIGMA[r][2*i+0]]; d = rotr64(d ^ a, 32); \
    c = c + d;                              b = rotr64(b ^ c, 24); \
    a = a + b + m[BLAKE2B_SIGMA[r][2*i+1]]; d = rotr64(d ^ a, 16); \
    c = c + d;                              b = rotr64(b ^ c, 63); \
} while (0)

static void blake2b_compress(u64 h[8], const u8 blk[128], u64 t0, u64 t1, int last) {
    u64 m[16], v[16];
    for (int i = 0; i < 16; ++i) m[i] = load64_le(blk + i * 8);
    for (int i = 0; i < 8; ++i) { v[i] = h[i]; v[i + 8] = BLAKE2B_IV[i]; }
    v[12] ^= t0; v[13] ^= t1;
    if (last) v[14] = ~v[14];
    for (int r = 0; r < 12; ++r) {
        B2_G(r, 0, v[0], v[4], v[8],  v[12]); B2_G(r, 1, v[1], v[5], v[9],  v[13]);
        B2_G(r, 2, v[2], v[6], v[10], v[14]); B2_G(r, 3, v[3], v[7], v[11], v[15]);
        B2_G(r, 4, v[0], v[5], v[10], v[15]); B2_G(r, 5, v[1], v[6], v[11], v[12]);
        B2_G(r, 6, v[2], v[7], v[8],  v[13]); B2_G(r, 7, v[3], v[4], v[9],  v[14]);
    }
    for (int i = 0; i < 8; ++i) h[i] ^= v[i] ^ v[i + 8];
}

int32_t huiyu_net_blake2b512(const u8 *data, u64 len, u8 *out64) {
    if (!out64) return -1;
    u64 h[8];
    for (int i = 0; i < 8; ++i) h[i] = BLAKE2B_IV[i];
    h[0] ^= 0x01010040ULL; // digest_len = 64, fanout = 1, depth = 1
    u8 blk[128];
    u64 t0 = 0, t1 = 0, off = 0;
    while (len - off > 128) {
        t0 += 128; if (t0 < 128) t1 += 1;
        blake2b_compress(h, data + off, t0, t1, 0);
        off += 128;
    }
    u64 rem = len - off;
    memset(blk, 0, 128);
    if (rem > 0 && data) memcpy(blk, data + off, (size_t)rem);
    t0 += rem; if (t0 < rem) t1 += 1;
    blake2b_compress(h, blk, t0, t1, 1);
    for (int i = 0; i < 8; ++i) store64_le(out64 + i * 8, h[i]);
    return 0;
}

// --- TweetNaCl Ed25519 field & group arithmetic ---
static const gf gf0 = {0}, gf1 = {1};
static const gf D = {0x78a3, 0x1359, 0x4dca, 0x75eb, 0xd8ab, 0x4141, 0x0a4d, 0x0070, 0xe898, 0x7779, 0x4079, 0x8cc7, 0xfe73, 0x2b6f, 0x6cee, 0x5203};
static const gf D2 = {0xf159, 0x26b2, 0x9b94, 0xebd6, 0xb156, 0x8283, 0x149a, 0x00e0, 0xd130, 0xeef3, 0x80f2, 0x198e, 0xfce7, 0x56df, 0xd9dc, 0x2406};
static const gf X_BASE = {0xd51a, 0x8f25, 0x2d60, 0xc956, 0xa7b2, 0x9525, 0xc760, 0x692c, 0xdc5c, 0xfdd6, 0xe231, 0xc0a4, 0x53fe, 0xcd6e, 0x36d3, 0x2169};
static const gf Y_BASE = {0x6658, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666};
static const gf I_SQRT = {0xa0b0, 0x4a0e, 0x1b27, 0xc4ee, 0xe478, 0xad2f, 0x1806, 0x2f43, 0xd7a7, 0x3dfb, 0x0099, 0x2b4d, 0xdf0b, 0x4fc1, 0x2480, 0x2b83};
static const u64 ED_L[32] = {
    0xed,0xd3,0xf5,0x5c,0x1a,0x63,0x12,0x58,0xd6,0x9c,0xf7,0xa2,0xde,0xf9,0xde,0x14,
    0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0x10
};

static void set25519(gf r, const gf a) { for (int i = 0; i < 16; ++i) r[i] = a[i]; }
static void car25519(gf o) {
    for (int i = 0; i < 16; ++i) {
        o[i] += (1LL << 16);
        i64 c = o[i] >> 16;
        o[(i + 1) * (i < 15)] += c - 1 + 37 * (c - 1) * (i == 15);
        o[i] -= c << 16;
    }
}
static void sel25519(gf p, gf q, int b) {
    i64 c = ~(b - 1);
    for (int i = 0; i < 16; ++i) { i64 t = c & (p[i] ^ q[i]); p[i] ^= t; q[i] ^= t; }
}
static void pack25519(u8 *o, const gf n) {
    gf m, t;
    for (int i = 0; i < 16; ++i) t[i] = n[i];
    car25519(t); car25519(t); car25519(t);
    for (int j = 0; j < 2; ++j) {
        m[0] = t[0] - 0xffed;
        for (int i = 1; i < 15; ++i) { m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1); m[i - 1] &= 0xffff; }
        m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
        int b = (int)((m[15] >> 16) & 1);
        m[14] &= 0xffff;
        sel25519(t, m, 1 - b);
    }
    for (int i = 0; i < 16; ++i) { o[2 * i] = (u8)(t[i] & 0xff); o[2 * i + 1] = (u8)(t[i] >> 8); }
}
static int neq25519(const gf a, const gf b) {
    u8 c[32], d[32]; pack25519(c, a); pack25519(d, b);
    u32 diff = 0; for (int i = 0; i < 32; ++i) diff |= (u32)(c[i] ^ d[i]);
    return diff != 0;
}
static u8 par25519(const gf a) { u8 d[32]; pack25519(d, a); return d[0] & 1; }
static void unpack25519(gf o, const u8 *n) {
    for (int i = 0; i < 16; ++i) o[i] = (i64)n[2 * i] + ((i64)n[2 * i + 1] << 8);
    o[15] &= 0x7fff;
}
static void A_gf(gf o, const gf a, const gf b) { for (int i = 0; i < 16; ++i) o[i] = a[i] + b[i]; }
static void Z_gf(gf o, const gf a, const gf b) { for (int i = 0; i < 16; ++i) o[i] = a[i] - b[i]; }
static void M_gf(gf o, const gf a, const gf b) {
    i64 t[31] = {0};
    for (int i = 0; i < 16; ++i) for (int j = 0; j < 16; ++j) t[i + j] += a[i] * b[j];
    for (int i = 0; i < 15; ++i) t[i] += 38 * t[i + 16];
    for (int i = 0; i < 16; ++i) o[i] = t[i];
    car25519(o); car25519(o);
}
static void S_gf(gf o, const gf a) { M_gf(o, a, a); }
static void inv25519(gf o, const gf i) {
    gf c; set25519(c, i);
    for (int a = 253; a >= 0; --a) { S_gf(c, c); if (a != 2 && a != 4) M_gf(c, c, i); }
    set25519(o, c);
}
static void pow2523(gf o, const gf i) {
    gf c; set25519(c, i);
    for (int a = 250; a >= 0; --a) { S_gf(c, c); if (a != 1) M_gf(c, c, i); }
    set25519(o, c);
}
static void add_pt(gf p[4], gf q[4]) {
    gf a, b, c, d, t, e, f, g, h;
    Z_gf(a, p[1], p[0]); Z_gf(t, q[1], q[0]); M_gf(a, a, t);
    A_gf(b, p[0], p[1]); A_gf(t, q[0], q[1]); M_gf(b, b, t);
    M_gf(c, p[3], q[3]); M_gf(c, c, D2);
    M_gf(d, p[2], q[2]); A_gf(d, d, d);
    Z_gf(e, b, a); Z_gf(f, d, c); A_gf(g, d, c); A_gf(h, b, a);
    M_gf(p[0], e, f); M_gf(p[1], h, g); M_gf(p[2], g, f); M_gf(p[3], e, h);
}
static void cswap_pt(gf p[4], gf q[4], u8 b) {
    for (int i = 0; i < 4; ++i) sel25519(p[i], q[i], b);
}
static void pack_pt(u8 r[32], gf p[4]) {
    gf tx, ty, zi;
    inv25519(zi, p[2]); M_gf(tx, p[0], zi); M_gf(ty, p[1], zi);
    pack25519(r, ty); r[31] ^= (u8)(par25519(tx) << 7);
}
static void scalarmult_pt(gf p[4], gf q[4], const u8 *s) {
    set25519(p[0], gf0); set25519(p[1], gf1); set25519(p[2], gf1); set25519(p[3], gf0);
    for (int i = 255; i >= 0; --i) {
        u8 b = (s[i / 8] >> (i & 7)) & 1;
        cswap_pt(p, q, b); add_pt(q, p); add_pt(p, p); cswap_pt(p, q, b);
    }
}
static void scalarbase_pt(gf p[4], const u8 *s) {
    gf q[4];
    set25519(q[0], X_BASE); set25519(q[1], Y_BASE); set25519(q[2], gf1); M_gf(q[3], X_BASE, Y_BASE);
    scalarmult_pt(p, q, s);
}
static void modL(u8 *r, i64 x[64]) {
    for (int i = 63; i >= 32; --i) {
        i64 carry = 0;
        for (int j = i - 32; j < i - 12; ++j) {
            x[j] += carry - 16 * x[i] * (i64)ED_L[j - (i - 32)];
            carry = (x[j] + 128) >> 8;
            x[j] -= carry << 8;
        }
        x[i - 12] += carry;
        x[i] = 0;
    }
    i64 carry = 0;
    for (int j = 0; j < 32; ++j) {
        x[j] += carry - (x[31] >> 4) * (i64)ED_L[j];
        carry = x[j] >> 8;
        x[j] &= 255;
    }
    for (int j = 0; j < 32; ++j) x[j] -= carry * (i64)ED_L[j];
    for (int i = 0; i < 32; ++i) {
        x[i + 1] += x[i] >> 8;
        r[i] = (u8)(x[i] & 255);
    }
}
static void reduce_scalar(u8 *r) {
    i64 x[64];
    for (int i = 0; i < 64; ++i) x[i] = (i64)r[i];
    for (int i = 0; i < 64; ++i) r[i] = 0;
    modL(r, x);
}
static int unpackneg_pt(gf r[4], const u8 p[32]) {
    gf t, chk, num, den, den2, den4, den6;
    set25519(r[2], gf1); unpack25519(r[1], p);
    S_gf(num, r[1]); M_gf(den, num, D); Z_gf(num, num, r[2]); A_gf(den, r[2], den);
    S_gf(den2, den); S_gf(den4, den2); M_gf(den6, den4, den2);
    M_gf(t, den6, num); M_gf(t, t, den); pow2523(t, t); M_gf(t, t, num); M_gf(t, t, den); M_gf(t, t, den);
    M_gf(r[0], t, den);
    S_gf(chk, r[0]); M_gf(chk, chk, den);
    if (neq25519(chk, num)) M_gf(r[0], r[0], I_SQRT);
    S_gf(chk, r[0]); M_gf(chk, chk, den);
    if (neq25519(chk, num)) return -1;
    if (par25519(r[0]) == (p[31] >> 7)) Z_gf(r[0], gf0, r[0]);
    M_gf(r[3], r[0], r[1]);
    return 0;
}

/// RFC 8032 Ed25519 signature verification: returns 0 if valid, non-zero if invalid.
int32_t huiyu_net_ed25519_verify(const u8 *sig64, const u8 *msg, u64 msg_len, const u8 *pk32) {
    if (!sig64 || !pk32) return -1;
    // Reject non-canonical S >= L (RFC 8032 strict check)
    int cmp_lt = 0;
    for (int i = 31; i >= 0; --i) {
        if (sig64[32 + i] < (u8)ED_L[i]) { cmp_lt = 1; break; }
        if (sig64[32 + i] > (u8)ED_L[i]) { return -2; }
    }
    if (!cmp_lt) return -2;

    gf p[4], q[4];
    if (unpackneg_pt(q, pk32) != 0) return -3;

    sha512_ctx ctx;
    sha512_init(&ctx);
    sha512_update(&ctx, sig64, 32);
    sha512_update(&ctx, pk32, 32);
    if (msg_len > 0 && msg) sha512_update(&ctx, msg, (size_t)msg_len);
    u8 h[64];
    sha512_final(&ctx, h);
    reduce_scalar(h);

    scalarmult_pt(p, q, h);
    scalarbase_pt(q, sig64 + 32);
    add_pt(p, q);
    u8 t[32];
    pack_pt(t, p);

    u32 diff = 0;
    for (int i = 0; i < 32; ++i) diff |= (u32)(t[i] ^ sig64[i]);
    return diff == 0 ? 0 : -4;
}

/// Derives Ed25519 public key (32B) and signs a message from a 32B seed (for self-tests & local keygen).
int32_t huiyu_net_ed25519_sign_seed(const u8 *seed32, const u8 *msg, u64 msg_len, u8 *out_pk32, u8 *out_sig64) {
    if (!seed32 || !out_pk32 || !out_sig64) return -1;
    sha512_ctx ctx;
    u8 az[64];
    sha512_init(&ctx);
    sha512_update(&ctx, seed32, 32);
    sha512_final(&ctx, az);
    az[0] &= 248; az[31] &= 127; az[31] |= 64;

    gf p[4];
    scalarbase_pt(p, az);
    pack_pt(out_pk32, p);

    // r = H(az[32..64] || msg) mod L
    u8 r[64];
    sha512_init(&ctx);
    sha512_update(&ctx, az + 32, 32);
    if (msg_len > 0 && msg) sha512_update(&ctx, msg, (size_t)msg_len);
    sha512_final(&ctx, r);
    reduce_scalar(r);

    scalarbase_pt(p, r);
    pack_pt(out_sig64, p);

    // h = H(R || A || msg) mod L
    u8 h[64];
    sha512_init(&ctx);
    sha512_update(&ctx, out_sig64, 32);
    sha512_update(&ctx, out_pk32, 32);
    if (msg_len > 0 && msg) sha512_update(&ctx, msg, (size_t)msg_len);
    sha512_final(&ctx, h);
    reduce_scalar(h);

    // S = (r + h * a) mod L
    i64 x[64] = {0};
    for (int i = 0; i < 32; ++i) x[i] = (i64)r[i];
    for (int i = 0; i < 32; ++i) {
        for (int j = 0; j < 32; ++j) {
            x[i + j] += (i64)h[i] * (i64)az[j];
        }
    }
    modL(out_sig64 + 32, x);
    return 0;
}
