// The board on the GPU (WebGL2). Four programs:
//  - sparks: every card in ONE instanced draw. The card, its picture (contact-sheet tile or a
//    sharp thumbnail), the grey-and-yellow ageing, ghosts and sprout dots are all worked out
//    in the fragment shader, so panning is one draw call with new uniforms.
//  - sprites: text and plates, pre-drawn once into a label texture (labels.js)
//  - lines: the wires, as line segments; Claude's are dashed in the shader
//  - frames: the moss outline round a selected node or a drop target
//
// World units are the old board's CSS pixels: a spark card is 64 wide.

const SPARK_F = 12;   // floats per spark instance
const SPRITE_F = 12;  // floats per sprite instance
const FRAME_F = 8;

const VS_SPARK = `#version 300 es
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 aA;   // x, y, atlas page (-1 none), tile index
layout(location=2) in vec4 aB;   // desaturate, yellow, fade, scale
layout(location=3) in vec4 aC;   // ghost, sprouted, sharp layer (-1 none), focus-dim
uniform vec3 uView; uniform vec2 uSize;
out vec2 vP; flat out vec4 vA; flat out vec4 vB; flat out vec4 vC;
void main() {
  vec2 local = aCorner * 40.0;
  vec2 w = aA.xy + local * aB.w;
  vec2 c = (w * uView.z + uView.xy) / uSize * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
  vP = local; vA = aA; vB = aB; vC = aC;
}`;

const FS_SPARK = `#version 300 es
precision highp float; precision highp sampler2DArray;
in vec2 vP; flat in vec4 vA; flat in vec4 vB; flat in vec4 vC;
uniform sampler2DArray uAtlas; uniform sampler2DArray uSharp; uniform vec3 uTile;
out vec4 o;
const vec3 INK = vec3(35., 31., 27.) / 255.;
const vec3 CARD = vec3(251., 248., 241.) / 255.;
const vec3 PAPER = vec3(241., 235., 223.) / 255.;
const vec3 PENCIL = vec3(140., 131., 118.) / 255.;
const vec3 MOSS = vec3(70., 85., 58.) / 255.;
const vec3 RULE = vec3(214., 204., 185.) / 255.;
const vec3 SEPIA = vec3(226., 201., 147.) / 255.;
float box(vec2 p, vec2 h) { vec2 f = max(fwidth(p), vec2(1e-4)); vec2 c = clamp((h - abs(p)) / f + 0.5, 0.0, 1.0); return c.x * c.y; }
float disc(vec2 p, float r) { float d = length(p); return clamp((r - d) / max(fwidth(d), 1e-4) + 0.5, 0.0, 1.0); }
vec4 over(vec4 top, vec4 bot) { return top + bot * (1.0 - top.a); }
void main() {
  vec2 p = vP;
  bool ghost = vC.x > 0.5;
  vec4 col = vec4(0.0);
  if (!ghost) {
    float s = box(p - vec2(0.0, 1.2), vec2(32.0)) * 0.16;
    col = vec4(INK * s, s);
    float c = box(p, vec2(32.0));
    col = over(vec4(CARD * c, c), col);
  }
  vec2 uv01 = clamp(p / 58.0 + 0.5, 0.0, 1.0);
  float t = uTile.x, cols = uTile.y, pg = uTile.z;
  vec2 org = vec2(mod(vA.w, cols), floor(vA.w / cols)) * t;
  vec4 at = texture(uAtlas, vec3((org + 0.5 + uv01 * (t - 1.0)) / pg, max(vA.z, 0.0)));
  vec4 sh = texture(uSharp, vec3(uv01, max(vC.z, 0.0)));
  float img = box(p, vec2(29.0));
  bool has = vC.z >= 0.0 || vA.z >= 0.0;
  if (has) {
    vec3 c = vC.z >= 0.0 ? sh.rgb : at.rgb;
    float l = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(c, vec3(l), vB.x);
    c *= mix(vec3(1.0), SEPIA, vB.y * 0.75);
    float a = img * (ghost ? 0.12 : 1.0);
    col = over(vec4(c * a, a), col);
  } else if (!ghost) {
    float bars = 0.0;
    for (int r = 0; r < 4; r++) {
      float w = r == 3 ? 30.0 : 50.0;
      bars = max(bars, box(p - vec2(-26.0 + w * 0.5, -21.5 + float(r) * 9.0), vec2(w * 0.5, 1.5)));
    }
    col = over(vec4(RULE * bars, bars), col);
  }
  if (ghost) {
    float edge = abs(max(abs(p.x), abs(p.y)) - 32.0);
    float line = clamp((0.6 - edge) / max(fwidth(edge), 1e-4) + 0.5, 0.0, 1.0) * step(0.5, fract((p.x + p.y + 128.0) / 6.0));
    col = over(vec4(PENCIL * line, line), col);
  }
  col *= 1.0 - vB.z;
  if (vC.y > 0.5 && vC.w < 0.5) {
    vec2 q = p - vec2(-31.5);
    float ring = disc(q, 6.5), dot_ = disc(q, 4.5);
    col = over(vec4(PAPER * ring, ring), col);
    col = over(vec4(MOSS * dot_, dot_), col);
  }
  o = col;
}`;

const VS_SPRITE = `#version 300 es
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 aA;   // x, y, w, h
layout(location=2) in vec4 aB;   // u0, v0, u1, v1
layout(location=3) in vec4 aC;   // rotation, scale with labels (0/1), alpha, -
uniform vec3 uView; uniform vec2 uSize; uniform float uNs;
out vec2 vUV; out float vAlpha;
void main() {
  vec2 local = aCorner * 0.5 * aA.zw;
  float cr = cos(aC.x), sr = sin(aC.x);
  local = vec2(local.x * cr - local.y * sr, local.x * sr + local.y * cr);
  vec2 w = aA.xy + local * (aC.y > 0.5 ? uNs : 1.0);
  vec2 c = (w * uView.z + uView.xy) / uSize * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
  vUV = mix(aB.xy, aB.zw, aCorner * 0.5 + 0.5);
  vAlpha = aC.z;
}`;
const FS_SPRITE = `#version 300 es
precision highp float;
in vec2 vUV; in float vAlpha; uniform sampler2D uTex; out vec4 o;
void main() { o = texture(uTex, vUV) * vAlpha; }`;

const VS_LINE = `#version 300 es
layout(location=0) in vec3 aP;   // x, y, distance along the wire
uniform vec3 uView; uniform vec2 uSize;
out float vD;
void main() {
  vec2 c = (aP.xy * uView.z + uView.xy) / uSize * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
  vD = aP.z;
}`;
const FS_LINE = `#version 300 es
precision highp float;
in float vD; uniform vec4 uColor; uniform float uDash; out vec4 o;
void main() {
  if (uDash > 0.0 && fract(vD / uDash) > 0.4) discard;
  o = vec4(uColor.rgb * uColor.a, uColor.a);
}`;

const VS_FRAME = `#version 300 es
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 aA;   // x, y, w, h (the plate, unscaled)
layout(location=2) in vec4 aB;   // rotation, scale with labels, radius, -
uniform vec3 uView; uniform vec2 uSize; uniform float uNs;
out vec2 vL; flat out vec4 vA; flat out vec4 vB;
void main() {
  vec2 half_ = aA.zw * 0.5 + (aB.w > 0.0 ? 22.0 : 8.0);
  vec2 local = aCorner * half_;
  float cr = cos(aB.x), sr = sin(aB.x);
  vec2 r = vec2(local.x * cr - local.y * sr, local.x * sr + local.y * cr);
  vec2 w = aA.xy + r * (aB.y > 0.5 ? uNs : 1.0);
  vec2 c = (w * uView.z + uView.xy) / uSize * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
  vL = local; vA = aA; vB = aB;
}`;
const FS_FRAME = `#version 300 es
precision highp float;
in vec2 vL; flat in vec4 vA; flat in vec4 vB; out vec4 o;
void main() {
  vec2 h = vA.zw * 0.5 + 4.0;
  vec2 q = abs(vL) - h + vB.z;
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - vB.z;
  float a = clamp((1.5 - abs(d)) / max(fwidth(d), 1e-4) + 0.5, 0.0, 1.0);
  vec3 moss = vec3(70., 85., 58.) / 255.;
  vec3 gold = vec3(190., 128., 30.) / 255.;
  if (vB.w > 0.0) {                       // an echo: a gold ring plus a soft glow outside it
    float glow = exp(-max(d, 0.0) / 7.0) * step(0.0, d) * 0.35;
    float al = max(a * 0.95, glow) * vB.w;
    o = vec4(gold * al, al);
  } else o = vec4(moss * a, a);
}`;

export function createRenderer(canvas) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: "high-performance" });
  if (!gl) throw new Error("WebGL2 is not available");

  const compile = (vs, fs) => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  };
  const P = {
    spark: compile(VS_SPARK, FS_SPARK),
    sprite: compile(VS_SPRITE, FS_SPRITE),
    line: compile(VS_LINE, FS_LINE),
    frame: compile(VS_FRAME, FS_FRAME),
  };

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  // an instanced quad VAO with 3 vec4 attributes per instance
  function instanced(floats) {
    const vao = gl.createVertexArray(), buf = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const stride = floats * 4;
    for (let i = 0; i < floats / 4; i++) {
      gl.enableVertexAttribArray(1 + i);
      gl.vertexAttribPointer(1 + i, 4, gl.FLOAT, false, stride, i * 16);
      gl.vertexAttribDivisor(1 + i, 1);
    }
    gl.bindVertexArray(null);
    return { vao, buf, count: 0, cap: 0 };
  }
  const upload = (set, data, count) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, set.buf);
    if (data.byteLength > set.cap) { gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW); set.cap = data.byteLength; }
    else gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    set.count = count;
  };
  const sets = { sparks: instanced(SPARK_F), lifted: instanced(SPARK_F), under: instanced(SPRITE_F), over: instanced(SPRITE_F), tags: instanced(SPRITE_F), frames: instanced(FRAME_F) };

  // wires
  const lineSets = {};
  for (const k of ["you", "claude", "nn", "lit", "echo"]) {
    const vao = gl.createVertexArray(), buf = gl.createBuffer();
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
    gl.bindVertexArray(null);
    lineSets[k] = { vao, buf, count: 0 };
  }

  // textures
  const blankArray = (unit) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 1);
    return t;
  };
  let atlasTex = blankArray(0), atlasInfo = [80, 25, 2048];
  const SHARP = 256, SHARP_LAYERS = 192;
  const sharpTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, sharpTex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, SHARP, SHARP, SHARP_LAYERS);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  let labelTex = gl.createTexture();

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  return {
    gl, SPARK_F, SPRITE_F, FRAME_F, SHARP_LAYERS,

    resize(w, h) { canvas.width = w; canvas.height = h; gl.viewport(0, 0, w, h); },

    /** Contact-sheet pages (ImageBitmaps of equal width) into one texture array, with mipmaps. */
    setAtlas(pages, tile, cols) {
      const size = pages[0].width;
      gl.deleteTexture(atlasTex);
      atlasTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlasTex);
      const levels = Math.floor(Math.log2(size)) + 1;
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.RGBA8, size, size, pages.length);
      pages.forEach((bm, i) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, bm.width, bm.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, bm));
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      atlasInfo = [tile, cols, size];
    },

    setSharp(layer, bitmap) {
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, sharpTex);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, SHARP, SHARP, 1, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    },

    /** The label texture: a canvas of pre-drawn plates and text. */
    setLabels(cnv) {
      gl.deleteTexture(labelTex);
      labelTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, labelTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cnv);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    },

    sparks: (data, n) => upload(sets.sparks, data, n),
    lifted: (data, n) => upload(sets.lifted, data, n),
    under: (data, n) => upload(sets.under, data, n),      // drift title, pile labels
    over: (data, n) => upload(sets.over, data, n),        // plates
    tags: (data, n) => upload(sets.tags, data, n),        // source tags + slip text (zoomed in)
    frames: (data, n) => upload(sets.frames, data, n),
    lines(name, data) { const s = lineSets[name]; gl.bindBuffer(gl.ARRAY_BUFFER, s.buf); gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW); s.count = data.length / 3; },

    draw(view, W, H, dpr, o) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const common = (prog) => {
        gl.useProgram(prog.p);
        gl.uniform3f(prog.u.uView, view.x, view.y, view.k);
        gl.uniform2f(prog.u.uSize, W, H);
        if (prog.u.uNs) gl.uniform1f(prog.u.uNs, o.ns);
      };
      const sprites = (set) => {
        if (!set.count) return;
        common(P.sprite);
        gl.uniform1i(P.sprite.u.uTex, 2);
        gl.bindVertexArray(set.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, set.count);
      };
      const sparks = (set) => {
        if (!set.count) return;
        common(P.spark);
        gl.uniform1i(P.spark.u.uAtlas, 0); gl.uniform1i(P.spark.u.uSharp, 1);
        gl.uniform3f(P.spark.u.uTile, atlasInfo[0], atlasInfo[1], atlasInfo[2]);
        gl.bindVertexArray(set.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, set.count);
      };
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlasTex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, sharpTex);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, labelTex);

      sprites(sets.under);
      // wires
      common(P.line);
      const ink = [35 / 255, 31 / 255, 27 / 255];
      const gold = [190 / 255, 128 / 255, 30 / 255];
      for (const [name, alpha, dash, col] of [["you", 0.18, 0, ink], ["claude", 0.18, 8, ink], ["nn", 0.3, 0, ink], ["lit", 0.85, 0, ink], ["echo", 0.85, 0, gold]]) {
        const s = lineSets[name];
        if (!s.count) continue;
        gl.uniform4f(P.line.u.uColor, col[0], col[1], col[2], alpha);
        gl.uniform1f(P.line.u.uDash, dash);
        gl.bindVertexArray(s.vao);
        gl.drawArrays(gl.LINES, 0, s.count);
      }
      sparks(sets.sparks);
      if (o.tags) sprites(sets.tags);
      sprites(sets.over);
      if (sets.frames.count) {
        common(P.frame);
        gl.bindVertexArray(sets.frames.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sets.frames.count);
      }
      sparks(sets.lifted);
      gl.bindVertexArray(null);
    },
  };
}
