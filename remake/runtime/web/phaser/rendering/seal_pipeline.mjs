function samplerChain(n) {
  const lines = ['vec4 T(vec2 uv) {'];
  for (let i = 0; i < n - 1; i += 1) lines.push(`  if (outTexId < ${i}.5) return texture2D(uMainSampler[${i}], uv);`);
  lines.push(`  return texture2D(uMainSampler[${n - 1}], uv);`, '}');
  return lines.join('\n');
}

function buildFrag(n) {
  return `
#define SHADER_NAME SEAL_EFFECTS_FS
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform sampler2D uMainSampler[${n}];

varying vec2 outTexCoord;
varying float outTexId;
varying float outTintEffect;
varying vec4 outTint;
varying vec3 outColorEffects;

%SAMPLER%

void main () {
  vec4 texture = T(outTexCoord);
  if (outColorEffects.x > 0.0) {
    float mask = floor(outColorEffects.x / 512.0);
    float amount = mod(outColorEffects.x, 512.0);
    vec3 channels = vec3(mod(mask,2.0),mod(floor(mask/2.0),2.0),mod(floor(mask/4.0),2.0));
    // 52B2FD subtracts packed RGB565 channel units, clamping each at zero.
    vec3 native = max(floor(texture.rgb * vec3(31.0,63.0,31.0) + 0.5) - channels * amount, vec3(0.0));
    texture.rgb = (native * vec3(8.0,4.0,8.0) + floor(native / vec3(4.0,16.0,4.0))) / 255.0;
  }
  if (outColorEffects.y > 0.5) {
    // 551B05/552039 reveal source pixels with a vertical/horizontal scan.
    // The native per-pixel weight starts at minX-y / minX-x and adds eight
    // each render visit. It is independent of the actor's overall opacity.
    float current = max(0.0, floor(outColorEffects.z + 0.0005));
    float target = texture.a * 255.0;
    float reveal = current >= target ? 1.0 : current * 255.0 / (256.0 * max(target, 1.0));
    texture *= reveal;
  }
  vec4 texel = vec4(outTint.bgr * outTint.a, outTint.a);
  vec4 color = texture * texel;
  if (outTintEffect == 1.0) {
    color.rgb = mix(texture.rgb, outTint.bgr * outTint.a, texture.a);
  } else if (outTintEffect == 2.0) {
    color = texel;
  }
  gl_FragColor = color;
}
`.replace('%SAMPLER%', samplerChain(n));
}

const vertex = `precision highp float;
uniform mat4 uProjectionMatrix;
attribute vec2 inPosition;
attribute vec2 inTexCoord;
attribute float inTexId;
attribute float inTintEffect;
attribute vec4 inTint;
attribute vec3 inColorEffects;
varying vec2 outTexCoord;
varying float outTexId;
varying float outTintEffect;
varying vec4 outTint;
varying vec3 outColorEffects;
void main(){
  gl_Position=uProjectionMatrix*vec4(inPosition,1.0,1.0);
  outTexCoord=inTexCoord;outTexId=inTexId;outTintEffect=inTintEffect;
  outTint=inTint;outColorEffects=inColorEffects;
}`;

export const SEAL_PIPELINE = 'SealEffects';

// One multi-texture pipeline shared by the main and interface renderers.
// Native color-subtract and scan-reveal metadata travel with vertices without switching pipelines.
export function sealPipeline(Phaser) {
  return class SealPipeline extends Phaser.Renderer.WebGL.Pipelines.MultiPipeline {
    constructor(game) {
      const {FLOAT, UNSIGNED_BYTE: UBYTE} = Phaser.Renderer.WebGL;
      super({
        game, name: SEAL_PIPELINE, vertShader: vertex, fragShader: buildFrag(game.renderer.maxTextures), attributes: [
          {name: 'inPosition', size: 2, type: FLOAT}, {name: 'inTexCoord', size: 2, type: FLOAT},
          {name: 'inTexId', size: 1, type: FLOAT}, {name: 'inTintEffect', size: 1, type: FLOAT},
          {name: 'inTint', size: 4, type: UBYTE, normalized: true},
          {name: 'inColorEffects', size: 3, type: FLOAT},
        ],
      });
    }
    // MultiPipeline's native writers assume seven components. All entry points
    // must write our ten-component layout, including Graphics triangles.
    batchVert(x, y, u, v, unit, effect, tint, colorSubtract = 0, appearance = null) {
      const f = this.vertexViewF32, b = this.vertexViewU32;
      let at = this.vertexCount * this.currentShader.vertexComponentCount;
      f[at++] = x; f[at++] = y; f[at++] = u; f[at++] = v; f[at++] = unit; f[at++] = effect; b[at++] = tint;
      f[at++] = colorSubtract;
      f[at++] = appearance === null ? 0 : 1; f[at++] = appearance ?? 0;
      this.vertexCount++; this.currentBatch.count = this.vertexCount - this.currentBatch.start;
    }
    batchQuad(object, x0, y0, x1, y1, x2, y2, x3, y3, u0, v0, u1, v1, tl, tr, bl, br, effect = 0, texture, unit = this.currentUnit) {
      const flushed = this.shouldFlush(6); if (flushed) this.flush();
      if (!this.currentBatch) unit = this.setTexture2D(texture);
      const colorSubtract = object?.nativeColorSubtract ?? 0;
      const scan = object?.nativeAppearance;
      this.batchVert(x0, y0, u0, v0, unit, effect, tl, colorSubtract, scan?.[0] ?? null);
      this.batchVert(x1, y1, u0, v1, unit, effect, bl, colorSubtract, scan?.[1] ?? null);
      this.batchVert(x2, y2, u1, v1, unit, effect, br, colorSubtract, scan?.[2] ?? null);
      this.batchVert(x0, y0, u0, v0, unit, effect, tl, colorSubtract, scan?.[0] ?? null);
      this.batchVert(x2, y2, u1, v1, unit, effect, br, colorSubtract, scan?.[2] ?? null);
      this.batchVert(x3, y3, u1, v0, unit, effect, tr, colorSubtract, scan?.[3] ?? null);
      this.onBatch(object); return flushed;
    }
    batchTri(object, x0, y0, x1, y1, x2, y2, u0, v0, u1, v1, t0, t1, t2, effect, texture, unit = this.currentUnit) {
      const flushed = this.shouldFlush(3); if (flushed) this.flush();
      if (!this.currentBatch) unit = this.setTexture2D(texture);
      this.batchVert(x0, y0, u0, v0, unit, effect, t0);
      this.batchVert(x1, y1, u0, v1, unit, effect, t1);
      this.batchVert(x2, y2, u1, v1, unit, effect, t2);
      this.onBatch(object); return flushed;
    }
  };
}
