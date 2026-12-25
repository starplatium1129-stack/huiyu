#pragma once
#include <curand_kernel.h>
#include <random>

namespace h3::imagevae {
// One image has only one temporal plane. All previous planes in a causal
// convolution are zeros. Extract only the final spatial filter per channel.
__global__ void spatial(const __half *source, float *dest, int k, int count) {
    int i = blockIdx.x*256+threadIdx.x;
    if (i < count) dest[i] = float(source[(i/(k*k)+1)*k*k*k-k*k+i%(k*k)]);
}
__global__ void columns(const float *pixels, float *matrix, int side, int ch, int stride, int start, int count) {
    int i = blockIdx.x*256+threadIdx.x;
    if (i >= ch*9*count) return;
    int pixel = start+i/(9*ch), d = i%9, w = side/stride;
    int y = abs((pixel/w)*stride+d/3-(2-stride));
    int x = abs((pixel%w)*stride+d%3-(2-stride));
    if (x == side) x -= 2;
    if (y == side) y -= 2;
    matrix[i] = pixels[(y*side+x)*ch+(i/9)%ch];
}
__global__ void group(const float *x, float *out, const float *scale, const float *offset, int side, int ch) {
    int count = side*side*(ch/32), base = blockIdx.x*(ch/32);
    float total = 0;
    for (int j = threadIdx.x; j < count; j += blockDim.x)
        total += x[base+(j/(ch/32))*ch+j%(ch/32)];
    float mean = reduce(total)/count;
    __syncthreads();
    float ss = 0;
    for (int j = threadIdx.x; j < count; j += blockDim.x) {
        float v = x[base+(j/(ch/32))*ch+j%(ch/32)]-mean;
        ss += v*v;
    }
    float inv = rsqrtf(reduce(ss)/count+1.e-6f);
    for (int j = threadIdx.x; j < count; j += blockDim.x) {
        int c = base+j%(ch/32), i = j/(ch/32)*ch+c;
        float v = (x[i]-mean)*inv*scale[c]+offset[c];
        out[i] = v/(1+expf(-v));
    }
}

struct Encoder {
    Device g;
    Blas blas;
    const Source &source;
    std::map<string,float *> params;
    float *x,*y,*temp,*scratch;
    explicit Encoder(const Source &weights) : source(weights) {
        x = g.get<float>(256*256*128);
        y = g.get<float>(256*256*128);
        temp = g.get<float>(256*256*128);
        scratch = g.get<float>(4096*512*9);
    }
    float *param(const string &name, int length) {
        auto &value = params[name];
        if (!value) {
            if (source.hasDtype(name, "F16")) {
                Blob raw = source.tensor(name, "F16", {length});
                const auto *halfs = static_cast<const __half *>(raw.data);
                std::vector<float> tmp(length);
                for (int i = 0; i < length; ++i) tmp[i] = __half2float(halfs[i]);
                value = g.copy(tmp);
            } else {
                value = g.weight<float>(source.tensor(name,"F32",{length}));
            }
        }
        return value;
    }
    void normalize(const string &key, const float *in, int side, int ch) {
        auto scale = param(key+".weight",ch);
        auto bias = param(key+".bias",ch);
        group<<<32,512>>>(in,temp,scale,bias,side,ch);
    }
    void conv(const string &key, const float *in, float *out, int side, int from, int to, int k=3, int stride=1) {
        auto &w = params[key+".weight"];
        if (!w) {
            auto part = source.tensor(key+".weight","F16",{to,from,k,k,k});
            int count = to*from*k*k;
            w = g.get<float>(count);
            Device staging;
            auto full = staging.weight<__half>(part);
            spatial<<<sound::grid(count),256>>>(full,w,k,count);
        }
        int n = (side/stride)*(side/stride);
        for (int start = 0; start < n; start += 4096) {
            int m = std::min(n-start,4096);
            if (k == 3) columns<<<sound::grid(m*from*9),256>>>(in,scratch,side,from,stride,start,m);
            blas.linear(k == 1 ? in+start*from : scratch,w,out+start*to,m,from*k*k,to);
        }
        auto b = param(key+".bias",to);
        sound::bias<<<sound::grid(n*to),256>>>(out,b,n*to,to);
    }
    void tile(const std::vector<float> &image, float *out) {
        check(cudaMemcpy(y,image.data(),image.size()*4,cudaMemcpyHostToDevice));
        conv("encoder.conv_in",y,x,256,3,128);
        int side=256,ch=128;
        int widths[] = {128,256,256,512,512,1024};
        for (int i = 0; i < 6; ++i) {
            auto key = "encoder.down."+std::to_string(i)+".";
            int width = widths[i];
            for (int j = 0; j < 2; ++j) {
                auto block = key+"block."+std::to_string(j)+".";
                normalize(block+"norm1",x,side,ch);
                conv(block+"conv1",temp,y,side,ch,width);
                normalize(block+"norm2",y,side,width);
                conv(block+"conv2",temp,y,side,width,width);
                if (width != ch) {
                    conv(block+"nin_shortcut",x,temp,side,ch,width,1);
                    std::swap(x,temp);
                }
                ch = width;
                int count = side*side*ch;
                sound::accumulate<<<sound::grid(count),256>>>(x,y,count,false);
            }
            if (i < 4) {
                conv(key+"downsample.conv",x,y,side,ch,ch,3,2);
                std::swap(x,y);
                side /= 2;
            }
        }
        normalize("encoder.norm_out",x,side,ch);
        conv("encoder.conv_out",temp,y,side,ch,48);
        conv("quant_conv",y,x,side,48,48,1);
        check(cudaMemcpy(out,x,16*16*48*4,cudaMemcpyDeviceToHost));
    }
};

__global__ void gaussian(float *out, int count, uint64_t seed, uint64_t offset) {
    int lane = blockIdx.x*256+threadIdx.x, warpSpan = gridDim.x*256;
    curandStatePhilox4_32_10_t state;
    curand_init(seed,lane,offset,&state);
    for (int i = lane; i < count; i += warpSpan*4) {
        float4 v = curand_normal4(&state);
        out[i] = v.x;
        if (i+warpSpan < count) out[i+warpSpan] = v.y;
        if (i+2*warpSpan < count) out[i+2*warpSpan] = v.z;
        if (i+3*warpSpan < count) out[i+3*warpSpan] = v.w;
    }
}

struct Noise {
    int blocks;
    uint64_t seed, offset=0;
    explicit Noise(uint64_t seed) : seed(seed) {
        cudaDeviceProp prop{};
        check(cudaGetDeviceProperties(&prop,0));
        blocks = prop.multiProcessorCount*(prop.maxThreadsPerMultiProcessor/256);
    }
    std::vector<float> draw(int count) {
        Device g;
        auto gpu = g.get<float>(count);
        int grid = std::min(blocks,(count+255)/256);
        gaussian<<<grid,256>>>(gpu,count,seed,offset);
        offset += 4*((count-1)/(grid*1024)+1);
        std::vector<float> sample(count);
        check(cudaMemcpy(sample.data(),gpu,count*4,cudaMemcpyDeviceToHost));
        return sample;
    }
};

std::vector<float> posteriorNoise(int count) {
    std::mt19937 random(42);
    std::vector<float> values(count);
    for (float &v : values) v = float(random()&0xffffff)*(1.f/16777216);
    for (int i = 0; i < count; i += 16) {
        for (int j = i; j < i+8; ++j) {
            float r = std::sqrt(-2*std::log(1-values[j]));
            float theta = values[j+8]*6.28318530718f;
            values[j] = r*std::cos(theta);
            values[j+8] = r*std::sin(theta);
        }
    }
    return values;
}

std::vector<float> reference(Encoder &encoder, const Reference &ref) {
    lite::Grid gx(ref.w), gy(ref.h);
    constexpr int stride = 16*16*48;
    std::vector<float> tiles(gx.count*gy.count*stride);
    float mean[] = {.485f,.456f,.406f}, sigma[] = {.229f,.224f,.225f};
    std::vector<float> pixels(256*256*3);
    for (int i = 0; i < gy.count; ++i) {
        for (int j = 0; j < gx.count; ++j) {
            for (int k = 0; k < 256*256; ++k) {
                int idx = (gy.offsets[i]+k/256)*ref.w+gx.offsets[j]+k%256;
                for (int c = 0; c < 3; ++c)
                    pixels[k*3+c] = (ref.rgb[idx*3+c]/255.f-mean[c])/sigma[c];
            }
            encoder.tile(pixels,tiles.data()+(i*gx.count+j)*stride);
        }
    }
    int h = ref.h/16,w = ref.w/16;
    auto random = posteriorNoise(h*w*24);
    std::vector<float> mu(24), sd(24);
    auto loadVec24 = [&](const string &key, std::vector<float> &dst) {
        if (encoder.source.hasDtype(key, "F16")) {
            Blob raw = encoder.source.tensor(key, "F16", {24});
            const auto *h16 = static_cast<const __half *>(raw.data);
            for (int i = 0; i < 24; ++i) dst[i] = __half2float(h16[i]);
        } else {
            std::memcpy(dst.data(), encoder.source.tensor(key, "F32", {24}).data, 24 * sizeof(float));
        }
    };
    loadVec24("latents_mean", mu);
    loadVec24("latents_std", sd);
    auto locate = [](const lite::Grid &g,int i) {
        return int(std::upper_bound(g.offsets,g.offsets+g.count,i*16)-g.offsets)-1;
    };
    for (int y = 0; y < h; ++y) {
        for (int x = 0; x < w; ++x) {
            int i = locate(gy,y), j = locate(gx,x);
            int tile = i*gx.count+j, r = y-gy.offsets[i]/16, d = x-gx.offsets[j]/16;
            auto value = [&](int c) {
                float a = tiles[tile*stride+(r*16+d)*48+c];
                if (i && y-gy.offsets[i-1]/16 < 16) {
                    int p = y-gy.offsets[i-1]/16;
                    float t = float(r)/(16-p+r);
                    a = tiles[(tile-gx.count)*stride+(p*16+d)*48+c]*(1-t)+t*a;
                }
                if (j && x-gx.offsets[j-1]/16 < 16) {
                    int p = x-gx.offsets[j-1]/16;
                    float t = float(d)/(16-p+d);
                    a = tiles[(tile-1)*stride+(r*16+p)*48+c]*(1-t)+t*a;
                }
                return a;
            };
            for (int c = 0; c < 24; ++c) {
                int k = (c*h+y)*w+x;
                float z = value(c)+std::exp(.5f*std::clamp(value(c+24),-30.f,20.f))*random[k];
                float sample = (float(__half(z))-mu[c])/sd[c];
                random[k] = sample;
            }
        }
    }
    return random;
}
} // namespace h3::imagevae

namespace h3 {
void encodeReferences(const Source &src, const Request &job, Input &x, ReferenceCache &clean) {
    imagevae::Noise rng(job.seed);
    size_t encoderBytes = 0;
    if (clean.empty() && !job.refs.empty()) {
        imagevae::Encoder encoder(src);
        for (auto &ref : job.refs) clean.push_back(imagevae::reference(encoder,ref));
        encoderBytes = encoder.g.used;
    }
    x.tags = job.tags;
    for (int i = 0; i < x.textRows; ++i) {
        x.positions.insert(x.positions.end(),{float(i),0,0});
        x.textIds.push_back(i);
    }
    double time = x.textRows;
    auto coordinate = [](int index, int count, int other) {
        double scale = count/std::sqrt(double(count*other));
        return float(32*((1-scale)*.5 + index*scale/count));
    };
    auto frameGridAt = [&](const std::vector<float> &z, int w, int h, int planes, double startTime, double &outTime) {
        double cursor = startTime;
        for (int t = 0; t < planes; ++t) {
            for (int i = 0; i < h/2; ++i) {
                for (int j = 0; j < w/2; ++j) {
                    x.videoIds.push_back(int(x.tags.size()));
                    x.tags.push_back(0);
                    x.positions.insert(x.positions.end(),{float(cursor),coordinate(i,h/2,w/2),coordinate(j,w/2,h/2)});
                    for (int c = 0; c < 24; ++c) {
                        int idx = ((c*planes+t)*h+i*2)*w+j*2;
                        x.video.insert(x.video.end(),{z[idx],z[idx+1],z[idx+w],z[idx+w+1]});
                    }
                }
            }
            cursor += planes == 1 ? 1.0 : (t%5 == 0 ? 5.0 : 20.0)/3;
        }
        outTime = cursor;
    };
    auto frameGrid = [&](const std::vector<float> &z, int w, int h, int planes) {
        frameGridAt(z, w, h, planes, time, time);
    };
    int w = job.w/16, h = job.h/16, planes = ((job.frames-5)/17)*5+2;
    double videoDuration = 0.0;
    for (int t = 0; t < planes; ++t) videoDuration += (t%5 == 0 ? 5.0 : 20.0)/3;
    // Augmentation consumes the same RNG stream as both generated tracks.
    // Rebuild it for each request, including on a cache hit.
    for (size_t i = 0; i < job.refs.size(); ++i) {
        auto &ref = job.refs[i];
        auto &sample = clean.at(i);
        auto condition = rng.draw(int(sample.size()));
        for (size_t k = 0; k < sample.size(); ++k)
            condition[k] = .999f*sample[k]+(1.f-.999f)*condition[k];
        if (job.fl2va) {
            int slot = i < job.keyframeSlots.size() ? job.keyframeSlots[i] : 0;
            double kfTime = slot == 0 ? double(x.textRows) : (double(x.textRows) + videoDuration - 5.0/3.0);
            double ignored = 0.0;
            frameGridAt(condition, ref.w/16, ref.h/16, 1, kfTime, ignored);
        } else {
            frameGrid(condition,ref.w/16,ref.h/16,1);
        }
    }
    x.referenceRows = int(x.videoIds.size());
    int count = int(std::nearbyint(job.frames*40./24));
    x.audioRows = count*2;
    x.videoRows = x.referenceRows+planes*(w/2)*(h/2);
    require(x.textRows+x.videoRows+x.audioRows <= 65536,"sequence too large");
    auto noise = rng.draw(planes*w*h*24);
    x.audio = rng.draw(x.audioRows*32);
    for (int i = 0; i < x.audioRows; ++i) {
        x.audioIds.push_back(int(x.tags.size()));
        x.tags.push_back(2);
        x.positions.insert(x.positions.end(),{float(time+i%count),0,coordinate(i<count?0:w/2-1,w/2,h/2)});
    }
    frameGrid(noise,w,h,planes);
    fprintf(metrics,"reference_rows=%d video_rows=%d audio_rows=%d encoder_buffers_mib=%zu\n",
           x.referenceRows,x.videoRows,x.audioRows,encoderBytes/MiB);
}
} // namespace h3
