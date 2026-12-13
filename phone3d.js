/* CSM D54+ — 3D phone that rides the scroll thread.
   Zero dependencies: tiny WebGL2 renderer that reads CSM_D54plus.glb directly.
   index.html calls  window.csmPhone3D.set({...})  on every scroll update.
   If WebGL2 or the .glb is unavailable, nothing happens and the old dot stays. */
(function(){
'use strict';
var me = document.currentScript;
var SRC = (me && me.getAttribute('data-src')) || 'CSM_D54plus.glb';
var root = document.documentElement;
var TAU = Math.PI * 2;

/* ───────── tiny math ───────── */
function clamp(v,a,b){ return v < a ? a : v > b ? b : v; }
function ease3(t){ t = clamp(t,0,1); return 1 - Math.pow(1 - t, 3); }
function easeIO(t){ t = clamp(t,0,1); return t < .5 ? 4*t*t*t : 1 - Math.pow(-2*t + 2, 3)/2; }
function back(t){ t = clamp(t,0,1); var c1 = 1.9, c3 = c1 + 1; return 1 + c3*Math.pow(t-1,3) + c1*Math.pow(t-1,2); }
function wrap(a){ a = (a + Math.PI) % TAU; if(a < 0) a += TAU; return a - Math.PI; }
function rx(a){ var c=Math.cos(a), s=Math.sin(a); return [1,0,0, 0,c,-s, 0,s,c]; }
function ry(a){ var c=Math.cos(a), s=Math.sin(a); return [c,0,s, 0,1,0, -s,0,c]; }
function rz(a){ var c=Math.cos(a), s=Math.sin(a); return [c,-s,0, s,c,0, 0,0,1]; }
function mul(A,B){ var r=[],i,j; for(i=0;i<3;i++) for(j=0;j<3;j++) r[i*3+j]=A[i*3]*B[j]+A[i*3+1]*B[3+j]+A[i*3+2]*B[6+j]; return r; }
function tr(M){ return new Float32Array([M[0],M[3],M[6],M[1],M[4],M[7],M[2],M[5],M[8]]); }

/* ───────── state sent by the page ───────── */
var S = {vis:false,x:0,y:0,dx:0,dy:1,state:'before',sec:0,sp:0,pos:0,speed:0,done:false,grow:1,reduce:false};
var ready = false, canvas, gl, prog, U = {}, draws = [], mats = [], groups = {}, keyNames = [];
var P = { set:function(o){ for(var k in o) S[k] = o[k]; }, get ready(){ return ready; } };
window.csmPhone3D = P;

/* ───────── GLB loader ───────── */
function parseGLB(buf){
  var dv = new DataView(buf);
  if(dv.getUint32(0,true) !== 0x46546C67) throw new Error('not a glb');
  var off = 12, json = null, binOff = 0;
  while(off < buf.byteLength){
    var len = dv.getUint32(off,true), type = dv.getUint32(off+4,true);
    if(type === 0x4E4F534A) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, off+8, len)));
    else if(type === 0x004E4942) binOff = off + 8;
    off += 8 + len;
  }
  return {json:json, binOff:binOff, buf:buf};
}
function view(g, ai, Type, comps){
  var a = g.json.accessors[ai], bv = g.json.bufferViews[a.bufferView];
  var o = g.binOff + (bv.byteOffset||0) + (a.byteOffset||0), n = a.count * comps;
  if(o % Type.BYTES_PER_ELEMENT) return new Type(g.buf.slice(o, o + n*Type.BYTES_PER_ELEMENT));
  return new Type(g.buf, o, n);
}

function build(g){
  var j = g.json, nodes = j.nodes.filter(function(n){ return n.mesh !== undefined; });
  var V = [], I = [], vcount = 0, i, k;
  var minZ = 1e9, maxZ = -1e9;
  nodes.forEach(function(nd){
    j.meshes[nd.mesh].primitives.forEach(function(p){
      var pos = view(g, p.attributes.POSITION, Float32Array, 3);
      var nor = view(g, p.attributes.NORMAL, Float32Array, 3);
      var uv = p.attributes.TEXCOORD_0 !== undefined ? view(g, p.attributes.TEXCOORD_0, Float32Array, 2) : null;
      var ia = j.accessors[p.indices], idx = view(g, p.indices, ia.componentType === 5125 ? Uint32Array : Uint16Array, 1);
      var n = pos.length/3, first = I.length;
      for(i = 0; i < n; i++){
        V.push(pos[i*3], pos[i*3+1], pos[i*3+2], nor[i*3], nor[i*3+1], nor[i*3+2], uv ? uv[i*2] : 0, uv ? uv[i*2+1] : 0);
      }
      for(i = 0; i < idx.length; i++) I.push(idx[i] + vcount);
      vcount += n;
      var name = nd.name.replace(/_(front|back)$/,'');
      draws.push({first:first, count:idx.length, mat:p.material||0, group:name});
      groups[name] = groups[name] || {off:[0,0,0]};
    });
  });
  var vbo = gl.createBuffer(), ebo = gl.createBuffer(), vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(V), gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(I), gl.STATIC_DRAW);
  [['aP',3,0],['aN',3,12],['aT',2,24]].forEach(function(a){
    var l = gl.getAttribLocation(prog, a[0]); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, a[1], gl.FLOAT, false, 32, a[2]);
  });
  P._vao = vao;
  /* the 12 digit keys, row by row, so they can be pressed and waved */
  keyNames = ['1','2','3','4','5','6','7','8','9','*','0','#'].map(function(c){ return 'key_' + c; }).filter(function(n){ return groups[n]; });
  return decodeImages(g).then(function(tex){
    mats = (j.materials||[]).map(function(m){
      var pb = m.pbrMetallicRoughness || {};
      return {
        base: pb.baseColorFactor || [1,1,1,1], metal: pb.metallicFactor != null ? pb.metallicFactor : 1, rough: pb.roughnessFactor != null ? pb.roughnessFactor : 1,
        tex: pb.baseColorTexture ? tex[j.textures[pb.baseColorTexture.index].source] : null,
        em: m.emissiveTexture ? tex[j.textures[m.emissiveTexture.index].source] : null,
        emK: m.emissiveTexture ? 1 : 0, isScreen: !!m.emissiveTexture
      };
    });
  });
}

function decodeImages(g){
  var j = g.json, max = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 2048);
  return Promise.all((j.images||[]).map(function(im){
    var bv = j.bufferViews[im.bufferView];
    var blob = new Blob([new Uint8Array(g.buf, g.binOff + (bv.byteOffset||0), bv.byteLength)], {type: im.mimeType || 'image/png'});
    return createImageBitmap(blob).then(function(bmp){
      var src = bmp, k = Math.min(1, max / Math.max(bmp.width, bmp.height));
      if(k < 1){
        var c = document.createElement('canvas'); c.width = Math.round(bmp.width*k); c.height = Math.round(bmp.height*k);
        var cx = c.getContext('2d'); cx.imageSmoothingQuality = 'high'; cx.drawImage(bmp, 0, 0, c.width, c.height); src = c;
      }
      var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      var an = gl.getExtension('EXT_texture_filter_anisotropic');
      if(an) gl.texParameterf(gl.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(4, gl.getParameter(an.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      if(bmp.close) bmp.close();
      return t;
    });
  }));
}

/* ───────── shaders ───────── */
var VS = '#version 300 es\n' +
'in vec3 aP; in vec3 aN; in vec2 aT;\n' +
'uniform mat3 uR; uniform vec3 uOff; uniform float uS, uD, uZR; uniform vec2 uSz, uC;\n' +
'out vec3 vN; out vec2 vT;\n' +
'void main(){\n' +
'  vec3 p = uR * ((aP + uOff) * uS);\n' +
'  float w = 1.0 - p.z / uD;\n' +
'  vec2 s = uC + vec2(p.x, -p.y) / w;\n' +
'  vec3 n = vec3(s.x / uSz.x * 2.0 - 1.0, 1.0 - s.y / uSz.y * 2.0, clamp(-p.z / uZR, -1.0, 1.0));\n' +
'  gl_Position = vec4(n * w, w);\n' +
'  vN = uR * aN; vT = aT;\n' +
'}';
var FS = '#version 300 es\nprecision highp float;\n' +
'in vec3 vN; in vec2 vT; out vec4 o;\n' +
'uniform vec4 uBase; uniform float uMetal, uRough, uEmK; uniform int uHasTex, uHasEm;\n' +
'uniform sampler2D uTex, uEm;\n' +
'vec3 env(vec3 r){\n' +
'  float t = r.y * .5 + .5;\n' +
'  vec3 c = mix(vec3(.20,.19,.18), vec3(.96,.98,1.), smoothstep(.15,.95,t));\n' +
'  c += vec3(1.5) * pow(max(dot(r, normalize(vec3(-.5,.7,.55))), 0.), 22.);\n' +
'  c += vec3(.45,.6,.9) * pow(max(dot(r, normalize(vec3(.85,.15,.45))), 0.), 10.);\n' +
'  return c;\n' +
'}\n' +
'void main(){\n' +
'  vec3 N = normalize(vN), V = vec3(0.,0.,1.);\n' +
'  if(dot(N,V) < 0.) N = -N;\n' +
'  vec3 b = uBase.rgb;\n' +
'  if(uHasTex == 1) b *= pow(texture(uTex, vT).rgb, vec3(2.2));\n' +
'  vec3 L = normalize(vec3(-.45,.65,.62));\n' +
'  float hemi = N.y * .5 + .5;\n' +
'  vec3 lit = vec3(.34,.35,.38) * (.55 + .45*hemi) + vec3(1.05,1.0,.94) * max(dot(N,L),0.) + vec3(.22,.28,.4) * max(dot(N, normalize(vec3(.7,-.2,.5))), 0.);\n' +
'  vec3 f0 = mix(vec3(.04), b, uMetal);\n' +
'  float fr = pow(1. - max(dot(N,V),0.), 5.);\n' +
'  vec3 F = f0 + (1. - f0) * fr;\n' +
'  float g = 1. - uRough;\n' +
'  vec3 spec = env(reflect(-V, N)) * F * (g*g*.85 + .12);\n' +
'  vec3 col = b * lit * (1. - uMetal) + spec;\n' +
'  if(uHasEm == 1) col += pow(texture(uEm, vT).rgb, vec3(2.2)) * uEmK;\n' +
'  o = vec4(pow(col, vec3(1./2.2)), 1.);\n' +
'}';
function sh(type, src){ var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if(!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }

/* ───────── animation ───────── */
var A = {yaw:0, iy:0, dirx:0, diry:1, flyW:0, vel:0, lastPos:null, st:0, state:'before', doneT:99, wasDone:false, wave:0,
         lastKey:-1, press:{}, t0:0, appear:1, grown:false, W:0, H:0, hpx:0};
var FLY = [.35,.3,0,.3,.35,1];      // how much the phone follows the line's direction, per section
var SPIN = [1,.75,.15,1,.85,.6];     // how much scrolling spins it, per section

function size(){
  var h = innerWidth < 720 ? 88 : 132;
  if(h === A.hpx) return;
  A.hpx = h;
  var s = Math.round(h * 2.1), d = Math.min(devicePixelRatio || 1, 2);
  canvas.style.width = canvas.style.height = s + 'px';
  canvas.width = canvas.height = Math.round(s * d);
  A.W = s; A.H = d;
}

var last = 0;
function frame(now){
  requestAnimationFrame(frame);
  var dt = Math.min(.05, (now - last)/1000 || .016); last = now;
  var t = now/1000;
  if(!ready) return;
  var off = !S.vis || S.grow <= .002 || S.y < -200 || S.y > innerHeight + 200;
  canvas.style.visibility = off ? 'hidden' : 'visible';
  if(off) return;
  size();

  /* state changes restart the little clocks */
  if(S.state !== A.state){ A.prev = A.state; A.state = S.state; A.st = 0; } else A.st += dt;
  if(S.done && !A.wasDone) A.doneT = 0; else A.doneT += dt;
  A.wasDone = S.done;
  var broken = S.state === 'broken', mended = S.state === 'mended', R = S.reduce;

  /* scroll velocity drives the spin; when you stop it settles to a facing pose */
  if(A.lastPos === null) A.lastPos = S.pos;
  var dPos = clamp(S.pos - A.lastPos, -240, 240); A.lastPos = S.pos;
  A.vel += (Math.abs(dPos)/Math.max(dt,.001) - A.vel) * (1 - Math.exp(-dt*8));
  var sec = clamp(S.sec|0, 0, 5);
  if(!R && !broken) A.yaw += dPos * .0072 * SPIN[sec];
  var idle = 1 - clamp(A.vel/140, 0, 1);
  var restYaw = sec === 4 ? Math.PI : 0;                       // projects: show the back (camera + CSM logo)
  var tgt = Math.round((A.yaw - restYaw)/TAU)*TAU + restYaw;
  A.yaw += (tgt - A.yaw) * (1 - Math.exp(-dt*2.4)) * idle;
  if(R) A.yaw = 0;

  /* smoothed direction of travel */
  var k6 = 1 - Math.exp(-dt*6);
  A.dirx += (S.dx - A.dirx)*k6; A.diry += (S.dy - A.diry)*k6;
  var dl = Math.hypot(A.dirx, A.diry) || 1, dxn = A.dirx/dl, dyn = A.diry/dl;
  var fw = (sec === 2 && !mended) ? 0 : FLY[sec]; if(R) fw = 0;
  A.flyW += (fw - A.flyW) * (1 - Math.exp(-dt*3));
  var lean = -.32*dxn, flyRoll = Math.atan2(-dxn, -dyn);
  var roll = lean + wrap(flyRoll - lean) * A.flyW;

  var sway = R ? 0 : (Math.sin(t*1.3)*.2 + Math.sin(t*.7)*.07) * idle;
  var pitch = -.1 + (R ? 0 : Math.sin(t*.9)*.04) + .5*A.flyW*(sec === 5 ? 1 : .3);
  if(sec === 3 && !R) pitch += easeIO((S.sp - .02)/.35) * TAU;  // skills: flips end over end past the fan
  var yaw = A.yaw + sway, scale = 1, ox = 0, oy = 0, screenK = 1;

  /* grow-in after the preloader */
  scale *= back(S.grow);

  if(broken){
    var u = A.st - .3;
    ox = Math.sin(A.st*70) * 7 * Math.exp(-A.st*5);
    if(u > 0){ oy = u*u*520 + u*20; roll += u*5.5; yaw += u*3; scale *= clamp(1 - u/.9, 0, 1); }
    screenK = 0;
  } else if(A.prev === 'broken' || (A.prev === 'before' && mended)){
    /* the line is mended: phone flips back in and boots up */
    var m = A.st;
    scale *= back(m/.55);
    if(mended && !R) yaw -= (1 - ease3(m/1.2)) * TAU * 2;
    screenK = m < .3 ? 0 : (m < .75 ? (Math.sin(m*90) > 0 ? 1 : .15) : 1);
  }
  if(S.done && !R){
    var d = A.doneT;
    scale *= 1 + .14*Math.exp(-d*4)*Math.sin(d*14);
    screenK = 1 + 1.1*Math.exp(-d*3);
  }
  if(sec === 5 && !S.done) scale *= .92;

  /* keys: typed one by one in the story, waved in skills */
  A.wave += ((sec === 3 && !broken ? 1 : 0) - A.wave) * (1 - Math.exp(-dt*3));
  if(sec === 2 && S.state === 'before' && !R){
    var n = Math.floor(S.sp * 36);
    if(n !== A.lastKey){ A.lastKey = n; A.press[keyNames[(n*5) % (keyNames.length||1)]] = 1; }
  }
  var press = A.press;
  keyNames.forEach(function(nm, i){
    var g = groups[nm], row = (i/3)|0, col = i%3;
    var z = A.wave * .0035 * (.5 + .5*Math.sin(t*5.5 - (row + col)*.7));
    var p = press[nm] || 0; if(p){ z -= .0014 * p; press[nm] = p < .02 ? 0 : p * Math.exp(-dt*9); }
    g.off[2] = z;
  });

  /* ── draw ── */
  var Hpx = A.hpx * scale;
  var M = mul(rz(roll), mul(rx(pitch), ry(yaw)));
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
  gl.useProgram(prog); gl.bindVertexArray(P._vao);
  var px = A.W * A.H;
  gl.uniformMatrix3fv(U.uR, false, tr(M));
  gl.uniform1f(U.uS, (Hpx/.1413) * A.H);
  gl.uniform1f(U.uD, Hpx * 7 * A.H);
  gl.uniform1f(U.uZR, Hpx * 1.1 * A.H);
  gl.uniform2f(U.uSz, px, px);
  gl.uniform2f(U.uC, px/2 + ox*A.H, px/2 + oy*A.H);
  var curMat = -1;
  for(var i = 0; i < draws.length; i++){
    var dr = draws[i];
    if(dr.mat !== curMat){
      curMat = dr.mat; var mt = mats[curMat];
      gl.uniform4fv(U.uBase, mt.base); gl.uniform1f(U.uMetal, mt.metal); gl.uniform1f(U.uRough, mt.rough);
      gl.uniform1i(U.uHasTex, mt.tex ? 1 : 0); gl.uniform1i(U.uHasEm, mt.em ? 1 : 0);
      gl.uniform1f(U.uEmK, mt.isScreen ? screenK : 0);
      if(mt.tex){ gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, mt.tex); }
      if(mt.em){ gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, mt.em); }
    }
    var o = groups[dr.group].off;
    gl.uniform3f(U.uOff, o[0], o[1], o[2]);
    gl.drawElements(gl.TRIANGLES, dr.count, gl.UNSIGNED_INT, dr.first * 4);
  }
  canvas.style.transform = 'translate3d(' + Math.round(S.x - A.W/2) + 'px,' + Math.round(S.y - A.W/2) + 'px,0)';
}

/* ───────── boot ───────── */
function init(){
  canvas = document.createElement('canvas');
  canvas.id = 'p3d'; canvas.setAttribute('aria-hidden', 'true');
  canvas.style.visibility = 'hidden';
  gl = canvas.getContext('webgl2', {alpha:true, premultipliedAlpha:true, antialias:true, depth:true});
  if(!gl) return;
  try{
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if(!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    ['uR','uOff','uS','uD','uZR','uSz','uC','uBase','uMetal','uRough','uEmK','uHasTex','uHasEm','uTex','uEm'].forEach(function(n){ U[n] = gl.getUniformLocation(prog, n); });
    gl.uniform1i(U.uTex, 0); gl.uniform1i(U.uEm, 1);
  }catch(e){ console.warn('phone3d shader', e); return; }
  fetch(SRC).then(function(r){ if(!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
    .then(function(b){ return build(parseGLB(b)); })
    .then(function(){
      document.body.appendChild(canvas);
      size();
      root.classList.add('p3d-on');
      ready = true;
    })
    .catch(function(e){ console.warn('phone3d', e); });
  requestAnimationFrame(frame);
}
if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
