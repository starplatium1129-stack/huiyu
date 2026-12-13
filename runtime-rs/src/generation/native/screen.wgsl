// ComfyUI-MangaScreen, see tools/inference/MANGASCREEN_LICENSE.txt.
// Each axis entry contains the lower index, fractional weight and cosine term.
@group(0) @binding(0) var<storage, read> cover: array<f32>;
@group(0) @binding(1) var<storage, read> args: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst: array<u32>;

fn screen(x:u32,y:u32) -> u32 {
    let w=args[0];
    var hits=0u;
    var uncertain=0u;
    for(var j=0u;j<3u;j++){
        let iy=2u+(w+y)*9u+j*3u;
        let top=args[iy]*w;
        let bottom=min(top+w,(args[1]-1u)*w);
        let fy=bitcast<f32>(args[iy+1u]);
        for(var i=0u;i<3u;i++){
            let ix=2u+x*9u+i*3u;
            let l=args[ix];
            let r=min(l+1u,w-1u);
            let fx=bitcast<f32>(args[ix+1u]);
            let a=cover[top+l]*(1.0-fx)+cover[top+r]*fx;
            let b=cover[bottom+l]*(1.0-fx)+cover[bottom+r]*fx;
            let spot=0.5+bitcast<f32>(args[iy+2u])*bitcast<f32>(args[ix+2u]);
            let value=a*(1.0-fy)+b*fy;
            if abs(spot-value)<1e-6 { uncertain++; }
            else if spot<value { hits++; }
        }
    }
    if hits>=5u {return 1u;}
    // Ask CPU to resolve only ties capable of flipping the majority.
    return select(0u,2u,hits+uncertain>=5u);
}

@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    let x=id.x*4u;
    if x>=args[0] || id.y>=args[1] {return;}
    var bits=0u;
    for(var i=0u;i<4u;i++){ bits |= screen(x+i,id.y)<<(8u*i); }
    dst[(id.y*args[0]+x)/4u]=bits;
}
