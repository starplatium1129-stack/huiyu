#pragma once
#include <map>

namespace h3::sound {
// FP32 throughout. Process one stereo channel at a time. The upsampling
// stages exchange sequence length for channels, so scratch stays bounded.
__global__ void unfold(const float *x, float *columns, int n, int channels, int size, int dilation) {
    int i = blockIdx.x*blockDim.x+threadIdx.x;
    if (i >= n*channels*size) return;
    int t = i/(channels*size)+(i%size-size/2)*dilation;
    columns[i] = t >= 0 && t < n ? x[t*channels+(i/size)%channels] : 0;
}
__global__ void bias(float *x, const float *b, int count, int width) {
    int i = blockIdx.x*blockDim.x+threadIdx.x;
    if (i < count) x[i] += b[i%width];
}
__global__ void overlap(const float *parts, float *out, const float *bias, int n, int ch, int k, int rate) {
    int i = blockIdx.x*blockDim.x+threadIdx.x;
    if (i >= n*rate*ch) return;
    int t = i/ch+(k-rate)/2;
    float v = 0;
    for (int j = t%rate; j < k; j += rate) {
        int src = (t-j)/rate;
        if (src >= 0 && src < n) v += parts[(src*ch+i%ch)*k+j];
    }
    out[i] = v+bias[i%ch];
}
__global__ void snake(const float *x, const float *filter, const float *alpha, const float *beta,
                      float *wide, int n, int ch) {
    int i = blockIdx.x*blockDim.x+threadIdx.x;
    if (i >= 2*n*ch) return;
    int t = i/ch+5, c = i%ch;
    float v = 0;
    #pragma unroll
    for (int j = 0; j < 6; ++j) {
        int src = min(n-1,max(0,t/2-j));
        v += x[src*ch+c]*filter[2*j+t%2];
    }
    v *= 2;
    float wave = sinf(expf(alpha[c])*v);
    wide[i] = v+wave*wave/(expf(beta[c])+1.e-9f);
}
__global__ void lowpass(const float *wide, const float *filter, float *out, int n, int ch) {
    int i = blockIdx.x*blockDim.x+threadIdx.x;
    if (i >= n*ch) return;
    int t = (i/ch)*2-5;
    float v = 0;
    #pragma unroll
    for (int j = 0; j < 12; ++j)
        v += filter[j]*wide[min(2*n-1,max(t+j,0))*ch+i%ch];
    out[i] = v;
}
__global__ void accumulate(float *out, const float *res, int count, bool average) {
    int i = blockIdx.x*blockDim.x+threadIdx.x;
    if (i < count) out[i] = (out[i]+res[i])/(average ? 3.f : 1.f);
}
inline int grid(int n) { return (n+255)/256; }

class Decoder {
    Device gpu;
    Blas blas;
    const Source &src;
    std::map<string,float *> weights;
    float *x, *branch, *delta, *filtered, *wide, *columns, *sum;
    int tokens;
    float *param(const string &key, std::vector<int> shape) {
        auto &value = weights[key];
        if (!value) value = gpu.weight<float>(src.tensor(key,"F32",shape));
        return value;
    }
    void conv(const string &name, const float *in, float *out, int n, int ci, int co, int k,
              int dilation = 1, bool withBias = true) {
        auto w = param(name+".weight",{co,ci,k});
        if (k > 1) unfold<<<grid(n*ci*k),256>>>(in,columns,n,ci,k,dilation);
        blas.linear(k > 1 ? columns : in,w,out,n,ci*k,co);
        if (withBias) bias<<<grid(n*co),256>>>(out,param(name+".bias",{co}),n*co,co);
    }
    void upsample(const string &key, int n, int ch, int rate) {
        int k = rate == 5 ? 9 : 4;
        auto w = param(key+".weight",{2*ch,ch,k});
        auto b = param(key+".bias",{ch});
        float one = 1, zero = 0;
        check(cublasSgemm(blas.handle,CUBLAS_OP_N,CUBLAS_OP_N,ch*k,n,2*ch,&one,
                          w,ch*k,x,2*ch,&zero,columns,ch*k));
        overlap<<<grid(n*rate*ch),256>>>(columns,x,b,n,ch,k,rate);
    }
    void activate(const string &key, const float *input, int n, int ch) {
        auto a = param(key+".act.alpha",{ch}), b = param(key+".act.beta",{ch});
        auto up = param(key+".upsample.filter",{1,1,12});
        auto down = param(key+".downsample.lowpass.filter",{1,1,12});
        snake<<<grid(n*ch*2),256>>>(input,up,a,b,wide,n,ch);
        lowpass<<<grid(n*ch),256>>>(wide,down,filtered,n,ch);
    }
public:
    Decoder(const Source &src, int tokens) : src(src), tokens(tokens) {
        const int max = tokens*6400;
        x = gpu.get<float>(max);
        branch = gpu.get<float>(max);
        delta = gpu.get<float>(max);
        filtered = gpu.get<float>(max);
        wide = gpu.get<float>(max*2);
        sum = gpu.get<float>(max);
        columns = gpu.get<float>(max*11);
    }
    void channel(const float *latent, Sink &sink) {
        float mean[32], stddev[32];
        std::memcpy(mean,src.tensor("latents_mean","F32",{32}).data,sizeof mean);
        std::memcpy(stddev,src.tensor("latents_std","F32",{32}).data,sizeof stddev);
        std::vector<float> host(tokens*800);
        for (int i = 0; i < tokens*32; ++i) host[i] = latent[i]*stddev[i%32]+mean[i%32];
        check(cudaMemcpy(x,host.data(),tokens*32*4,cudaMemcpyHostToDevice));
        conv("dec_in_proj",x,branch,tokens,32,2048,1);
        conv("decoder.conv_pre",branch,x,tokens,2048,1024,7);
        int n = tokens, ch = 1024;
        int kernels[] = {3,7,11};
        for (int i = 0; i < 7; ++i) {
            int rate = i < 2 ? 5 : 2;
            ch /= 2;
            upsample("decoder.ups."+std::to_string(i)+".0",n,ch,rate);
            n *= rate;
            int count = n*ch;
            check(cudaMemset(sum,0,count*4));
            for (int j = 0; j < 3; ++j) {
                string path = "decoder.resblocks."+std::to_string(i*3+j)+".";
                check(cudaMemcpyAsync(branch,x,count*4,cudaMemcpyDeviceToDevice));
                for (int t = 0; t < 3; ++t) {
                    activate(path+"activations."+std::to_string(t*2),branch,n,ch);
                    conv(path+"convs1."+std::to_string(t),filtered,delta,n,ch,ch,kernels[j],2*t+1);
                    activate(path+"activations."+std::to_string(t*2+1),delta,n,ch);
                    conv(path+"convs2."+std::to_string(t),filtered,delta,n,ch,ch,kernels[j]);
                    accumulate<<<grid(count),256>>>(branch,delta,count,false);
                }
                accumulate<<<grid(count),256>>>(sum,branch,count,j==2);
            }
            std::swap(x,sum);
        }
        activate("decoder.activation_post",x,n,ch);
        conv("decoder.conv_post",filtered,x,n,ch,1,7,1,false);
        check(cudaMemcpy(host.data(),x,n*4,cudaMemcpyDeviceToHost));
        for (float &value : host) {
            require(std::isfinite(value),"non-finite audio sample");
            value = std::clamp(value,-1.f,1.f);
        }
        sink.append(host.data(),host.size()*sizeof(float));
    }
    size_t memory() const { return gpu.used/MiB; }
};
} // namespace h3::sound
namespace h3 {
void audioVae(const Source &weights, const std::vector<float> &audio, Sink &pcm) {
    int samples = int(audio.size()/64);
    sound::Decoder decoder(weights,samples);
    decoder.channel(audio.data(),pcm);
    decoder.channel(audio.data()+samples*32,pcm);
    fprintf(metrics,"audio_buffers_mib=%zu samples_per_channel=%d\n",decoder.memory(),samples*800);
}
} // namespace h3
