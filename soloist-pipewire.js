'use strict'

const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const sinkName = 'smartsoundsync-soloist'

// Each source has its own server and only a virtual stereo sink. Keep the graph
// at the transport rate so 44.1 kHz music does not make a round trip via 48 kHz.
const config = `
context.properties = {
    default.clock.rate = 44100
    default.clock.allowed-rates = [ 44100 ]
}
context.objects = [
    { factory = adapter
      args = {
          factory.name = support.null-audio-sink
          node.name = ${sinkName}
          media.class = Audio/Sink
          node.always-process = true
          audio.channels = 2
          audio.position = [ FL FR ]
          audio.rate = 44100
      }
    }
]
`

function supports(command, option, env) {
    return execFileSync(command, ['--help'], { env, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 5000 }).includes(option)
}

// Resolve ready on the first monitor samples (silence is expected before play).
// Report startup errors by rejecting ready, and subsequent failures via onError.
function startPipeWire({ onPcm, onError }) {
    const dir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'pw-'))
    const env = { ...process.env, XDG_RUNTIME_DIR: dir, PIPEWIRE_RUNTIME_DIR: dir, PIPEWIRE_REMOTE: 'pipewire-0' }
    const pwEnv = { ...env, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir }
    const children = []
    let socketPoll, watchdog, stopped, streaming = false
    let resolveReady, rejectReady
    const ready = new Promise((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
    })

    function stop(error) {
        if (stopped) return stopped
        clearInterval(socketPoll)
        clearTimeout(watchdog)
        stopped = Promise.all(children.map(({ closed }) => closed))
            .then(() => fs.rmSync(dir, { recursive: true, force: true }))
        for (const { child } of children) child.kill()
        if (!streaming) rejectReady(error || new Error('PipeWire stopped during startup'))
        else if (error) onError(error)
        return stopped
    }

    function run(command, args, output = 'ignore') {
        const child = spawn(command, args, { env: pwEnv, stdio: ['ignore', output, 'inherit'] })
        child.once('error', stop)
        const closed = new Promise(resolve => child.once('close', (code, signal) => {
            resolve()
            stop(new Error(`${command} exited (${signal || code})`))
        }))
        children.push({ child, closed })
        return child
    }

    try {
        const conf = path.join(dir, 'pipewire', 'pipewire.conf.d')
        fs.mkdirSync(conf, { recursive: true })
        fs.writeFileSync(path.join(conf, '90-soloist.conf'), config)

        // WirePlumber 0.4 (Bookworm) uses policy.conf, 0.5 uses a profile.
        // Policy only links streams, without scanning hardware on the host.
        const policy = supports('wireplumber', '--profile', pwEnv)
            ? ['--profile=policy'] : ['--config-file=policy.conf']
        // Older pw-record uses raw stdout for '-', newer releases require --raw.
        const raw = supports('pw-record', '--raw', pwEnv) ? ['--raw'] : []
        run('pipewire', [])
        watchdog = setTimeout(() => stop(new Error('Timed out starting PipeWire monitor')), 15000)
        socketPoll = setInterval(() => {
            if (!fs.existsSync(path.join(dir, 'pipewire-0'))) return
            clearInterval(socketPoll)
            run('wireplumber', policy)
            const recorder = run('pw-record', [
                ...raw, '--target', sinkName, '--properties', '{ "stream.capture.sink": true }',
                '--format', 's16', '--rate', '44100', '--channels', '2', '--channel-map', 'FL,FR',
                '--latency', '512', '-'
            ], 'pipe')
            recorder.stdout.on('error', stop)
            recorder.stdout.on('data', chunk => {
                if (stopped) return
                if (!streaming) {
                    streaming = true
                    clearTimeout(watchdog)
                    watchdog = setTimeout(() => stop(new Error('PipeWire monitor stalled')), 5000)
                    resolveReady()
                }
                watchdog.refresh()
                onPcm(chunk)
            })
        }, 50)
    } catch (error) {
        stop(error)
    }
    return { ready, env, sinkName, stop }
}

module.exports = { startPipeWire }
