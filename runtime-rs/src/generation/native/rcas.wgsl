// AMD RCAS, see tools/inference/RCAS_LICENSE.txt. Four pixels per invocation
// keep packed RGB writes aligned without a separate RGBA conversion pass.
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read> args: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst: array<u32>;

fn rgb(i: u32) -> vec3f {
    let offset = i * args[2];
    let index = offset / 4u;
    let shift = (offset % 4u) * 8u;
    var packed = src[index] >> shift;
    if shift > 8u { packed |= src[index+1u] << (32u-shift); }
    return unpack4x8unorm(packed).rgb;
}

fn sharpen(x: u32, y: u32) -> u32 {
    let w = args[0];
    let i = y*w+x;
    let c = rgb(i);
    let n = rgb(select(i-w,i+w,y==0u));
    let s = rgb(select(i+w,i-w,y+1u==args[1]));
    let e = rgb(select(i+1u,i-1u,x+1u==w));
    let west = rgb(select(i-1u,i+1u,x==0u));
    let lo = min(c,min(min(n,s),min(e,west)));
    let hi = max(c,max(max(n,s),max(e,west)));
    let limits = max(-lo/(4.0*hi+1e-6), -(1.0-hi)/(4.0*(1.0-lo)+1e-6));
    let k = clamp(min(limits.x,min(limits.y,limits.z))*bitcast<f32>(args[3]),-0.1875,0.0);
    let scaled = clamp((c+(n+s+e+west)*k)/(1.0+4.0*k),vec3f(0),vec3f(1))*255.0;
    let v = vec3u(floor(scaled+0.5));
    return v.x | (v.y<<8u) | (v.z<<16u);
}

@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    let x = id.x*4u;
    if x>=args[0] || id.y>=args[1] { return; }
    let offset = (id.y*args[0]+x)/4u*args[2];
    if args[2]==4u {
        for(var i=0u;i<4u;i++) {
            dst[offset+i] = sharpen(x+i,id.y) | (src[offset+i]&0xff000000u);
        }
    } else {
        let a = sharpen(x,id.y);
        let b = sharpen(x+1u,id.y);
        let c = sharpen(x+2u,id.y);
        let d = sharpen(x+3u,id.y);
        dst[offset] = a | (b<<24u);
        dst[offset+1u] = (b>>8u) | (c<<16u);
        dst[offset+2u] = (c>>16u) | (d<<8u);
    }
}
