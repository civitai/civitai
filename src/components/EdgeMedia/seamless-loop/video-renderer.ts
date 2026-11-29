import type * as Mediabunny from 'mediabunny';

const VERTEX = `#version 300 es
in vec2 position;
in vec2 source;
out vec2 uv;
void main() {
  uv = source;
  gl_Position = vec4(position, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
in vec2 uv;
uniform sampler2D frame;
out vec4 color;
void main() {
  color = texture(frame, uv);
}`;

/** The canvas's corners: clip-space position, then where each lies on the displayed picture. */
const CORNERS = [
  [-1, -1, 0, 1],
  [1, -1, 1, 1],
  [-1, 1, 0, 0],
  [1, 1, 1, 0],
] as const;

/**
 * Where a point of the displayed picture lies on the decoded frame: the frame is rotated clockwise,
 * then flipped horizontally, to be displayed.
 */
export function frameCoordinate(u: number, v: number, rotation: number, flip: boolean) {
  const x = flip ? 1 - u : u;
  if (rotation === 90) return [v, 1 - x];
  if (rotation === 180) return [1 - x, 1 - v];
  if (rotation === 270) return [1 - v, x];
  return [x, v];
}

/**
 * Draws decoded frames through WebGL. Firefox's 2D canvas copies each hardware-decoded frame back
 * from the GPU (10 ms at 864×1056, 20 ms at 1080p), too slow for 60 fps; WebGL keeps it on the GPU,
 * under 1 ms a frame in Chrome, Edge and Firefox.
 */
export class VideoRenderer {
  private orientation = '';

  private constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly program: WebGLProgram,
    private readonly corners: WebGLBuffer,
    private readonly texture: WebGLTexture
  ) {}

  /** Null without WebGL 2. */
  static create(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) return null;
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, FRAGMENT],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    const corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    const position = gl.getAttribLocation(program, 'position');
    const source = gl.getAttribLocation(program, 'source');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(source);
    gl.vertexAttribPointer(source, 2, gl.FLOAT, false, 16, 8);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return new VideoRenderer(gl, program, corners, texture);
  }

  draw(sample: Mediabunny.VideoSample) {
    const gl = this.gl;
    const orientation = `${sample.rotation}:${sample.flip}`;
    if (orientation !== this.orientation) {
      this.orientation = orientation;
      const data = CORNERS.flatMap(([x, y, u, v]) => [
        x,
        y,
        ...frameCoordinate(u, v, sample.rotation, sample.flip),
      ]);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
    }
    const frame = sample.toVideoFrame();
    try {
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } finally {
      frame.close();
    }
  }

  /**
   * Frees this renderer's GPU objects but keeps the context: a lost one can't be got back, and the
   * canvas can get a new player (React's development double mount does exactly that).
   */
  dispose() {
    this.gl.deleteTexture(this.texture);
    this.gl.deleteBuffer(this.corners);
    this.gl.deleteProgram(this.program);
  }
}
