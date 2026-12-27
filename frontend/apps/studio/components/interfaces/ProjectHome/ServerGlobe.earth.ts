import type { GlobeRotation } from './ServerGlobe.utils'

/**
 * Draws the Earth as a lit ball from one flat picture of its surface, on the graphics
 * card. One rectangle covers the canvas and every pixel works out which spot on the
 * Earth it is looking at, so there is no 3D library and no mesh, and a phone keeps up.
 * The picture ships with Studio (public/img/earth); nothing comes from another host.
 */

export const EARTH_TEXTURE_PATH = '/img/earth/blue-marble-2048.jpg'

const VERTEX_SHADER = `
attribute vec2 aCorner;
void main() {
  gl_Position = vec4(aCorner, 0.0, 1.0);
}
`

// uFacing is the longitude and latitude at the middle of the globe, in radians. It is the
// same view d3's orthographic projection gives for rotate([-longitude, -latitude]), so
// the pins laid over the canvas land on the right places.
const FRAGMENT_SHADER = `
precision highp float;
uniform sampler2D uSurface;
uniform vec2 uCentre;
uniform float uRadius;
uniform vec2 uFacing;
uniform vec4 uGlow;
uniform vec3 uTone;

const float PI = 3.141592653589793;

void main() {
  vec2 p = (gl_FragCoord.xy - uCentre) / uRadius;
  float distance = length(p);

  if (distance > 1.0) {
    // Air around the globe, fading out quickly.
    float fade = exp(-(distance - 1.0) * 14.0) * uGlow.a;
    gl_FragColor = vec4(uGlow.rgb * fade, fade);
    return;
  }

  float z = sqrt(1.0 - distance * distance);
  vec3 normal = vec3(p, z);

  float sinLat = sin(uFacing.y);
  float cosLat = cos(uFacing.y);
  float north = normal.y * cosLat + normal.z * sinLat;
  float towards = normal.z * cosLat - normal.y * sinLat;
  float longitude = uFacing.x + atan(normal.x, towards);
  float latitude = asin(clamp(north, -1.0, 1.0));

  vec2 uv = vec2(fract(longitude / (2.0 * PI) + 0.5), 0.5 - latitude / PI);
  vec3 surface = texture2D(uSurface, uv).rgb;

  // The photograph is used for its detail only, not its colours: water becomes one flat
  // grey and land a grey that follows how bright the ground is, so the globe matches the
  // black and white dashboard in both themes.
  float water = smoothstep(0.02, 0.10, surface.b - max(surface.r, surface.g));
  float brightness = dot(surface, vec3(0.299, 0.587, 0.114));
  float land = mix(uTone.y, uTone.z, smoothstep(0.05, 0.85, brightness));
  float grey = mix(land, uTone.x, water);

  // Lit from the upper left, with a thin haze of the air's own grey towards the edge.
  float light = clamp(dot(normal, normalize(vec3(-0.45, 0.5, 0.75))), 0.0, 1.0);
  vec3 colour = vec3(grey) * (0.55 + 0.6 * light);
  float haze = pow(1.0 - z, 2.6);
  colour = mix(colour, uGlow.rgb, haze * 0.35);

  float edge = 1.0 - smoothstep(1.0 - 1.5 / uRadius, 1.0, distance);
  float air = (1.0 - edge) * uGlow.a;
  gl_FragColor = vec4(colour * edge + uGlow.rgb * air, edge + air);
}
`

export interface EarthView {
  /** Size of the canvas in CSS pixels, and how many device pixels each one is. */
  width: number
  height: number
  ratio: number
  /** Radius of the globe in CSS pixels. */
  radius: number
  rotation: GlobeRotation
  /** Colour and strength of the air around the globe, each 0..1. */
  glow: [number, number, number, number]
  /** Greys of the surface, each 0..1: water, the darkest land, the brightest land. */
  tone: [number, number, number]
}

export interface EarthRenderer {
  render: (view: EarthView) => void
  dispose: () => void
}

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

/** Returns null when the browser cannot do this, so the caller can fall back to the drawn globe. */
export function createEarthRenderer(
  canvas: HTMLCanvasElement,
  surface: TexImageSource
): EarthRenderer | null {
  const gl = canvas.getContext('webgl', { alpha: true, antialias: false, premultipliedAlpha: true })
  if (!gl) return null

  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER)
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER)
  const program = gl.createProgram()
  if (!vertex || !fragment || !program) return null
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null
  gl.useProgram(program)

  const corners = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, corners)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const cornerLocation = gl.getAttribLocation(program, 'aCorner')
  gl.enableVertexAttribArray(cornerLocation)
  gl.vertexAttribPointer(cornerLocation, 2, gl.FLOAT, false, 0, 0)

  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  try {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, surface)
  } catch {
    return null
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

  const uniforms = {
    centre: gl.getUniformLocation(program, 'uCentre'),
    radius: gl.getUniformLocation(program, 'uRadius'),
    facing: gl.getUniformLocation(program, 'uFacing'),
    glow: gl.getUniformLocation(program, 'uGlow'),
    tone: gl.getUniformLocation(program, 'uTone'),
  }
  gl.uniform1i(gl.getUniformLocation(program, 'uSurface'), 0)
  gl.clearColor(0, 0, 0, 0)

  const toRadians = Math.PI / 180

  return {
    render: ({ width, height, ratio, radius, rotation, glow, tone }) => {
      const pixelWidth = Math.round(width * ratio)
      const pixelHeight = Math.round(height * ratio)
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth
        canvas.height = pixelHeight
      }
      gl.viewport(0, 0, pixelWidth, pixelHeight)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.uniform2f(uniforms.centre, pixelWidth / 2, pixelHeight / 2)
      gl.uniform1f(uniforms.radius, radius * ratio)
      gl.uniform2f(uniforms.facing, -rotation[0] * toRadians, -rotation[1] * toRadians)
      gl.uniform4f(uniforms.glow, glow[0], glow[1], glow[2], glow[3])
      gl.uniform3f(uniforms.tone, tone[0], tone[1], tone[2])
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    },
    dispose: () => {
      gl.deleteTexture(texture)
      gl.deleteBuffer(corners)
      gl.deleteProgram(program)
      gl.deleteShader(vertex)
      gl.deleteShader(fragment)
    },
  }
}
