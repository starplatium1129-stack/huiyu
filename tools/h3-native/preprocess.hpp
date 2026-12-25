#pragma once
#include <wincodec.h>
#include <wrl/client.h>
#include <icu.h>
#include <unordered_map>

namespace h3 {
using Microsoft::WRL::ComPtr;
struct Apartment {
    Apartment() { require(SUCCEEDED(CoInitializeEx(nullptr,COINIT_MULTITHREADED)),"COM startup failed"); }
    ~Apartment() { CoUninitialize(); }
};

// Separable antialiased Lanczos resampling. Quantize the horizontal pass to
// RGB8 before the vertical pass to preserve the image processor's convention.
inline std::vector<uint8_t> resizeAxis(const std::vector<uint8_t> &pixels, int w, int h, int target) {
    double ratio = double(w)/target, scale = std::max(1.,ratio), radius = 3*scale;
    std::vector<uint8_t> result(target*h*3);
    for (int i = 0; i < target; ++i) {
        double center = (i+0.5)*ratio;
        int left = std::max(0,int(center-radius+0.5)), right = std::min(w,int(center+radius+0.5));
        std::vector<double> weights(right-left);
        double total = 0;
        for (int j = left; j < right; ++j) {
            double phase = 3.141592653589793*(j+0.5-center)/scale;
            double v = phase == 0 ? 1 : std::sin(phase)*std::sin(phase/3)*3/(phase*phase);
            weights[j-left] = v;
            total += v;
        }
        std::vector<int> fixed;
        for (double weight : weights) fixed.push_back(int(std::round(weight/total*(1<<22))));
        for (int y = 0; y < h; ++y) {
            int rgb[3] = {1<<21,1<<21,1<<21};
            for (int j = left; j < right; ++j)
                for (int c = 0; c < 3; ++c) rgb[c] += pixels[(y*w+j)*3+c]*fixed[j-left];
            for (int c = 0; c < 3; ++c) result[(i*h+y)*3+c] = uint8_t(std::clamp(rgb[c]>>22,0,255));
        }
    }
    return result;
}
// InputFile::capture keeps a writable handle to the private snapshot. Read
// a bounded copy once, without handing the decoder a path it can reopen.
std::vector<uint8_t> pngSnapshot(const fs::path &path) {
    auto fd = CreateFileW(path.c_str(),GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                         nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
    require(fd!=INVALID_HANDLE_VALUE,"cannot open PNG snapshot");
    Handle handle(fd,CloseHandle);
    BY_HANDLE_FILE_INFORMATION info{};
    require(GetFileType(fd)==FILE_TYPE_DISK && GetFileInformationByHandle(fd,&info)
            && !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT))
            && !info.nFileSizeHigh && info.nFileSizeLow>=33 && info.nFileSizeLow<=32*1024*1024,
            "expected local PNG up to 32 MiB");
    std::vector<uint8_t> bytes(info.nFileSizeLow);
    DWORD count = 0;
    require(ReadFile(fd,bytes.data(),info.nFileSizeLow,&count,nullptr) && count==bytes.size() &&
            !std::memcmp(bytes.data(),"\x89PNG\r\n\x1a\n",8),"invalid PNG");
    size_t offset = 8;
    while (offset+12<=bytes.size()) {
        const auto *chunk = bytes.data()+offset;
        size_t size = (size_t(chunk[0])<<24)|(chunk[1]<<16)|(chunk[2]<<8)|chunk[3];
        require(size<=bytes.size()-offset-12,"truncated PNG");
        require(std::memcmp(chunk+4,"acTL",4) && std::memcmp(chunk+4,"eXIf",4),
                "animated or EXIF-bearing PNG needs the standard adapter");
        if (!std::memcmp(chunk+4,"IEND",4)) return bytes;
        offset += size+12;
    }
    throw std::runtime_error("missing PNG end chunk");
}
Reference image(const fs::path &path, int edge) {
    std::vector<uint8_t> bytes;
    ComPtr<IWICStream> stream;
    ComPtr<IWICImagingFactory> factory;
    ComPtr<IWICBitmapDecoder> decoder;
    ComPtr<IWICBitmapFrameDecode> frame;
    ComPtr<IWICFormatConverter> rgb;
    UINT w,h;
    GUID format;
    require(path.is_absolute() && path.has_root_name() && path.native().rfind(L"\\\\",0) != 0,
            "select an absolute local image path");
    bytes = pngSnapshot(path);
    require(SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&factory))) &&
            SUCCEEDED(factory->CreateStream(&stream)) &&
            SUCCEEDED(stream->InitializeFromMemory(bytes.data(),DWORD(bytes.size()))) &&
            SUCCEEDED(factory->CreateDecoderFromStream(stream.Get(),nullptr,WICDecodeMetadataCacheOnDemand,&decoder)) &&
            SUCCEEDED(decoder->GetContainerFormat(&format)) && format == GUID_ContainerFormatPng &&
            SUCCEEDED(decoder->GetFrame(0,&frame)) && SUCCEEDED(frame->GetSize(&w,&h)), "expected a PNG reference");
    require(w && h && w <= 8192 && h <= 8192 && w <= h*4 && h <= w*4 && w*h <= 4096*4096,
            "unsupported reference size or aspect ratio");
    require(std::max(w,h) <= 4u*edge, "reference needs thumbnail preprocessing in the adapter");
    std::vector<uint8_t> data(w*h*3);
    require(SUCCEEDED(factory->CreateFormatConverter(&rgb)) && SUCCEEDED(rgb->Initialize(
            frame.Get(),GUID_WICPixelFormat24bppRGB,WICBitmapDitherTypeNone,nullptr,0,WICBitmapPaletteTypeCustom))
            && SUCCEEDED(rgb->CopyPixels(nullptr,w*3,UINT(data.size()),data.data())), "PNG conversion failed");
    double scale = double(edge)/std::min(w,h);
    int tw = int(std::nearbyint(w*scale/32))*32, th = int(std::nearbyint(h*scale/32))*32;
    if (w != unsigned(tw) || h != unsigned(th))
        data = resizeAxis(resizeAxis(data,w,h,tw),h,tw,th);
    return {tw,th,0,std::move(data)};
}

std::vector<uint8_t> imageSnapshot(const fs::path &path) {
    auto fd = CreateFileW(path.c_str(),GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                         nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
    require(fd!=INVALID_HANDLE_VALUE,"cannot open image snapshot");
    Handle handle(fd,CloseHandle);
    BY_HANDLE_FILE_INFORMATION info{};
    require(GetFileType(fd)==FILE_TYPE_DISK && GetFileInformationByHandle(fd,&info)
            && !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT))
            && !info.nFileSizeHigh && info.nFileSizeLow>=16 && info.nFileSizeLow<=32*1024*1024,
            "expected local image up to 32 MiB");
    std::vector<uint8_t> bytes(info.nFileSizeLow);
    DWORD count = 0;
    require(ReadFile(fd,bytes.data(),info.nFileSizeLow,&count,nullptr) && count==bytes.size(),
            "short image read");
    return bytes;
}

Reference keyframeImage(const fs::path &path, int tw, int th) {
    require(path.is_absolute() && path.has_root_name() && path.native().rfind(L"\\\\",0) != 0,
            "select an absolute local image path");
    auto bytes = imageSnapshot(path);
    ComPtr<IWICStream> stream;
    ComPtr<IWICImagingFactory> factory;
    ComPtr<IWICBitmapDecoder> decoder;
    ComPtr<IWICBitmapFrameDecode> frame;
    ComPtr<IWICFormatConverter> rgb;
    UINT w = 0, h = 0;
    require(SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&factory))) &&
            SUCCEEDED(factory->CreateStream(&stream)) &&
            SUCCEEDED(stream->InitializeFromMemory(bytes.data(),DWORD(bytes.size()))) &&
            SUCCEEDED(factory->CreateDecoderFromStream(stream.Get(),nullptr,WICDecodeMetadataCacheOnDemand,&decoder)) &&
            SUCCEEDED(decoder->GetFrame(0,&frame)) && SUCCEEDED(frame->GetSize(&w,&h)),
            "failed to decode keyframe image");
    require(w && h && w <= 8192 && h <= 8192 && size_t(w)*h <= 4096ull*4096ull,
            "unsupported keyframe dimensions");
    std::vector<uint8_t> raw(size_t(w)*h*3);
    require(SUCCEEDED(factory->CreateFormatConverter(&rgb)) && SUCCEEDED(rgb->Initialize(
            frame.Get(),GUID_WICPixelFormat24bppRGB,WICBitmapDitherTypeNone,nullptr,0,WICBitmapPaletteTypeCustom))
            && SUCCEEDED(rgb->CopyPixels(nullptr,w*3,UINT(raw.size()),raw.data())),
            "keyframe RGB conversion failed");
    // Center-crop to match target aspect ratio before Lanczos resize (matches sd_cpp fit_image_rgb).
    int cw = int(w), ch = int(h), ox = 0, oy = 0;
    if (int64_t(cw)*th > int64_t(ch)*tw) {
        cw = std::max(1, int(std::llround(double(ch)*tw/th)));
        ox = (int(w) - cw) / 2;
    } else if (int64_t(cw)*th < int64_t(ch)*tw) {
        ch = std::max(1, int(std::llround(double(cw)*th/tw)));
        oy = (int(h) - ch) / 2;
    }
    std::vector<uint8_t> cropped;
    const std::vector<uint8_t> *src = &raw;
    if (cw != int(w) || ch != int(h)) {
        cropped.resize(size_t(cw)*ch*3);
        for (int y = 0; y < ch; ++y)
            std::memcpy(cropped.data()+size_t(y)*cw*3, raw.data()+(size_t(oy+y)*w+ox)*3, size_t(cw)*3);
        src = &cropped;
    }
    std::vector<uint8_t> data = (cw != tw || ch != th)
        ? resizeAxis(resizeAxis(*src, cw, ch, tw), ch, tw, th)
        : *src;
    return {tw, th, 0, std::move(data)};
}

string utf8(const std::wstring &s) {
    if (s.empty()) return {};
    int bytes = WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,s.data(),int(s.size()),nullptr,0,nullptr,nullptr);
    require(bytes > 0,"invalid Unicode text");
    string result(bytes,0);
    WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,s.data(),int(s.size()),result.data(),bytes,nullptr,nullptr);
    return result;
}

// Read the exact pinned BPE vocabulary. Special image tokens are inserted
// by the request builder, never inferred from user text.
class Tokenizer {
    std::unordered_map<string,int> vocab, rank;
    string alphabet[256];
    std::unique_ptr<URegularExpression,decltype(&uregex_close)> pattern{nullptr,uregex_close};
public:
    explicit Tokenizer(const fs::path &path) {
        Mapping file(path,7032403);
        file.checkHash("a5d85b6dcc535e6b93115a9ef287e6132fdbf30270da6218194ba742261173c7");
        auto config = Json::parse(file.data(),file.data()+file.length);
        auto &model = config.at("model");
        for (const auto &[key,id] : model.at("vocab").items()) vocab.emplace(key,id.get<int>());
        int r = 0;
        for (auto &merge : model.at("merges")) rank.emplace(merge.get<string>(),r++);
        int next = 256;
        for (int i = 0; i < 256; ++i) {
            bool plain = (i>=33 && i<=126) || (i>=161 && i<=172) || i>=174;
            alphabet[i] = utf8(std::wstring(1,wchar_t(plain ? i : next++)));
        }
        auto regex = config.at("pre_tokenizer").at("pretokenizers").at(0).at("pattern").at("Regex").get<string>();
        UErrorCode status = U_ZERO_ERROR;
        pattern.reset(uregex_openC(regex.c_str(),0,nullptr,&status));
        require(U_SUCCESS(status),"unsupported tokenizer pattern");
    }
    void append(Request &job, const std::wstring &original) {
        require(!original.empty() && original.size() <= 4096 && original.find(L"<|") == string::npos,
                "empty, oversized or special-token prompt");
        int needed = NormalizeString(NormalizationC,original.data(),int(original.size()),nullptr,0);
        require(needed>0,"normalization failed");
        std::wstring s(needed,0);
        int size = NormalizeString(NormalizationC,original.data(),int(original.size()),s.data(),needed);
        require(size>0,"normalization failed");
        UErrorCode err = U_ZERO_ERROR;
        // ICU borrows the UTF-16 buffer until the matcher is destroyed.
        decltype(pattern) matcher(uregex_clone(pattern.get(),&err),uregex_close);
        require(U_SUCCESS(err),"cannot initialize tokenizer");
        uregex_setText(matcher.get(),reinterpret_cast<const UChar *>(s.data()),size,&err);
        uregex_setTimeLimit(matcher.get(),1000,&err);
        int cursor = 0;
        while (uregex_findNext(matcher.get(),&err)) {
            int start = uregex_start(matcher.get(),0,&err), end = uregex_end(matcher.get(),0,&err);
            require(U_SUCCESS(err) && cursor == start && end>start,"invalid text segmentation");
            cursor = end;
            std::vector<string> pieces;
            for (unsigned char b : utf8(s.substr(start,end-start))) pieces.push_back(alphabet[b]);
            require(pieces.size() <= 4096,"tokenizer segment too long");
            while (pieces.size()>1) {
                int best = INT_MAX;
                size_t at = 0;
                for (size_t i = 1; i < pieces.size(); ++i) {
                    auto it = rank.find(pieces[i-1]+" "+pieces[i]);
                    if (it != rank.end() && it->second < best) { best = it->second; at = i; }
                }
                if (!at) break;
                pieces[at-1] += pieces[at];
                pieces.erase(pieces.begin()+at);
            }
            for (const string &piece : pieces) job.ids.push_back(vocab.at(piece));
        }
        require(U_SUCCESS(err) && cursor == size, "prompt segmentation failed");
        job.tags.resize(job.ids.size(),1);
    }
};
Json readJob(const fs::path &path) {
    Mapping input(path,0);
    require(input.length <= 1<<20,"job too large");
    return Json::parse(input.data(),input.data()+input.length);
}
Request request(const fs::path &root, const Json &job) {
    Apartment apartment;
    auto &params = job.at("input");
    auto supported = [](const Json &object, std::initializer_list<string> keys) {
        require(object.is_object(),"expected request object");
        for (auto &[key,value] : object.items())
            require(std::find(keys.begin(),keys.end(),key)!=keys.end(),"unsupported option: "+key);
    };
    supported(job,{"id","op","modelDir","input","outputPath","referenceImagePaths","inputImagePath","lastFramePath"});
    supported(params,{"modelId","prompt","negativePrompt","width","height","frames","audioFrames","fps","cfg","steps",
                      "nativeModelFormat","h3Decoder","videoAttention","h3VideoShift","seed"});
    const string modelId = params.at("modelId").get<string>();
    const bool isFl2va = modelId == "minimax-h3";
    require(job.at("op") == "generate" && (isFl2va || modelId == "minimax-h3-ref2va") &&
            params.at("steps") == 4 && params.at("fps") == 24 && params.at("cfg") == 1 &&
            (!params.contains("h3VideoShift") || params.at("h3VideoShift")==12) &&
            params.value("negativePrompt","").empty(), "expected H3 Turbo-4 with LightVAE");
    const auto mode = params.value("videoAttention","auto");
    Request out{};
    out.fl2va = isFl2va;
    if (isFl2va) {
        const string fmt = params.value("nativeModelFormat","h3-comfy-packed-v1");
        const string dec = params.value("h3Decoder","lightvae");
        require((fmt=="h3-comfy-packed-v1" || fmt=="h3-sd-cpp-v1" || fmt=="diffusers") &&
                (dec=="lightvae" || dec=="auto" || dec.empty()) &&
                (mode=="auto" || mode=="sdpa" || mode=="h3-sol" || mode=="h3-sla"),
                "expected local packed H3 FL2VA with LightVAE");
        require(!job.contains("referenceImagePaths") || job.at("referenceImagePaths").is_null() ||
                (job.at("referenceImagePaths").is_array() && job.at("referenceImagePaths").empty()),
                "FL2VA does not take referenceImagePaths");
        out.useSlaLora = (mode == "h3-sla");
        out.useSolAttn = (mode == "h3-sol" || mode == "h3-sla");
        out.solTau = 0.5f;
        out.attentionMode = out.useSlaLora ? "h3-sla" : (out.useSolAttn ? "h3-sol" : "sdpa");
    } else {
        require(!job.contains("inputImagePath") || job.at("inputImagePath").is_null(),"expected references only");
        require(!job.contains("lastFramePath") || job.at("lastFramePath").is_null(),"expected references only");
        const string pack = "h3-ref2va-comfy-packed-v1";
        require(params.value("nativeModelFormat",pack) == pack &&
                params.at("h3Decoder") == "lightvae" &&
                (mode=="auto" || mode=="sdpa" || mode=="h3-sol"),
                "expected local packed Ref2VA with LightVAE");
        out.useSolAttn = (mode == "h3-sol");
        out.solTau = 0.5f;
        out.attentionMode = out.useSolAttn ? "h3-sol" : "sdpa";
    }
    for (auto key : {"width","height","frames","seed"}) {
        const auto &number = params.at(key);
        require(number.is_number_unsigned() && number <= INT_MAX,"invalid unsigned integer");
    }
    out.w=params.at("width"); out.h=params.at("height"); out.frames=params.at("frames");
    out.seed=params.at("seed");
    require(out.w >= 320 && out.w <= 1344 && out.h >= 320 && out.h <= 1344 && !(out.w%32 || out.h%32)
            && (out.frames == 73 || out.frames == 124 || out.frames == 243),"unsupported canvas");
    Tokenizer tokenizer(root / "tokenizer/tokenizer.json");
    if (isFl2va) {
        bool hasFirst = job.contains("inputImagePath") && job.at("inputImagePath").is_string()
                        && !job.at("inputImagePath").get<string>().empty();
        bool hasLast = job.contains("lastFramePath") && job.at("lastFramePath").is_string()
                       && !job.at("lastFramePath").get<string>().empty();
        require(!hasLast || hasFirst, "lastFramePath requires inputImagePath");
        if (hasFirst) {
            auto path = fs::u8path(job.at("inputImagePath").get<string>());
            require(path.native().find(L'\0')==std::wstring::npos,"invalid keyframe path");
            out.refs.push_back(keyframeImage(path, out.w, out.h));
            out.keyframeSlots.push_back(0);
        }
        if (hasLast) {
            auto path = fs::u8path(job.at("lastFramePath").get<string>());
            require(path.native().find(L'\0')==std::wstring::npos,"invalid keyframe path");
            out.refs.push_back(keyframeImage(path, out.w, out.h));
            out.keyframeSlots.push_back(1);
        }
    } else {
        auto &images = job.at("referenceImagePaths");
        require(images.is_array() && !images.empty() && images.size() <= 9,"expected 1 to 9 PNGs");
        std::vector<fs::path> seen;
        for (const auto &item : images) {
            auto file = fs::u8path(item.get<string>());
            require(file.native().find(L'\0')==std::wstring::npos,"invalid PNG path");
            auto ref = image(file,std::min({out.w,out.h,544}));
            for (const auto &other : seen) require(!fs::equivalent(file,other),"duplicate reference");
            seen.push_back(file);
            tokenizer.append(out,L"<Picture "+std::to_wstring(out.refs.size()+1)+L">: ");
            out.ids.push_back(151652);
            ref.start = int(out.ids.size());
            out.ids.insert(out.ids.end(),ref.w*ref.h/1024,151655);
            out.ids.push_back(151653);
            out.tags.resize(out.ids.size(),0);
            out.refs.push_back(std::move(ref));
        }
    }
    auto prompt = params.at("prompt").get<string>();
    require(prompt.find('\0') == string::npos && prompt.find_first_not_of(" \n\r\t") != string::npos,
            "expected non-empty prompt");
    tokenizer.append(out,fs::u8path(prompt).wstring());
    require(out.ids.size() <= 2048,"conditioning token budget exceeded");
    size_t rows = out.ids.size() + ((out.frames-5)/17*5+2)*(out.w/32)*(out.h/32)
                + 2*size_t(std::nearbyint(out.frames*40./24));
    for (auto &ref : out.refs) rows += ref.w*ref.h/1024;
    require(rows<=65536,"sequence too large");
    return out;
}
} // namespace h3
