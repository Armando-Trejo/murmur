package com.personal.murmur

import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.RuntimeShader
import android.graphics.Shader
import androidx.annotation.RequiresApi
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** Everything the light needs to know about a frame. Distances around the cover are measured in half covers. */
internal class LightState {
    var width = 0f; var height = 0f
    var cx = 0f; var cy = 0f; var half = 1f
    /** Where the clock ends and the title begins: beyond them the light steps back for the text. */
    var top = 0f; var bottom = 0f; var side = 0f
    var flow = 0f; var presence = 1f
    var bass = 0f; var mid = 0f; var high = 0f; var level = 0f
    var primary = 0; var secondary = 0; var highlight = 0
    val bands = FloatArray(BANDS)
    val waveAge = FloatArray(WAVES) { -1f }
    val wavePower = FloatArray(WAVES)
    val look = AuraStageView.look(0).copyOf()

    companion object {
        const val BANDS = 32
        const val WAVES = 4
        const val WAVE_LIFE = 1.5f
        const val CORNER = .17f
    }
}

/** The light behind the cover. Two painters, one picture: the GPU (Android 13+) and a small CPU version. */
internal interface LightField {
    fun resize(state: LightState)
    fun draw(canvas: Canvas, state: LightState)
}

@RequiresApi(33)
internal class GpuLight : LightField {
    private val shader = RuntimeShader(SOURCE)
    private val paint = Paint().apply { this.shader = this@GpuLight.shader }
    private val strip = Bitmap.createBitmap(LightState.BANDS, 1, Bitmap.Config.ARGB_8888)
    private val pixels = IntArray(LightState.BANDS)
    private val tongue = BitmapShader(strip, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply { filterMode = BitmapShader.FILTER_MODE_LINEAR }

    override fun resize(state: LightState) {
        shader.setFloatUniform("size", state.width, state.height)
        shader.setFloatUniform("centre", state.cx, state.cy)
        shader.setFloatUniform("unit", state.half)
        shader.setFloatUniform("frame", state.top, state.bottom, state.side)
    }

    override fun draw(canvas: Canvas, state: LightState) {
        prepare(state)
        canvas.drawPaint(paint)
    }

    fun prepare(state: LightState) {
        for (i in pixels.indices) {
            val v = (state.bands[i].coerceIn(0f, 1f) * 255).toInt()
            pixels[i] = Color.rgb(v, v, v)
        }
        strip.setPixels(pixels, 0, pixels.size, 0, 0, pixels.size, 1)
        shader.setInputShader("bands", tongue)
        shader.setFloatUniform("music", state.bass, state.level, state.presence, state.flow % 62.831853f)
        shader.setFloatUniform("look", state.look)
        shader.setFloatUniform("age", state.waveAge)
        shader.setFloatUniform("power", state.wavePower)
        colour("a", state.primary); colour("b", state.secondary); colour("h", state.highlight)
    }

    private fun colour(name: String, c: Int) = shader.setFloatUniform(name, Color.red(c) / 255f, Color.green(c) / 255f, Color.blue(c) / 255f)

    private companion object {
        const val SOURCE = """
uniform float2 size; uniform float2 centre; uniform float unit; uniform float3 frame;
uniform float4 music; uniform float4 look; uniform float4 age; uniform float4 power;
uniform float3 a; uniform float3 b; uniform float3 h;
uniform shader bands;

float ripple(float d, float t, float p) {
  if (t < 0.0) return 0.0;
  float left = 1.0 - t / 1.5;
  // A sharp front that drags a long tail of light.
  float x = d - t * (2.5 - 0.6 * t);
  x = x > 0.0 ? x / (0.035 + 0.05 * t) : x / (0.16 + 0.42 * t);
  return exp(-x * x) * p * left * left;
}

half4 main(float2 p) {
  float2 uv = (p - centre) / unit;
  float2 k = abs(uv) - 0.83;
  float d = length(max(k, 0.0)) + min(max(k.x, k.y), 0.0) - 0.17;
  float out1 = max(d, 0.0);
  float2 dir = uv / (length(uv) + 0.001);

  float bend = d + 0.07 * sin(uv.x * 2.3 + music.w * 1.9) * sin(uv.y * 2.7 - music.w * 1.5);
  float push = ripple(bend, age.x, power.x) + ripple(bend, age.y, power.y) + ripple(bend, age.z, power.z) + ripple(bend, age.w, power.w);
  float2 z = (uv - dir * push * 0.34) * look.x * float2(look.w, 1.0 / look.w);
  float f = music.w;
  for (float i = 1.0; i < 4.5; i += 1.0) {
    z += look.y / i * float2(sin(i * z.y * 1.3 + f + i * 1.7), sin(i * z.x * 1.1 - f * 0.8 + i * 2.3));
  }
  float v = 0.5 + 0.5 * sin(z.x * 1.4 + z.y);
  float s = 0.5 + 0.5 * sin(z.y * 2.1 - z.x + f * 0.5);
  float s2 = s * s; float crest = s2 * s2 * s2 * s2;

  float energy = (0.30 + 0.70 * music.z) * (0.62 + 0.40 * music.y + 0.45 * music.x);
  float near = 1.0 / (1.0 + out1 * out1 * 0.9);
  float3 dye = mix(b, a, smoothstep(0.15, 0.85, s));
  float3 col = dye * (0.10 + 1.15 * v * v) + mix(dye, h, 0.35) * crest * look.z * (0.25 + 0.45 * music.x);
  col *= near * energy;

  float at = acos(clamp(dir.y, -1.0, 1.0)) / 3.14159265;
  float e = bands.eval(float2(at * 31.0 + 0.5, 0.5)).r * music.z;
  float crown = exp(-out1 * 2.6 / (0.08 + 1.05 * e)) * (0.12 + 1.55 * e);
  col += mix(mix(a, b, at * 0.7), h, 0.55 * e * exp(-out1 * 5.0)) * crown;
  col += mix(dye, h, 0.30 * push) * push * (0.35 + 0.95 * v);

  float room = smoothstep(-0.02 * size.y, frame.x + 0.06 * size.y, p.y) * 0.72 + 0.28;
  room *= 1.0 - 0.86 * smoothstep(frame.y - 0.05 * size.y, frame.y + 0.10 * size.y, p.y);
  room *= 1.0 - 0.88 * smoothstep(frame.z - 0.10 * size.x, frame.z + 0.12 * size.x, p.x);
  col = (1.0 - exp(-col * 1.35)) * room;
  float grain = fract(sin(dot(p, float2(12.9898, 78.233))) * 43758.5453) - 0.5;
  return half4(half3(clamp(col + grain / 160.0, 0.0, 1.0)), 1.0);
}
"""
    }
}

/** The same picture on a coarse grid that the canvas stretches: a few thousand cells, no allocations. */
internal class SoftLight : LightField {
    private var columns = 0
    private var rows = 0
    private var bitmap: Bitmap? = null
    private var pixels = IntArray(0)
    // What never changes between frames, per cell.
    private var ux = FloatArray(0); private var uy = FloatArray(0)
    private var dx = FloatArray(0); private var dy = FloatArray(0)
    private var dist = FloatArray(0); private var near = FloatArray(0)
    private var place = FloatArray(0); private var room = FloatArray(0)
    private val source = Rect()
    private val target = RectF()
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.DITHER_FLAG)

    override fun resize(state: LightState) {
        val cell = max(state.width, state.height) / LONG_SIDE
        columns = (state.width / cell).toInt() + 2
        rows = (state.height / cell).toInt() + 2
        val n = columns * rows
        if (pixels.size != n) {
            bitmap = Bitmap.createBitmap(columns, rows, Bitmap.Config.ARGB_8888)
            pixels = IntArray(n)
            ux = FloatArray(n); uy = FloatArray(n); dx = FloatArray(n); dy = FloatArray(n)
            dist = FloatArray(n); near = FloatArray(n); place = FloatArray(n); room = FloatArray(n)
        }
        source.set(0, 0, columns, rows)
        target.set(0f, 0f, columns * cell, rows * cell)
        for (y in 0 until rows) for (x in 0 until columns) {
            val i = y * columns + x
            val px = (x + .5f) * cell; val py = (y + .5f) * cell
            val u = (px - state.cx) / state.half; val v = (py - state.cy) / state.half
            val kx = abs(u) - .83f; val ky = abs(v) - .83f
            val d = hypot(max(kx, 0f), max(ky, 0f)) + min(max(kx, ky), 0f) - .17f
            val len = sqrt(u * u + v * v) + .001f
            ux[i] = u; uy[i] = v; dx[i] = u / len; dy[i] = v / len
            dist[i] = d
            val o = max(d, 0f)
            near[i] = 1f / (1f + o * o * .9f)
            place[i] = (acos((v / len).coerceIn(-1f, 1f)) / PI).toFloat()
            var r = step(-.02f * state.height, state.top + .06f * state.height, py) * .72f + .28f
            r *= 1f - .86f * step(state.bottom - .05f * state.height, state.bottom + .10f * state.height, py)
            r *= 1f - .88f * step(state.side - .10f * state.width, state.side + .12f * state.width, px)
            room[i] = r
        }
    }

    private fun step(a: Float, b: Float, x: Float): Float {
        val t = ((x - a) / (b - a)).coerceIn(0f, 1f)
        return t * t * (3f - 2f * t)
    }

    override fun draw(canvas: Canvas, state: LightState) {
        val picture = bitmap ?: return
        val f = state.flow % (TURN * 10f)
        val (scale, warp, threads, stretch) = state.look
        val sx = scale * stretch; val sy = scale / stretch
        val energy = (.30f + .70f * state.presence) * (.62f + .40f * state.level + .45f * state.bass)
        val thread = threads * (.25f + .45f * state.bass)
        val ar = Color.red(state.primary) / 255f; val ag = Color.green(state.primary) / 255f; val ab = Color.blue(state.primary) / 255f
        val br = Color.red(state.secondary) / 255f; val bg = Color.green(state.secondary) / 255f; val bb = Color.blue(state.secondary) / 255f
        val hr = Color.red(state.highlight) / 255f; val hg = Color.green(state.highlight) / 255f; val hb = Color.blue(state.highlight) / 255f
        for (i in pixels.indices) {
            val d = dist[i]
            // Hidden by the cover.
            if (d < -.25f) { pixels[i] = Color.BLACK; continue }
            val o = max(d, 0f)
            var push = 0f
            val bend = d + .07f * wave(ux[i] * 2.3f + f * 1.9f) * wave(uy[i] * 2.7f - f * 1.5f)
            for (w in 0 until LightState.WAVES) {
                val t = state.waveAge[w]
                if (t < 0f) continue
                val ahead = bend - t * (2.5f - .6f * t)
                val x = if (ahead > 0f) ahead / (.035f + .05f * t) else ahead / (.16f + .42f * t)
                if (x > 2.6f || x < -2.6f) continue
                val left = 1f - t / LightState.WAVE_LIFE
                push += fall(x * x) * state.wavePower[w] * left * left
            }
            var zx = (ux[i] - dx[i] * push * .34f) * sx
            var zy = (uy[i] - dy[i] * push * .34f) * sy
            for (n in 1..4) {
                val k = warp / n
                val nx = zx + k * wave(n * zy * 1.3f + f + n * 1.7f)
                zy += k * wave(n * zx * 1.1f - f * .8f + n * 2.3f)
                zx = nx
            }
            val v = .5f + .5f * wave(zx * 1.4f + zy)
            var s = .5f + .5f * wave(zy * 2.1f - zx + f * .5f)
            val dye = step(.15f, .85f, s)
            s *= s; s *= s; s *= s
            val lit = near[i] * energy
            val body = (.10f + 1.15f * v * v) * lit
            val crest = s * thread * lit

            val at = place[i]
            val spot = at * (LightState.BANDS - 1)
            val low = min(spot.toInt(), LightState.BANDS - 2)
            val e = (state.bands[low] + (state.bands[low + 1] - state.bands[low]) * (spot - low)).coerceIn(0f, 1f) * state.presence
            val crown = fall(o * 2.6f / (.08f + 1.05f * e)) * (.12f + 1.55f * e)
            val white = .55f * e * fall(o * 5f)
            val turn = at * .7f
            val beat = push * (.35f + .95f * v)
            val flash = min(1f, .30f * push)
            val gain = room[i] * 255f
            // One channel at a time: flow, threads, crown and waves, then a soft shoulder.
            val r = channel(ar, br, hr, dye, body, crest, turn, white, crown, beat, flash) * gain
            val g = channel(ag, bg, hg, dye, body, crest, turn, white, crown, beat, flash) * gain
            val b = channel(ab, bb, hb, dye, body, crest, turn, white, crown, beat, flash) * gain
            pixels[i] = Color.BLACK or (r.toInt() shl 16) or (g.toInt() shl 8) or b.toInt()
        }
        picture.setPixels(pixels, 0, columns, 0, 0, columns, rows)
        canvas.drawColor(Color.BLACK)
        canvas.drawBitmap(picture, source, target, paint)
    }

    private fun channel(a: Float, b: Float, h: Float, mixed: Float, body: Float, crest: Float, turn: Float, white: Float, crown: Float, beat: Float, flash: Float): Float {
        val dye = b + (a - b) * mixed
        val edge = a + (b - a) * turn
        val sum = dye * body + (dye + (h - dye) * .35f) * crest + (edge + (h - edge) * white) * crown + (dye + (h - dye) * flash) * beat
        return 1f - fall(sum * 1.35f)
    }

    private companion object {
        const val LONG_SIDE = 104f
        const val TURN = 6.2831855f
        const val TABLE = 2048
        val SINE = FloatArray(TABLE) { kotlin.math.sin(it * TURN / TABLE) }
        /** e^-x for x in 0..8. */
        val FALL = FloatArray(1025) { exp(-it / 128f) }
        fun wave(x: Float): Float = SINE[(x * (TABLE / TURN)).toInt().let { if (x < 0) it - 1 else it } and (TABLE - 1)]
        fun fall(x: Float): Float = if (x >= 8f) 0f else FALL[(x * 128f).toInt()]
    }
}
