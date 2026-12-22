'use strict'

const { spawn } = require('node:child_process')
const { watchSoloist } = require('./soloist-control')
const { startPipeWire } = require('./soloist-pipewire')
const { sourceSettings, initialPercent, createSource } = require('./soloist-source')

function soloistArgs(settings, sinkName, dataDir, cacheDir) {
    return [
        '--device-name', settings.audioSourceDisplayName,
        '--data-dir', dataDir, '--cache-dir', cacheDir, '--cache-size', String(settings.soloistCacheMB),
        '--audio-device', sinkName, '--ws', '127.0.0.1:0',
        '--volume-passthrough', '--initial-volume', String(initialPercent(settings)),
        '--volume-normalization', 'normal'
    ]
}

function startSource(settings, udp, { dataDir, cacheDir, exit, bridge = startPipeWire,
    launch = spawn, watch = watchSoloist }) {
    let stopping = false
    let player, audio, stopWatching, controlTimer

    function setStatus(state, db) {
        const changed = global.captureState !== state
        if (!changed && global.volumeOut === db) return
        global.volumeOut = db
        global.captureState = state
        if (changed) {
            console.log('Spotify', settings.audioSourceDisplayName, state)
            udp.sendStatusUpdatetoControl()
        }
        udp.sendStatusUpdatetoSink()
    }

    const source = createSource({ settings, udp, setStatus, correction: () => global.ntpCorrection })
    udp.syncErrorData.on('syncErrorData', source.onSync)

    function stop(error, code = error ? 1 : 0) {
        if (stopping) return
        stopping = true
        if (error) console.error(error.message)
        clearTimeout(controlTimer)
        stopWatching?.()
        udp.syncErrorData.off('syncErrorData', source.onSync)
        setStatus('idle', settings.volume_db_min)
        // systemd cleans up the service cgroup if a child is unresponsive.
        const timeout = setTimeout(() => exit(code), 4000)
        const closed = new Promise(resolve => {
            if (!player || !player.pid || player.exitCode !== null || player.signalCode !== null) return resolve()
            player.once('close', resolve)
            player.kill()
        })
        Promise.allSettled([closed, audio?.stop()]).then(() => {
            clearTimeout(timeout)
            exit(code)
        })
    }

    function onConnected(connected) {
        if (stopping) return
        clearTimeout(controlTimer)
        if (connected) {
            console.log('Soloist control connected for', settings.audioSourceDisplayName)
        } else {
            // Soloist can start without its API if the listener fails. In
            // passthrough mode we cannot safely play without volume updates.
            controlTimer = setTimeout(() => stop(new Error('Soloist WebSocket unavailable for 45 seconds')), 45000)
        }
    }

    async function start() {
        audio = bridge({ onPcm: source.onPcm, onError: stop })
        await audio.ready
        if (stopping) return
        const args = soloistArgs(settings, audio.sinkName, dataDir, cacheDir)
        player = launch('/usr/local/bin/soloist', args, { env: audio.env, stdio: ['ignore', 'inherit', 'inherit'] })
        player.once('error', stop)
        player.once('exit', (code, signal) => {
            if (code === 10) return stop(new Error('Spotify Soloist build expired. Run sudo node install-setup.js --update-soloist.'), 10)
            stop(new Error('Spotify Soloist exited (' + (signal || code) + ')'))
        })
        onConnected(false)
        stopWatching = watch({ dataDir, onState: source.onState, onConnected })
    }

    start().catch(stop)
    return () => stop()
}

function configureTransport(settings) {
    // buffertoudp shares this setup with every existing SmartSoundSync sink.
    Object.assign(global, {
        settings,
        reported_exact_rate: settings.source_rate,
        reported_period_size: settings.source_period_size,
        reported_buffer_size: settings.source_buffer_periods * settings.source_period_size,
        reported_channels: settings.source_channels,
        playback_buffer_size: settings.playback_buffer_periods * settings.playback_period_size,
        desired_playback_delay: 0,
        volumeOut: settings.volume_db_min
    })
}

function main() {
    const { STATE_DIRECTORY: dataDir, CACHE_DIRECTORY: cacheDir } = process.env
    if (!dataDir || !cacheDir) throw new Error('Run this source via the installed SmartSoundSync Spotify service')
    require('./common')
    const settings = sourceSettings(global.settings, JSON.parse(process.argv[2] || '{}'))
    configureTransport(settings)
    const udp = require('./buffertoudp')
    const stop = startSource(settings, udp, { dataDir, cacheDir, exit: code => process.exit(code) })
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
}

if (require.main === module) main()
module.exports = { startSource, configureTransport }
