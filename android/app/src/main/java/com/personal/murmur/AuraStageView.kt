package com.personal.murmur

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.os.Build
import android.view.View
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.random.Random

/**
 * MURMUR's music stage. Back to front:
 *  1. one field of light (see [LightField]) dyed with the artwork: it flows with the music, burns around the
 *     cover with the live spectrum, and every beat sends a wave through it that bends what it crosses;
 *  2. sparks thrown from the cover's edge by the strong beats;
 *  3. the cover itself, floating: it leans, breathes with the bass and jumps with the kick.
 * The field morphs to another character with each song and every 90 s, without cuts.
 * It stops drawing by itself when nothing plays.
 */
internal class AuraStageView(context: Context) : View(context) {
    private val density = resources.displayMetrics.density
    private fun dp(value: Float) = value * density

    var allowMotion = true
        set(value) {
            if (field == value) return
            field = value
            if (!value) freeze()
            invalidate()
        }
    var running = false
        set(value) {
            field = value
            lastFrame = 0L
            if (value) invalidate()
        }
    var playing = false
        set(value) {
            if (field == value) return
            field = value
            quiet = 0f
            if (!allowMotion) presence = if (value) 1f else 0f
            invalidate()
        }
    /** Told the light tint of the artwork, for the controls. */
    var onTint: (Int) -> Unit = {}
    internal var spectrumSource: (Long) -> VisualSpectrum? = { HybridMediaService.instance?.visualSpectrum(it) }
    internal var clock: () -> Long = { System.nanoTime() }
    var animating = false; private set

    private val state = LightState()
    private val gpu: LightField? = if (Build.VERSION.SDK_INT >= 33) runCatching { GpuLight() }.getOrNull() else null
    private val soft by lazy(LazyThreadSafetyMode.NONE) { SoftLight() }
    /** Shaders need the hardware canvas; anything else gets the same picture from the CPU. */
    private var light: LightField? = null

    // Looks: the field's character. `look` chases the chosen one.
    private var chosen = lastLook
    private var lookTimer = 0f

    // Palette: [primary, secondary, highlight], cross-faded on track change.
    private val brand = intArrayOf(0xFF7C5CFF.toInt(), 0xFF2F6BFF.toInt(), 0xFFE6DAFF.toInt())
    private val fromPalette = brand.copyOf()
    private val toPalette = brand.copyOf()
    private val palette = brand.copyOf()
    private var paletteMix = 1f

    // Cover.
    private var art: Bitmap? = null
    private var artShader: BitmapShader? = null
    private var oldArt: Bitmap? = null
    private var oldShader: BitmapShader? = null
    private var artMix = 1f

    // Geometry.
    private val scene = RectF()
    private val fallbackScene = RectF()
    private var cx = 0f
    private var cy = 0f
    private var half = 0f

    // Motion.
    private var lastFrame = 0L
    private var time = 0f
    private var quiet = 0f
    private var seenBeats = -1L
    private var springX = 0f
    private var springV = 0f
    /** 1 while it plays; the cover steps back and the light dims when paused. */
    private var presence = 1f
    private var lean = 0f
    private var sheen = 1f
    private var nextWave = 0
    private val raw = FloatArray(LightState.BANDS)
    private val random = Random(0x4D55)

    private class Spark { var x = 0f; var y = 0f; var vx = 0f; var vy = 0f; var age = 1f; var life = 0f; var size = 0f }
    private val sparks = Array(44) { Spark() }
    private var nextSpark = 0

    // Reused drawing objects.
    private val coverPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val shadowPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val edge = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; color = 0x2EFFFFFF }
    private val sheenPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val sheenShade = LinearGradient(0f, 0f, 1f, .35f, intArrayOf(0x00FFFFFF, 0x48FFFFFF, 0x00FFFFFF), null, Shader.TileMode.CLAMP)
    private val sparkShade = RadialGradient(0f, 0f, 1f, intArrayOf(Color.WHITE, 0x66FFFFFF, 0x00FFFFFF), floatArrayOf(0f, .22f, 1f), Shader.TileMode.CLAMP)
    private val sparkPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = sparkShade
        xfermode = PorterDuffXfermode(PorterDuff.Mode.ADD)
    }
    private val matrix = Matrix()
    private val tilt = Matrix()
    private val tiltValues = FloatArray(9)
    private val box = RectF()

    init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }

    /** For previews and tests: a fixed look (0..3), with no morph. */
    internal fun showLook(look: Int) {
        chosen = look.mod(LOOKS.size)
        LOOKS[chosen].copyInto(state.look)
        lookTimer = 0f
        invalidate()
    }

    private fun nextLook() {
        chosen = (chosen + 1) % LOOKS.size
        lastLook = chosen
        lookTimer = 0f
    }

    // ---------------------------------------------------------------- layout

    fun place(left: Float, top: Float, right: Float, bottom: Float) {
        if (right <= left || bottom <= top) return
        if (scene.left == left && scene.top == top && scene.right == right && scene.bottom == bottom) return
        scene.set(left, top, right, bottom)
        layoutStage()
        invalidate()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) = layoutStage()

    private fun layoutStage() {
        if (width <= 0 || height <= 0) return
        val area = if (scene.isEmpty) fallbackScene.apply { set(0f, height * .18f, width.toFloat(), height * .70f) } else scene
        // Room around the cover for its light: it never runs into the clock or the title.
        half = min(area.width() * .36f, area.height() * .41f).coerceAtLeast(dp(40f))
        cx = area.centerX()
        cy = area.centerY()
        state.width = width.toFloat(); state.height = height.toFloat()
        state.cx = cx; state.cy = cy; state.half = half
        state.top = area.top; state.bottom = area.bottom
        // Landscape: the controls live on the right, so the light fades towards them.
        state.side = if (area.right < width * .8f) area.right else width * 4f
        light?.resize(state)
    }

    // ---------------------------------------------------------------- artwork & palette

    fun setArtwork(image: Bitmap?) {
        val usable = image?.takeUnless { it.isRecycled }
        val next = usable?.let { extractPalette(it) } ?: brand
        val square = usable?.let { crop(it) }
        val motion = allowMotion && running
        val changedSong = art != null || oldArt != null
        oldArt = if (motion) art else null
        oldShader = if (motion) artShader else null
        art = square
        artShader = square?.let { BitmapShader(it, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP) }
        artMix = if (motion && (oldArt != null || square != null)) 0f else 1f
        palette.copyInto(fromPalette)
        next.copyInto(toPalette)
        paletteMix = if (motion) 0f else 1f
        if (!motion) toPalette.copyInto(palette)
        else {
            // A new song arrives with a wave of its own light.
            wave(.8f)
            springV += 1.1f
            sheen = 0f
            if (changedSong) nextLook()
        }
        onTint(next[2])
        invalidate()
    }

    private fun crop(image: Bitmap): Bitmap? = runCatching {
        // Video thumbnails carry black bars above and below; the square is cut from the middle.
        val side = min(image.width, image.height)
        if (side <= 0) return null
        val scale = min(1f, 768f / side)
        matrix.setScale(scale, scale)
        Bitmap.createBitmap(image, (image.width - side) / 2, (image.height - side) / 2, side, side, matrix, true)
            .let { if (it === image) it.copy(Bitmap.Config.ARGB_8888, false) else it }
    }.getOrNull()

    private fun extractPalette(image: Bitmap): IntArray {
        val sample = runCatching { Bitmap.createScaledBitmap(image, 16, 16, true) }.getOrNull() ?: return brand
        val votes = FloatArray(12)
        val hsv = FloatArray(3)
        for (y in 0 until sample.height) for (x in 0 until sample.width) {
            Color.colorToHSV(sample.getPixel(x, y), hsv)
            if (hsv[2] >= .17f && hsv[1] >= .22f) votes[(hsv[0] / 30).toInt().coerceIn(0, 11)] += hsv[1] * hsv[2]
        }
        if (sample !== image) sample.recycle()
        val dominant = votes.indices.maxByOrNull { votes[it] } ?: return brand
        if (votes[dominant] < .4f) return brand
        val alternate = votes.indices.filter { abs(it - dominant) in 2..10 }.maxByOrNull { votes[it] }
        val hue = dominant * 30f + 15f
        val second = if (alternate != null && votes[alternate] > votes[dominant] * .30f) alternate * 30f + 15f
        else (hue + 28f) % 360f
        return intArrayOf(
            Color.HSVToColor(floatArrayOf(hue, .80f, 1f)),
            Color.HSVToColor(floatArrayOf(second, .76f, .92f)),
            mix(Color.HSVToColor(floatArrayOf(hue, .24f, 1f)), Color.WHITE, .35f))
    }

    // ---------------------------------------------------------------- frame

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (width <= 0 || height <= 0) return
        if (half == 0f) layoutStage()
        val now = clock()
        val dt = if (lastFrame == 0L) 1f / 60f else ((now - lastFrame) / 1e9f).coerceIn(0f, .05f)
        lastFrame = now
        if (allowMotion) advance(now, dt)
        state.presence = presence
        state.primary = palette[0]; state.secondary = palette[1]; state.highlight = palette[2]

        val painter = gpu?.takeIf { canvas.isHardwareAccelerated } ?: soft
        if (light !== painter) { light = painter; painter.resize(state) }
        painter.draw(canvas, state)
        drawSparks(canvas)
        drawCover(canvas)

        animating = running && allowMotion && isShown && windowVisibility == VISIBLE && (playing || settling())
        if (animating) postInvalidateOnAnimation()
    }

    private fun settling() = quiet < 2.2f || paletteMix < 1f || artMix < 1f || abs(springV) > .01f ||
        abs(springX) > .002f || state.level > .01f || presence > .01f

    private fun advance(now: Long, dt: Float) {
        time += dt
        if (!playing) quiet += dt
        val spectrum = spectrumSource(now)
        val s = state
        if (spectrum != null) {
            for (i in raw.indices) {
                val at = i * (spectrum.bandCount - 1f) / (raw.size - 1)
                val low = at.toInt().coerceAtMost(spectrum.bandCount - 2)
                raw[i] = spectrum.bands[low] + (spectrum.bands[low + 1] - spectrum.bands[low]) * (at - low)
            }
            s.level = spectrum.level; s.bass = spectrum.bass; s.mid = spectrum.mid; s.high = spectrum.high
            if (seenBeats >= 0 && spectrum.beatCount != seenBeats && playing) onBeat(spectrum.beatStrength)
            seenBeats = spectrum.beatCount
        } else {
            val fade = exp(-dt / .15f)
            for (i in raw.indices) raw[i] *= fade
            s.level *= fade; s.bass *= fade; s.mid *= fade; s.high *= fade
        }
        // Neighbours blend, so the light has tongues and not bars.
        val follow = 1f - exp(-dt / .045f)
        for (i in raw.indices) {
            val a = raw[max(0, i - 2)]; val b = raw[max(0, i - 1)]
            val c = raw[min(raw.size - 1, i + 1)]; val d = raw[min(raw.size - 1, i + 2)]
            s.bands[i] += ((a + d) * .12f + (b + c) * .23f + raw[i] * .30f - s.bands[i]) * follow
        }
        s.flow += dt * (if (playing) .30f + s.bass * .75f + s.level * .45f else .10f)

        val towards = 1f - exp(-dt / .32f)
        presence += ((if (playing) 1f else 0f) - presence) * towards

        var remaining = dt
        while (remaining > 0f) {
            val h = min(remaining, 1f / 240f)
            remaining -= h
            springV += (-(SPRING * SPRING) * (springX - s.bass * .028f) - 2f * .36f * SPRING * springV) * h
            springX += springV * h
        }
        springX = springX.coerceIn(-.05f, .11f)
        lean *= exp(-dt / .22f)
        sheen = min(1f, sheen + dt / .95f)

        for (i in 0 until LightState.WAVES) if (s.waveAge[i] >= 0f) {
            s.waveAge[i] += dt
            if (s.waveAge[i] > LightState.WAVE_LIFE) { s.waveAge[i] = -1f; s.wavePower[i] = 0f }
        }
        for (p in sparks) if (p.life > 0f) {
            p.age += dt
            if (p.age >= p.life) { p.life = 0f; continue }
            val drag = exp(-dt * 1.5f)
            p.vx *= drag; p.vy = p.vy * drag - half * .10f * dt
            p.x += (p.vx + sin(time * 1.3f + p.size * 9f) * half * .05f) * dt
            p.y += p.vy * dt
        }

        val morph = 1f - exp(-dt / 1.4f)
        for (i in s.look.indices) s.look[i] += (LOOKS[chosen][i] - s.look[i]) * morph
        if (playing) lookTimer += dt
        if (lookTimer > LOOK_SECONDS) nextLook()

        artMix = min(1f, artMix + dt / .6f)
        if (artMix >= 1f) { oldArt = null; oldShader = null }
        paletteMix = min(1f, paletteMix + dt / .9f)
        val blend = ease(paletteMix)
        for (i in 0 until 3) palette[i] = mix(fromPalette[i], toPalette[i], blend)
    }

    private fun wave(power: Float) {
        state.waveAge[nextWave] = 0f
        state.wavePower[nextWave] = power
        nextWave = (nextWave + 1) % LightState.WAVES
    }

    private fun onBeat(strength: Float) {
        val force = .45f + .55f * strength.coerceIn(0f, 1f)
        wave(force)
        springV += .75f * force
        // It leans to one side and then to the other, like a head following the rhythm.
        lean = (if (seenBeats % 2L == 0L) 1f else -1f) * force
        if (strength > .6f && sheen >= 1f && seenBeats % 8L == 0L) sheen = 0f
        repeat((2 + force * 5).roundToInt()) { spark(force) }
    }

    private fun spark(force: Float) {
        val p = sparks[nextSpark]
        nextSpark = (nextSpark + 1) % sparks.size
        // Born anywhere on the cover's border, thrown away from it.
        val along = random.nextFloat() * 2f - 1f
        val side = random.nextInt(4)
        val nx = when (side) { 0 -> 1f; 1 -> -1f; else -> along * .5f }
        val ny = when (side) { 2 -> 1f; 3 -> -1f; else -> along * .5f }
        p.x = half * (if (side < 2) nx else along)
        p.y = half * (if (side < 2) along else ny)
        val speed = half * (.35f + random.nextFloat() * .75f) * force
        p.vx = nx * speed; p.vy = ny * speed
        p.age = 0f
        p.life = .9f + random.nextFloat() * 1.5f
        p.size = dp(1.6f + random.nextFloat() * random.nextFloat() * 6f)
    }

    /** Animations off: one still, well-lit picture. */
    private fun freeze() {
        state.level = .35f; state.bass = .3f; state.mid = .3f; state.high = .2f
        for (i in state.bands.indices) state.bands[i] = .42f - .18f * i / state.bands.size
        state.waveAge.fill(-1f); state.wavePower.fill(0f)
        for (p in sparks) p.life = 0f
        LOOKS[chosen].copyInto(state.look)
        springX = 0f; springV = 0f; lean = 0f; sheen = 1f
        presence = if (playing) 1f else 0f
        artMix = 1f; paletteMix = 1f
        oldArt = null; oldShader = null
        toPalette.copyInto(palette)
    }

    // ---------------------------------------------------------------- drawing

    private fun drawSparks(canvas: Canvas) {
        for (p in sparks) if (p.life > 0f) {
            val t = p.age / p.life
            val shine = min(1f, t * 8f) * (1f - t) * (1f - t)
            val twinkle = .75f + .25f * sin(time * 9f + p.size * 31f)
            sparkPaint.colorFilter = null
            sparkPaint.alpha = (255 * shine * twinkle).toInt().coerceIn(0, 255)
            canvas.save()
            canvas.translate(cx + p.x, cy + p.y)
            canvas.scale(p.size * 1.7f, p.size * 1.7f)
            canvas.drawCircle(0f, 0f, 1f, sparkPaint)
            canvas.restore()
        }
    }

    private fun drawCover(canvas: Canvas) {
        val size = (.88f + .12f * ease(presence)) * (1f + springX)
        val sway = if (allowMotion) presence else 0f
        canvas.save()
        canvas.translate(cx, cy + sin(time * .8f) * half * .012f * sway)
        tilted((sin(time * .55f) * 3.2f + lean * 3.4f) * sway, (cos(time * .43f) * 2.4f - abs(lean) * 1.2f) * sway)
        canvas.concat(tilt)
        canvas.rotate(lean * .7f * sway)
        canvas.scale(size, size)

        // Contact shadow: a few soft layers, so it needs no blur.
        shadowPaint.color = Color.BLACK
        for (i in 0 until 6) {
            val grow = half * (.012f + i * .022f)
            shadowPaint.alpha = 34 - i * 5
            box.set(-half - grow, -half - grow * .4f, half + grow, half + grow * 1.7f)
            canvas.drawRoundRect(box, half * CORNER + grow, half * CORNER + grow, shadowPaint)
        }

        val old = oldArt
        val oldLight = oldShader
        val fade = ease(artMix)
        if (artMix < 1f && old != null && oldLight != null) drawArt(canvas, oldLight, old, 1f, 255)
        val now = art
        val shader = artShader
        if (now != null && shader != null) drawArt(canvas, shader, now, 1f + (1f - fade) * .06f, (255 * fade).toInt())
        else drawNoArt(canvas, (255 * fade).toInt())

        box.set(-half, -half, half, half)
        if (sheen < 1f) {
            matrix.setScale(half * 1.1f, half * 1.1f)
            matrix.postTranslate(-half * 2.4f + sheen * half * 4f, -half * .3f)
            sheenShade.setLocalMatrix(matrix)
            sheenPaint.shader = sheenShade
            canvas.drawRoundRect(box, half * CORNER, half * CORNER, sheenPaint)
        }
        edge.strokeWidth = dp(1f)
        canvas.drawRoundRect(box, half * CORNER, half * CORNER, edge)
        canvas.restore()
    }

    /** The cover turned in space (degrees around its vertical and horizontal axes), seen from seven half covers. */
    private fun tilted(yaw: Float, pitch: Float) {
        val y = yaw * PI.toFloat() / 180f; val x = pitch * PI.toFloat() / 180f
        val far = half * 7f
        val v = tiltValues
        v[0] = cos(y); v[1] = 0f; v[2] = 0f
        v[3] = sin(x) * sin(y); v[4] = cos(x); v[5] = 0f
        v[6] = sin(y) / far; v[7] = -sin(x) / far; v[8] = 1f
        tilt.setValues(v)
    }

    private fun drawArt(canvas: Canvas, shader: BitmapShader, bitmap: Bitmap, zoom: Float, alpha: Int) {
        val scale = half * 2f / bitmap.width * zoom
        matrix.setScale(scale, scale)
        matrix.postTranslate(-half * zoom, -half * zoom)
        shader.setLocalMatrix(matrix)
        coverPaint.shader = shader
        coverPaint.alpha = alpha
        box.set(-half, -half, half, half)
        canvas.drawRoundRect(box, half * CORNER, half * CORNER, coverPaint)
    }

    /** No artwork: a dark tile with MURMUR's bars. */
    private fun drawNoArt(canvas: Canvas, alpha: Int) {
        coverPaint.shader = null
        coverPaint.color = mix(0xFF12121A.toInt(), palette[0], .16f)
        coverPaint.alpha = alpha
        box.set(-half, -half, half, half)
        canvas.drawRoundRect(box, half * CORNER, half * CORNER, coverPaint)
        coverPaint.color = palette[2]
        coverPaint.alpha = alpha
        for (i in 0 until 5) {
            val tall = half * (BARS[i] + .16f * state.bands[i * 6])
            val x = (i - 2) * half * .2f
            canvas.drawRoundRect(x - half * .045f, -tall, x + half * .045f, tall, half * .045f, half * .045f, coverPaint)
        }
    }

    private fun ease(t: Float) = t * t * (3f - 2f * t)

    private fun mix(a: Int, b: Int, t: Float): Int {
        val k = t.coerceIn(0f, 1f)
        return Color.argb(255,
            (Color.red(a) + (Color.red(b) - Color.red(a)) * k).roundToInt(),
            (Color.green(a) + (Color.green(b) - Color.green(a)) * k).roundToInt(),
            (Color.blue(a) + (Color.blue(b) - Color.blue(a)) * k).roundToInt())
    }

    internal companion object {
        const val CORNER = LightState.CORNER
        const val LOOK_SECONDS = 90f
        const val SPRING = 2f * PI.toFloat() * 2.6f
        private val BARS = floatArrayOf(.16f, .32f, .48f, .26f, .14f)
        /** scale, warp, filaments, stretch. */
        private val LOOKS = arrayOf(
            floatArrayOf(.80f, .95f, .35f, 1.00f), // ink
            floatArrayOf(.62f, 1.25f, .95f, .72f), // silk
            floatArrayOf(1.05f, .70f, .55f, 1.45f), // curtains
            floatArrayOf(.46f, 1.55f, .75f, 1.10f)) // deep water
        val LOOK_COUNT get() = LOOKS.size
        fun look(i: Int) = LOOKS[i]
        private var lastLook = 0
    }
}
