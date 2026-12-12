export const vertexSource = (columns: number, rows: number, overlap: number) => `#version 300 es
precision highp float;
const vec2 grid=vec2(${columns}.0,${rows}.0);
const float tileOverlap=${overlap};
uniform vec2 viewport;
uniform vec4 imageRect;
uniform vec2 orbitCenter;
uniform float dustTime;
uniform float clearing;
uniform float revealProgress;
uniform vec4 departureRect;
uniform float departureDust;
uniform vec4 orbitShape;
uniform float orbitRotation;
uniform float orbitOpacity;
out vec2 uv;
out vec2 local;
out vec2 pixelPosition;
out float mixColor;
out float alpha;
out float rounding;
flat out int band;
float hash(float n){return fract(sin(n*127.13+19.7)*43758.5453);}
void waitingPose(vec4 rect,float dust,out vec2 position,out vec2 dimensions,out float opacity,out float pigment,out float rounded,out float orientation){
 float id=float(gl_InstanceID),seed=hash(id),lane=mod(id,3.0);
 vec2 cell=vec2(mod(id,grid.x),floor(id/grid.x));
 vec2 source=rect.xy+(cell+.5)/grid*rect.zw;
 // Same soft stardust gathering cloud as GenerationParticles: departing and arriving dust meet seamlessly.
 float finishing=orbitShape.z;
 float seed2=hash(id+31.7),seed3=hash(id+73.1);
 float baseAngle=id*2.39996323+lane*2.0943951;
 float radial=pow(seed2,.72);
 float swirl=orbitRotation*(1.15-radial*.45)*(lane==1.0?-.72:.92);
 float angle=baseAngle+swirl+radial*1.15;
 float r=orbitShape.x*(.14+radial*.92);
 float aspectX=1.14-finishing*.12,aspectY=.84+finishing*.10;
 float flutter=(3.2+radial*5.2)*(1.0-finishing*.45);
 vec2 cloud=vec2(cos(angle)*r*aspectX,sin(angle)*r*aspectY);
 cloud+=vec2(sin(orbitShape.w*.75+seed3*6.2831853+radial*3.0),cos(orbitShape.w*.58+seed*6.2831853-radial*2.4))*flutter;
 vec2 destination=orbitCenter.xy+cloud;
 position=destination;
 float hero=step(.93,seed3);
 vec2 cloudSize=vec2(.95+seed*1.05+hero*.85);
 float cloudAlpha=(mix(.14,.038,radial)*(.86+finishing*.24)+hero*.28)*orbitOpacity;
 dimensions=cloudSize; opacity=cloudAlpha; pigment=1.0; rounded=1.0; orientation=0.0;
 if(dust>=0.0){
  float delay=(cell.x/grid.x)*.30+(cell.y/grid.y)*.07+seed*.11;
  float age=max(0.0,dust-delay), grain=smoothstep(.015,.42,age);
  float flight=max(0.0,age-.025), drift=flight*(1.0-exp(-flight*6.0));
  vec2 wind=vec2(34.0+seed*49.0,-8.0-hash(id+7.0)*17.0);
  vec2 flutterDrift=vec2(sin(seed*21.0+flight*3.0),cos(seed*17.0+flight*2.2)*.5)*flight*flight*8.0;
  vec2 blown=source+wind*drift+flutterDrift;
  vec2 dustSize=mix(rect.zw/grid*tileOverlap,vec2(.65+seed*.7),grain);
  float dustAlpha=1.0-smoothstep(.60+seed*.16,1.75+seed*.16,age);
  float join=clearing>.5?0.0:smoothstep(.55,2.0,dust);
  vec2 offset=blown-orbitCenter.xy;
  position=mix(blown,destination,join)+vec2(-offset.y,offset.x)*sin(join*3.14159)*.20;
  dimensions=mix(dustSize,cloudSize,join);opacity=mix(dustAlpha,cloudAlpha,join);
  pigment=join*join;rounded=mix(grain,1.0,join);orientation=0.0;
 }
}
void main(){
 vec2 corners[6]=vec2[6](vec2(0,0),vec2(1,0),vec2(0,1),vec2(0,1),vec2(1,0),vec2(1,1));
 vec2 corner=corners[gl_VertexID];
 float id=float(gl_InstanceID),seed=hash(id);band=int(mod(id,3.0));
 vec2 cell=vec2(mod(id,grid.x),floor(id/grid.x));uv=(cell+corner)/grid;local=corner*2.0-1.0;
 vec2 position,dimensions;float orientation;
 if(revealProgress>=0.0){
  waitingPose(departureRect,departureDust,position,dimensions,alpha,mixColor,rounding,orientation);
  float t=clamp(revealProgress,0.0,1.0);
  vec2 location=(cell+.5)/grid;
  float delay=.15*location.y+.07*location.x+.04*seed;
  float formation=clamp((t-delay)/(.95-delay),0.0,1.0);
  float arrival=formation*formation*formation*(formation*(formation*6.0-15.0)+10.0);
  vec2 target=imageRect.xy+(cell+.5)/grid*imageRect.zw;
  vec2 offset=position-target;
  position=mix(position,target,arrival)+vec2(-offset.y,offset.x)*sin(arrival*3.14159)*(.10+.04*float(band));
  dimensions=mix(dimensions,imageRect.zw/grid*tileOverlap,arrival);
  alpha=mix(alpha,1.0,arrival);
  mixColor*=1.0-smoothstep(.08,.82,arrival);
  rounding=max(rounding*(1.0-smoothstep(.3,1.0,arrival)),sin(arrival*3.14159)*.9);
  orientation*=1.0-arrival;
 }else waitingPose(imageRect,dustTime,position,dimensions,alpha,mixColor,rounding,orientation);
 vec2 offset=(corner-.5)*dimensions;
 position+=vec2(offset.x*cos(orientation)-offset.y*sin(orientation),offset.x*sin(orientation)+offset.y*cos(orientation));
 pixelPosition=position;
 gl_Position=vec4(position/viewport*vec2(2.0,-2.0)+vec2(-1.0,1.0),0,1);
}`
export const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D artwork;
uniform sampler2D resultArtwork;
uniform vec3 pigments[3];
uniform vec3 resultPigments[3];
uniform float light;
uniform float revealProgress;
uniform vec4 imageRect;
uniform float imageRadius;
in vec2 uv;
in vec2 local;
in vec2 pixelPosition;
in float mixColor;
in float alpha;
in float rounding;
flat in int band;
out vec4 color;
void main(){
 float takeover=smoothstep(0.0,.22,max(0.0,revealProgress));
 vec4 texel=texture(artwork,uv);
 if(revealProgress>=0.0)texel=mix(texel,texture(resultArtwork,uv),takeover);
 float luminance=dot(texel.rgb,vec3(.2126,.7152,.0722));
 vec3 ink=texel.rgb*min(1.0,.42/max(luminance,.001));
 vec3 textureColor=mix(texel.rgb,ink,light*rounding);
 float coverage=mix(alpha,pow(max(alpha,0.0),.76),light*rounding);
 float mask=mix(1.0,1.0-smoothstep(.62,1.0,length(local)),rounding);
 if(revealProgress>=0.0){
  vec2 halfSize=imageRect.zw*.5;
  vec2 corner=abs(pixelPosition-imageRect.xy-halfSize)-(halfSize-vec2(imageRadius));
  float edge=length(max(corner,vec2(0)))+min(max(corner.x,corner.y),0.0)-imageRadius;
  mask*=mix(1.0,1.0-smoothstep(-.5,.5,edge),smoothstep(.7,.88,revealProgress));
 }
 vec3 pigment=mix(pigments[band],resultPigments[band],takeover);
 color=vec4(mix(textureColor,pigment,mixColor),texel.a*coverage*mask);
}`
