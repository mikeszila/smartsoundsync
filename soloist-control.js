const fs = require('node:fs')
const path = require('node:path')
const WebSocketClient = globalThis.WebSocket ?? require('ws')

function readEndpoint(dataDir) {
    // The daemon chooses a free port on each start (--ws 127.0.0.1:0).
    const host = fs.readFileSync(path.join(dataDir, 'ws.addr'), 'utf8').trim()
    const port = fs.readFileSync(path.join(dataDir, 'ws.port'), 'utf8').trim()
    if (host !== '127.0.0.1' || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) {
        throw new Error('Invalid Soloist loopback endpoint')
    }
    return `ws://127.0.0.1:${port}`
}

function volumePercent(value) {
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null
}

// A PipeWire monitor may still produce PCM after a pause, and Soloist itself
// never mutes PCM in passthrough mode. Only trust the current session's state.
function watchSoloist({ dataDir, onState, onConnected, retryMs = 500, WebSocket = WebSocketClient }) {
    let socket, timer, lastState, lastError
    let connected = false

    function setConnected(value) {
        if (connected === value) return
        connected = value
        onConnected?.(value)
    }

    function publish(playing, volume) {
        if (lastState?.playing === playing && lastState.volume === volume) return
        lastState = { playing, volume, muted: volume === null || volume === 0 }
        onState(lastState)
    }

    function retry(reason) {
        if (reason && reason !== lastError) {
            console.warn('Soloist control unavailable, retrying:', reason)
            lastError = reason
        }
        timer = setTimeout(connect, retryMs)
        publish(false, null)
        setConnected(false)
    }

    function connect() {
        try {
            socket = new WebSocket(readEndpoint(dataDir))
        } catch (error) {
            // Soloist writes the discovery files asynchronously on startup.
            retry(error.code === 'ENOENT' ? null : error.message)
            return
        }
        const client = socket
        let loggedIn = false
        let active = false
        let playing = false
        let volume = null

        function refresh() {
            client.send(JSON.stringify({ type: 'command', command: 'get_state' }))
        }

        function disconnect() {
            if (client !== socket) return
            clearTimeout(timer)
            socket = null
            client.close()
            retry('Lost connection to Soloist')
        }

        // Soloist always sends auth_state at connection time, including before pairing.
        timer = setTimeout(disconnect, 5000)
        client.addEventListener('error', disconnect)
        client.addEventListener('close', disconnect)
        client.addEventListener('message', ({ data }) => {
            if (client !== socket) return
            let event
            try {
                event = JSON.parse(data)
            } catch {
                return
            }
            if (event?.type === 'auth_state' && typeof event.logged_in === 'boolean') {
                clearTimeout(timer)
                lastError = null
                const wasLoggedIn = loggedIn
                const wasActive = active
                loggedIn = event.logged_in
                active = loggedIn && event.is_active === true
                if (!active) playing = false
                if (!loggedIn) volume = null
                // Login can take place well after the connection was established.
                if (loggedIn && (!wasLoggedIn || (active && !wasActive))) refresh()
                setConnected(true)
            } else if (loggedIn) {
                switch (event?.type) {
                    case 'playback_state':
                        active = event.is_active === true
                        playing = active && event.status === 'playing'
                        volume = volumePercent(event.volume)
                        break
                    case 'playback_changed':
                        playing = active && event.status === 'playing'
                        break
                    case 'volume_changed':
                        volume = volumePercent(event.volume)
                        break
                    case 'device_changed':
                        active = event.is_active === true
                        if (!active) playing = false
                        else refresh()
                        break
                    default:
                        return
                }
            }
            // Release the old room immediately when playback transfers.
            // Pauses on the current device retain the last reported volume.
            if (!active) volume = null
            publish(playing, volume)
        })
    }

    publish(false, null)
    connect()
    return function stop() {
        clearTimeout(timer)
        const client = socket
        socket = null
        client?.close()
        publish(false, null)
        setConnected(false)
    }
}

module.exports = { watchSoloist }
