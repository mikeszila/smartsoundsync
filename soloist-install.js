"use strict";

const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const keyFile = "/etc/smartsoundsync/soloist.key";
const executable = "/usr/local/bin/soloist";

function ensureKey(file = keyFile) {
    // The bootstrap script is piped into bash. Never read a secret from its
    // stdin, put it in a command line or echo it to a journal.
    const exists = fs.existsSync(file);
    let key;
    if (exists) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
            throw new Error(`${file} must be a root-owned regular file with mode 0600`);
        }
        key = fs.readFileSync(file, "latin1");
    } else {
        console.log("Generate your personal Spotify Soloist API key at https://developer.spotify.com/dashboard/soloist");
        let tty;
        try {
            tty = fs.openSync("/dev/tty", "r+");
            key = execFileSync("systemd-ask-password", ["--timeout=0", "Spotify Soloist API key:"],
                { stdio: [tty, "pipe", tty], encoding: "latin1" });
        } catch {
            throw new Error(`Run the installer interactively or save the Soloist key on one line in ${file} (root:root, mode 0600) first.`);
        } finally {
            if (tty !== undefined) fs.closeSync(tty);
        }
    }
    if (!/^[!-~]{1,4096}\n?$/.test(key)) {
        throw new Error(`Expected one non-empty Soloist API key without spaces in ${file}`);
    }
    if (!exists) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, key, { flag: "wx", mode: 0o600 });
    }
}

function downloadUrl(arch) {
    // Use the Node userspace architecture, including 32-bit Pi OS on a 64-bit kernel.
    const platform = { x64: "x86_64", arm64: "arm64", arm: "arm32" }[arch];
    if (!platform) throw new Error(`No Spotify Soloist Linux build for ${arch}`);
    return `https://soloist-builds.spotifycdn.com/soloist_release_${platform}.tar.gz`;
}

function checkSoloist(binary) {
    const result = spawnSync(binary, ["--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Cannot run Soloist on this host: ${result.stderr}`);
    const help = result.stdout + result.stderr;
    for (const flag of ["--audio-device", "--volume-passthrough", "--volume-normalization", "--ws", "--cache-size", "--initial-volume"]) {
        if (!help.includes(flag)) throw new Error(`Soloist does not support ${flag}`);
    }
    execFileSync(binary, ["setup-api-key", "--help"], { stdio: "ignore" });
}

// Fetch from Spotify on the destination host. Never package a Soloist binary or API key.
function installSoloist({ update = false, binary = executable } = {}) {
    if (!update && fs.existsSync(binary)) {
        try {
            checkSoloist(binary);
            console.log("Compatible Spotify Soloist installed. Use --update-soloist to refresh it.");
            return;
        } catch (error) {
            console.log(`Replacing incompatible Soloist: ${error.message}`);
        }
    }
    const url = downloadUrl(process.arch);
    console.log(`Installing Spotify Soloist from ${url}`);
    const stage = fs.mkdtempSync(path.join(path.dirname(binary), ".soloist-"));
    try {
        const archive = path.join(stage, "soloist.tar.gz");
        const candidate = path.join(stage, "soloist");
        execFileSync("curl", ["--fail", "--location", "--proto", "=https", "--retry", "3",
            "--silent", "--show-error", "--output", archive, url], { stdio: "inherit" });
        // Write just the executable, ignoring permissions and other archive members.
        const member = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
            .split("\n").find(name => name === "soloist" || name === "./soloist");
        if (!member) throw new Error("Missing soloist executable in Spotify's archive");
        const fd = fs.openSync(candidate, "wx", 0o755);
        try {
            execFileSync("tar", ["-xOzf", archive, "--", member], { stdio: ["ignore", fd, "inherit"] });
        } finally {
            fs.closeSync(fd);
        }
        fs.chmodSync(candidate, 0o755);
        checkSoloist(candidate);
        execFileSync(candidate, ["--version"], { stdio: "inherit" });
        fs.renameSync(candidate, binary);
    } finally {
        fs.rmSync(stage, { recursive: true, force: true });
    }
}

function spotifyUnit(installLocation, source) {
    const name = source.audioSourceDisplayName;
    if (typeof name !== "string" || !name.trim()) throw new Error("Missing Spotify source name");
    if (Object.keys(source).some(key => /api[-_]?key/i.test(key))) {
        throw new Error(`Remove API keys from Spotify config. Save the key in ${keyFile} instead.`);
    }
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 16);
    // Reserve space for PipeWire's Unix socket under XDG_RUNTIME_DIR.
    const id = /^[a-zA-Z0-9._-]{1,40}$/.test(name) ? name : `room-${hash}`;
    const dir = `smartsoundsync-spotify-${id}`;
    const app = `%t/${dir}/app`;
    const bind = JSON.stringify(installLocation.replace(/%/g, "%%") + ":" + app);
    const sourceArg = JSON.stringify(JSON.stringify(source)).replace(/%/g, "%%").split(os.hostname()).join("%H");
    const serviceName = `smartsoundsyncspotify${id}.service`;

    // A private bus, PipeWire socket directory, and credentials per source also
    // work on headless installs without a login session or access to real DACs.
    // The read-only bind makes a checkout beneath a private home accessible.
    const serviceTemplate = `[Unit]
Description=SmartSoundSync Spotify Soloist to UDP (${id})
After=network-online.target avahi-daemon.service
Wants=network-online.target avahi-daemon.service
ConditionFileNotEmpty=${keyFile}

[Service]
Type=simple
DynamicUser=yes
User=sss-${hash}
PrivateDevices=yes
ProtectHome=tmpfs
UMask=0077
RuntimeDirectory=${dir}
RuntimeDirectoryMode=0700
StateDirectory=${dir}
StateDirectoryMode=0700
CacheDirectory=${dir}
CacheDirectoryMode=0700
Environment=HOME=%S/${dir} XDG_RUNTIME_DIR=%t/${dir}
BindReadOnlyPaths=${bind}
WorkingDirectory=${app}
LoadCredential=soloist.key:${keyFile}
ExecStartPre=:/bin/sh -ec 'exec ${executable} setup-api-key --data-dir "$STATE_DIRECTORY" < "$CREDENTIALS_DIRECTORY/soloist.key"'
ExecStart=:/usr/bin/dbus-run-session -- /usr/bin/node ${app}/pipesoloisttoudp.js ${sourceArg}
TimeoutStopSec=10
Restart=always
RestartPreventExitStatus=10
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
    return { serviceName, serviceTemplate };
}

module.exports = { ensureKey, downloadUrl, installSoloist, spotifyUnit };
