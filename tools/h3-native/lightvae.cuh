#pragma once
// Standalone LightVAE. Each 7-plane latent window predicts 28 frames.
// Tile and time overlap use the original FP16 blend order.
namespace h3::lite {
using Half = __half;
constexpr int side = 16, patch = 256, features = 2048, body = 7*side*side, seq = body+5;
constexpr int pixels = body*3072;

__global__ void unpack(const float *latents, const float *mean, const float *stddev, Half *tile,
                       int w, int h, int y, int x, int frame) {
    int d = threadIdx.x, p = blockIdx.x;
    int t = frame+p/256, i = y+p/16%16, j = x+p%16;
    int row = (t*(h/2)+i/2)*(w/2)+j/2;
    float v = latents[row*96+d*4+(i%2)*2+j%2];
    tile[p*24+d] = Half(__fadd_rn(__fmul_rn(v,stddev[d]),mean[d]));
}

__global__ void biasProjection(const float *values, const Half *bias, Half *out, int width, int stride) {
    int i = blockIdx.x*256+threadIdx.x, d = i%width;
    out[(i/width)*stride+d] = Half(values[i]+float(bias[d]));
}
__global__ void begin(const Half *tokens, const Half *registers, float *x) {
    int i = blockIdx.x*256+threadIdx.x;
    x[i] = i < body*features ? float(tokens[i]) :
           i < (body+4)*features ? float(registers[i-body*features]) : 0;
}
__global__ void norm(const float *x, const float *w, Half *out, const float *bias) {
    float avg = 0, ss = 0;
    int first = blockIdx.x*features;
    if (bias) {
        for (int i = threadIdx.x; i < features; i += 256) avg += x[first+i];
        avg = reduce(avg)/features;
        __syncthreads();
    }
    for (int i = threadIdx.x; i < features; i += 256) {
        float v = x[first+i]-avg;
        ss += v*v;
    }
    float inv = rsqrtf(reduce(ss)/features+1.e-5f);
    for (int i = threadIdx.x; i < features; i += 256)
        out[first+i] = Half((x[first+i]-avg)*inv*w[i]+(bias ? bias[i] : 0));
}
__global__ void angles(Half *rope) {
    int i = blockIdx.x, d = threadIdx.x, axis = d/8;
    int pos = axis == 0 ? i/256 : axis == 1 ? i/16%16 : i%16;
    float coord = i < body ? (pos+0.5f)*2.f/(axis == 0 ? 7 : 16)-1 : 0;
    float phase = coord*6.28318530718f*powf(100.f,-(d%8)/8.f);
    rope[i*48+2*d] = Half(cosf(phase));
    rope[i*48+2*d+1] = Half(sinf(phase));
}
__global__ void qk(Half *qkv, const Half *rope) {
    __shared__ Half tmp[64];
    int token = blockIdx.x/64, d = threadIdx.x;
    int i = token*features*3+blockIdx.x%64*64+d;
    float v = float(qkv[i]);
    tmp[d] = Half(v*rsqrtf(reduce(v*v)/64+1.e-5f));
    __syncthreads();
    Half value = tmp[d];
    if (d < 48) {
        const Half *phase = rope+token*48+d%24*2;
        value = __hadd(__hmul(value,phase[0]),__hmul(d<24 ? -tmp[d+24] : tmp[d-24],phase[1]));
    }
    qkv[i] = value;
}
__global__ void add(float *x, const Half *delta, const float *scale) {
    int i = blockIdx.x*256+threadIdx.x;
    x[i] = __fadd_rn(x[i],__fmul_rn(float(delta[i]),scale[i%features]));
}
__global__ void gate(const Half *in, Half *out) {
    int i = blockIdx.x*256+threadIdx.x, j = i+(i/8192)*8192;
    float a = float(in[j+8192]);
    out[i] = __hmul(in[j],Half(a/(1.f+expf(-a))));
}

struct Grid {
    int count, offsets[12];
    explicit Grid(int extent) {
        count = (extent-64+191)/192;
        require(count >= 2 && count <= 12,"unsupported LightVAE tile grid");
        int extra = (patch+192*(count-1)-extent)/16;
        offsets[0] = 0;
        for (int i = 1; i < count; ++i)
            offsets[i] = offsets[i-1]+192-16*(extra/(count-1)+(i<=extra%(count-1)));
    }
    __device__ int locate(int pixel) const {
        int i = count-1;
        while (i && pixel < offsets[i]) --i;
        return i;
    }
};
__device__ Half blend(Half a, Half b, int index, int extent) {
    Half t = Half(float(index)/extent);
    return __hadd(__hmul(a,__hsub(Half(1.f),t)),__hmul(b,t));
}
__device__ Half fetch(const Half *tiles, int tile, int t, int y, int x, int c) {
    int row = (t/4)*256+(y/16)*16+x/16;
    int d = (c*4+t%4)*256+(y%16)*16+x%16;
    return tiles[tile*pixels+row*3072+d];
}
// Blend vertically, then horizontally with the original neighboring tile.
// Keep only the five trailing frames needed by the next temporal window.
__global__ void assemble(const Half *tiles, Half *out, Half *tail, Grid gy, Grid gx,
                         int h, int w, int window) {
    int id = blockIdx.x*256+threadIdx.x, c = id%3;
    int x = id/3%w, y = id/(3*w)%h, f = id/(3*w*h);
    int u = gx.locate(x), v = gy.locate(y), tile = v*gx.count+u;
    int i = y-gy.offsets[v], j = x-gx.offsets[u], t = f+(f<17 ? 3 : 6);
    Half val = fetch(tiles,tile,t,i,j,c);
    if (v && y-gy.offsets[v-1] < patch) {
        int prev = y-gy.offsets[v-1];
        val = blend(fetch(tiles,tile-gx.count,t,prev,j,c),val,i,patch-prev+i);
    }
    if (u && x-gx.offsets[u-1] < patch) {
        int prev = x-gx.offsets[u-1];
        val = blend(fetch(tiles,tile-1,t,i,prev,c),val,j,patch-prev+j);
    }
    if (f<5 && window) val = blend(tail[id],val,f,5);
    out[id] = val;
}

struct Dense {
    int in,out;
    Half *w, *b;
    Dense(Device &device, const Source &src, const string &key, int in, int out, bool conv=false)
        : in(in), out(out) {
        std::vector<int> dims{out,in};
        if (conv) dims.insert(dims.end(),{1,1,1});
        w = device.weight<Half>(src.tensor(key+".weight","F16",dims));
        b = device.weight<Half>(src.tensor(key+".bias","F16",{out}));
    }
    void run(Blas &blas, const Half *x, Half *y, float *tmp, int n=seq, int stride=0) const {
        float one = 1.f, zero = 0;
        check(cublasGemmEx(blas.handle,CUBLAS_OP_T,CUBLAS_OP_N,out,n,in,&one,
            w,CUDA_R_16F,in,x,CUDA_R_16F,in,&zero,tmp,CUDA_R_32F,out,CUBLAS_COMPUTE_32F,CUBLAS_GEMM_DEFAULT));
        biasProjection<<<n*out/256,256>>>(tmp,b,y,out,stride ? stride : out);
    }
};

struct Block {
    Dense q,k,v,o,expand,compress;
    float *first,*second,*attn,*mlp;
    Block(Device &g, const Source &src, const string &path)
        : q(g,src,path+"attn.to_q",2048,2048), k(g,src,path+"attn.to_k",2048,2048),
          v(g,src,path+"attn.to_v",2048,2048), o(g,src,path+"attn.to_out.0",2048,2048),
          expand(g,src,path+"ff.net.0.proj",2048,16384), compress(g,src,path+"ff.net.2",8192,2048) {
        auto param = [&](string suffix) { return g.weight<float>(src.tensor(path+suffix,"F32",{2048})); };
        first = param("norm1.weight");
        second = param("norm2.weight");
        attn = param("scale1");
        mlp = param("scale2");
    }
};
} // namespace h3::lite

namespace h3::lite {
template<class OnWindow>
void runDecoder(const Source &src, const std::vector<float> &video, int width, int height,
                int frames, OnWindow &&onWindow) {
    Device g;
    Blas blas;
    Grid gy(height), gx(width);
    size_t frame = size_t(height)*width*3;
    size_t free,total;
    check(cudaMemGetInfo(&free,&total));
    require(free > 4ull*1024*MiB,"insufficient LightVAE headroom");
    auto latents = g.copy(video);
    auto mean = g.weight<float>(src.tensor("latents_mean","F32",{24}));
    auto stddev = g.weight<float>(src.tensor("latents_std","F32",{24}));
    auto tokens = g.weight<Half>(src.tensor("decoder.register_tokens","F16",{1,4,2048}));
    auto normW = g.weight<float>(src.tensor("decoder.norm_out.weight","F32",{2048}));
    auto normB = g.weight<float>(src.tensor("decoder.norm_out.bias","F32",{2048}));
    Dense post(g,src,"post_quant_conv",24,24,true);
    Dense embed(g,src,"decoder.proj_in",24,2048), head(g,src,"decoder.proj_out",2048,3072);
    std::vector<Block> blocks;
    for (int i = 0; i < 12; ++i)
        blocks.emplace_back(g,src,"decoder.transformer_blocks."+std::to_string(i)+".");
    auto a = g.get<Half>(seq*2048);
    auto b = g.get<Half>(seq*2048);
    auto x = g.get<float>(seq*2048);
    auto packed = g.get<Half>(seq*6144);
    auto temp = g.get<float>(seq*16384);
    auto wide = g.get<Half>(seq*16384);
    auto mid = g.get<Half>(seq*8192);
    auto rope = g.get<Half>(seq*48);
    auto tiles = g.get<Half>(size_t(gx.count)*gy.count*pixels);
    auto merged = g.get<Half>(frame*22);
    auto tail = g.get<Half>(frame*5);
    angles<<<seq,24>>>(rope);
    int windows = (frames-5)/17;
    fprintf(metrics,"lightvae_buffers_mib=%zu windows=%d tiles=%d\n",g.used/MiB,windows,gy.count*gx.count);
    for (int win = 0; win < windows; ++win) {
        for (int y = 0; y < gy.count; ++y) {
            for (int j = 0; j < gx.count; ++j) {
                checkpoint();
                unpack<<<body,24>>>(latents,mean,stddev,a,width/16,height/16,gy.offsets[y]/16,gx.offsets[j]/16,5*win);
                post.run(blas,a,b,temp,body);
                embed.run(blas,b,a,temp,body);
                begin<<<seq*8,256>>>(a,tokens,x);
                for (auto &block : blocks) {
                    norm<<<seq,256>>>(x,block.first,a,nullptr);
                    block.q.run(blas,a,packed,temp,seq,6144);
                    block.k.run(blas,a,packed+2048,temp,seq,6144);
                    block.v.run(blas,a,packed+4096,temp,seq,6144);
                    qk<<<seq*64,64>>>(packed,rope);
                    attention<Half,64,32><<<dim3((seq+63)/64,32),128>>>(packed,b,seq);
                    block.o.run(blas,b,a,temp);
                    add<<<seq*8,256>>>(x,a,block.attn);
                    norm<<<seq,256>>>(x,block.second,a,nullptr);
                    block.expand.run(blas,a,wide,temp);
                    gate<<<seq*32,256>>>(wide,mid);
                    block.compress.run(blas,mid,b,temp);
                    add<<<seq*8,256>>>(x,b,block.mlp);
                }
                norm<<<body,256>>>(x,normW,a,normB);
                head.run(blas,a,tiles+size_t(y*gx.count+j)*pixels,temp,body);
                check(cudaGetLastError());
            }
        }
        assemble<<<unsigned(frame*22/256),256>>>(tiles,merged,tail,gy,gx,height,width,win);
        check(cudaGetLastError());
        bool last = win == windows-1;
        if (!last) check(cudaMemcpy(tail,merged+17*frame,5*frame*2,cudaMemcpyDeviceToDevice));
        onWindow(merged,last ? 22 : 17);
    }
}
} // namespace h3::lite

namespace h3 {
void lightvae(const Source &src, const std::vector<float> &video, int width, int height,
              int frames, Sink &sink) {
    using namespace lite;
    size_t frame = size_t(height)*width*3;
    std::vector<Half> host(frame*22);
    runDecoder(src,video,width,height,frames,[&](const Half *merged, int windowFrames) {
        size_t count = frame*windowFrames;
        check(cudaMemcpy(host.data(),merged,count*2,cudaMemcpyDeviceToHost));
        for (size_t i = 0; i < count; ++i) require(std::isfinite(float(host[i])),"non-finite LightVAE pixel");
        sink.append(host.data(),count*2);
    });
}
} // namespace h3
