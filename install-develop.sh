#!/bin/bash
# SmartSoundSync bootstrap. Also supports wget ... -O - | sudo /bin/bash.
set -euo pipefail

branch=develop
target=/usr/local/lib/smartsoundsync

function cleanup() {
    # Recover from an interrupted rename without deleting the old installation.
    if [[ -d "$stage/previous" && ! -e "$target" ]]; then
        mv "$stage/previous" "$target" || return
    fi
    rm -rf -- "$stage"
}

function installSmartSoundSync() {
    if (( EUID != 0 )); then
        echo "Please run this as root" >&2
        exit 1
    fi
    if ! command -v unzip >/dev/null || ! command -v wget >/dev/null || [[ ! -x /usr/bin/node ]]; then
        apt-get update
        apt-get install -y wget unzip ca-certificates nodejs
    fi

    mkdir -p /usr/local/lib
    stage=$(mktemp -d /usr/local/lib/.smartsoundsync.XXXXXXXX)
    trap cleanup EXIT
    wget -nv "https://github.com/mikeszila/smartsoundsync/archive/$branch.zip" -O "$stage/source.zip"
    unzip -q "$stage/source.zip" -d "$stage"
    candidate="$stage/smartsoundsync-$branch"
    chown -R "$(stat -c %U "$PWD")" "$candidate"

    # Validate dependencies, Soloist compatibility and credentials before switching.
    (cd "$candidate" && /usr/bin/node install-setup.js --prepare)
    if [[ -e "$target" ]]; then
        mv "$target" "$stage/previous"
    fi
    mv "$candidate" "$target"
    cd "$target"
    /usr/bin/node install-setup.js
}

# Reserve stdin for the bootstrap itself. Secret input uses the controlling TTY.
installSmartSoundSync </dev/null
