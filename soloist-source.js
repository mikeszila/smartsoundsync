'use strict'

// Soloist supplies float audio to PipeWire. Everything downstream of the
// monitor is the same interleaved S16_LE stereo used by udpplay and ecasound.
const RATE = 44100
const FRAME_BYTES = 4
const STARTUP_LIMIT_DB = -20

function sourceSettings(defaults, source) {
    const settings = {
        ...defaults,
        source_period_size: 2048,
        source_buffer_periods: 2,
        playback_period_size: 512,
        playback_buffer_periods: 4,
        setupPriority: 2,
        sourceSampleAdjust: 2,
        soloistCacheMB: 256,
        ...source,
        audioSourceType: 'Spotify'
    }
    if (settings.source_rate !== RATE || settings.source_channels !== 2 || settings.bytesPerSample !== 2) {
        throw new Error('Spotify sources require 44100 Hz, stereo, 16-bit PCM')
    }
    for (const name of ['source_period_size', 'source_buffer_periods', 'playback_period_size', 'playback_buffer_periods']) {
        if (!Number.isSafeInteger(settings[name]) || settings[name] < 1) throw new Error('Invalid ' + name)
    }
    // IPv4 UDP payload less the type, hostname and two double-precision fields.
    if (settings.source_period_size * FRAME_BYTES + 46 > 65507) throw new Error('Spotify source period exceeds UDP packet size')
    if (!Number.isFinite(settings.additional_requested_latency) || settings.additional_requested_latency < 0) {
        throw new Error('Invalid additional_requested_latency')
    }
    if (!Number.isSafeInteger(settings.soloistCacheMB) || (settings.soloistCacheMB !== 0 && settings.soloistCacheMB < 100)) {
        throw new Error('soloistCacheMB must be 0 (unlimited) or at least 100')
    }
    const { volume_db_min: min, volume_db_max: max, volume_shape: shape, initialVolume } = settings
    if (![min, max, shape, initialVolume].every(Number.isFinite) || min >= max || max > 0 || shape <= 0) {
        throw new Error('Invalid Spotify dB range, volume_shape or initialVolume')
    }
    return settings
}

function initialPercent(settings) {
    const { volume_db_min: min, volume_db_max: max, volume_shape: shape, initialVolume } = settings
    const db = Math.min(max, STARTUP_LIMIT_DB, Math.max(min, initialVolume))
    return Math.max(0, Math.round(100 * (1 - Math.pow((max - db) / (max - min), 1 / shape))))
}

// One instance per room. pw-record is clocked by PipeWire and may run even
// when Spotify is idle. Only Spotify's own playback state can claim the sinks.
function createSource({ settings, udp, setStatus, clock = Date.now, correction = () => 1 }) {
    const periodBytes = settings.source_period_size * FRAME_BYTES
    const periodMs = settings.source_period_size * 1000 / RATE
    const leadMs = Math.max(settings.source_buffer_periods * periodMs,
        settings.playback_period_size * settings.playback_buffer_periods * 1000 / RATE) +
        periodMs + settings.additional_requested_latency
    const fraction = Math.min(1, periodMs / 20000)
    const { volume_db_min: min, volume_db_max: max, volume_shape: shape } = settings
    let limited = true
    let active = false
    let muted = true
    let idleDeadline = 0
    let byteOffset = 0
    let filled = 0
    let packet = Buffer.alloc(periodBytes)
    let index = 0
    let sendTime = 0
    let lastClock = 0
    let sinkError = 0
    let sourceError = 0

    function idle() {
        active = false
        muted = true
        filled = sendTime = idleDeadline = 0
        sourceError = sinkError = 0
        setStatus('idle', min)
    }

    function onState(state) {
        const valid = Number.isFinite(state.volume) && state.volume >= 0 && state.volume <= 100
        if (!valid) {
            limited = true
            return idle()
        }
        // Releasing a room causes udpplay to restart. Keep sending silence
        // through short pauses and buffering between tracks, for up to 5 s.
        if (!state.playing) {
            if (!active) return
            if (!idleDeadline) idleDeadline = clock() + 5000
        } else {
            idleDeadline = 0
        }
        const nextMuted = !state.playing || state.muted || state.volume === 0
        let db = nextMuted ? min : min + (max - min) * (1 - (1 - state.volume / 100) ** shape)
        if (limited && !nextMuted) {
            if (db <= STARTUP_LIMIT_DB) limited = false
            else db = STARTUP_LIMIT_DB
        }
        if (nextMuted && !muted) {
            // Zero any samples already in this period before it can be sent.
            packet.fill(0, 0, filled)
        }
        active = true
        muted = nextMuted
        setStatus('active', db)
    }

    function onSync(data) {
        if (!active || !udp.audioSinkList.some(s => s.hostname === data.hostname && s.port === data.port)) return
        if (Number.isFinite(data.sampleAdjustSource)) sourceError += data.sampleAdjustSource
        if (udp.audioSinkList.length > 1 && Number.isFinite(data.sampleAdjustSink)) sinkError += data.sampleAdjustSink
    }

    function sendPeriod(now) {
        // Spread feedback over 20 seconds as in the original Spotify source.
        const sourceStep = sourceError * fraction
        const sinkStep = udp.audioSinkList.length > 1 ? sinkError * fraction : 0
        sourceError -= sourceStep
        sinkError -= sinkStep
        if (sendTime) sendTime += periodMs * correction() - (sourceStep + sinkStep) * 1000 / RATE
        if (!sendTime || sendTime <= now) sendTime = now + leadMs
        udp.sendAudioUDP(packet, sendTime, ++index)
        packet = Buffer.allocUnsafe(periodBytes)
        filled = 0
    }

    function onPcm(chunk) {
        // A Node stream chunk can split a stereo frame or span several periods.
        // Preserve byte alignment even if an idle transition splits a frame.
        let offset = filled === 0 ? (FRAME_BYTES - byteOffset) % FRAME_BYTES : 0
        byteOffset = (byteOffset + chunk.length) % FRAME_BYTES
        if (!active || !chunk.length) return
        const now = clock()
        if (idleDeadline && now >= idleDeadline) return idle()
        if (now < lastClock - leadMs) sendTime = 0
        lastClock = now
        while (offset < chunk.length) {
            const n = Math.min(periodBytes - filled, chunk.length - offset)
            if (muted) packet.fill(0, filled, filled + n)
            else chunk.copy(packet, filled, offset, offset + n)
            offset += n
            filled += n
            if (filled === periodBytes) sendPeriod(now)
        }
    }

    return { onState, onPcm, onSync }
}

module.exports = { sourceSettings, initialPercent, createSource }
