"use strict";

const os = require("os");
const fs = require("fs");
const { execSync } = require("child_process");
const { ensureKey, installSoloist, spotifyUnit } = require("./soloist-install");

const installScriptStartMS = Date.now();
const originalConsoleLog = console.log.bind(console);
const originalConsoleError = console.error.bind(console);

function formatElapsedMS(elapsedMS) {
    return `+${(elapsedMS / 1000).toFixed(3)}s`;
}

function formatLogPrefix() {
    return `${new Date().toISOString()} ${formatElapsedMS(Date.now() - installScriptStartMS)}`;
}

console.log = function (...args) {
    originalConsoleLog(formatLogPrefix(), ...args);
};

console.error = function (...args) {
    originalConsoleError(formatLogPrefix(), ...args);
};

String.prototype.replaceAll = function (search, replacement) {
    var target = this;
    return target.split(search).join(replacement);
};

const stopOnly = process.argv.includes("--stop");
const prepareOnly = process.argv.includes("--prepare");

function execSyncPrint(command) {
    const commandStartMS = Date.now();
    console.log(`[exec start] ${command}`);

    try {
        let returnData = execSync(command, { stdio: "inherit" });
        console.log(`[exec done ${formatElapsedMS(Date.now() - commandStartMS)}] ${command}`);
        return returnData;
    } catch (error) {
        console.error(`[exec fail ${formatElapsedMS(Date.now() - commandStartMS)}] ${command}`);
        throw error;
    }
}

function packageIsInstalled(packageName) {
    try {
        const status = String(
            execSync(`dpkg-query -W -f='${"${db:Status-Status}"}' ${packageName} 2>/dev/null`)
        ).trim();

        if (status === "installed") {
            return true;
        } else {
            return false;
        }
    } catch (error) {
        return false;
    }
}

function serviceUnitExists(serviceName) {
    try {
        execSync(`systemctl cat ${serviceName} >/dev/null 2>&1`);
        return true;
    } catch (error) {
        return false;
    }
}

function serviceIsActive(serviceName) {
    try {
        execSync(`systemctl is-active --quiet ${serviceName}`);
        return true;
    } catch (error) {
        return false;
    }
}

function stopDisableServiceIfExists(serviceName) {
    if (!serviceUnitExists(serviceName)) {
        console.log(`service ${serviceName} does not exist, skipping disable`);
        return;
    }

    try {
        execSyncPrint(`systemctl disable --now ${serviceName}`);
    } catch (error) {
        console.log(`Error: could not disable/stop ${serviceName}`, error);
    }
}

function unmaskEnableServiceIfExists(serviceName) {
    if (!serviceUnitExists(serviceName)) {
        console.log(`service ${serviceName} does not exist, skipping enable`);
        return;
    }

    try {
        execSyncPrint(`systemctl unmask ${serviceName}`);
    } catch (error) {
        console.log(`Error: could not unmask ${serviceName}`, error);
    }

    try {
        execSyncPrint(`systemctl enable ${serviceName}`);
    } catch (error) {
        console.log(`Error: could not enable ${serviceName}`, error);
    }
}

let installLocation = process.cwd();

console.log("install location:", installLocation);

let installLocationUser = String(execSync('stat -c "%U" $PWD'));
installLocationUser = installLocationUser.replace(/(\r\n|\n|\r)/gm, "");

execSyncPrint(`chown -R ${installLocationUser} ${installLocation}`);

let configFileDir = "/usr/local/etc/smartsoundsync/";
let configFileName = "config.js";
let configFilePath = configFileDir.concat(configFileName);
let binLocation = "/usr/local/bin/";

function stopExistingServices() {
    for (const service of fs.readdirSync("/lib/systemd/system")) {
        if (!/^smartsoundsync[.a-zA-Z0-9_@-]*\.service$/.test(service)) continue;
        stopDisableServiceIfExists(service);
        fs.unlinkSync(`/lib/systemd/system/${service}`);
    }
}

function writeServiceFile(serviceName, serviceTemplate) {
    console.log(`writing service file ${serviceName}`);
    fs.writeFileSync(`${installLocation}/${serviceName}`, serviceTemplate, "utf8");

    try {
        execSyncPrint(`mv ${installLocation}/${serviceName} /lib/systemd/system/${serviceName}`);
    } catch (error) {
        console.log(`Error: error moving service file to systemd. deleting template ${serviceName}`, error);
        execSyncPrint(`rm ${installLocation}/${serviceName}`);
    }
}

function serviceStart(serviceName) {
    try {
        execSyncPrint(`systemctl enable ${serviceName}`);
    } catch (error) {
        console.log("Error: could not enable", serviceName, error);
    }

    try {
        execSyncPrint(`systemctl start ${serviceName}`);
    } catch (error) {
        console.log("Error: could not start", serviceName, error);
    }
}

function execArgumentsParse(execArguments) {
    execArguments = JSON.stringify(execArguments);
    execArguments = execArguments.replace(/\\/g, "\\\\").replace(/\$/g, "\\$").replace(/'/g, "\\'").replace(/"/g, '\\"');
    execArguments = execArguments.replaceAll(os.hostname(), "%H");
    return execArguments;
}

let hasAirplay = false;
let hasSPDIF = false;
let hasHifiberryDacDSP = false;

let ecasoundChainSetupFileDir = "/usr/local/etc/smartsoundsync/ecasound/";
let ecasoundChainSetupFileName = "chainsetup-file.ecs";
let ecasoundChainSetupFilePath = ecasoundChainSetupFileDir.concat(ecasoundChainSetupFileName);
let ecasoundFilterFileName = "default.ecp";
let ecasoundFilterFilePath = ecasoundChainSetupFileDir.concat(ecasoundFilterFileName);

function makeEcasoundConfig() {
    execSync(`mkdir -p ${ecasoundChainSetupFileDir}`);
    execSync(`cp ${installLocation}/config_examples/${ecasoundChainSetupFileName} ${ecasoundChainSetupFilePath}`);
    execSync(`cp ${installLocation}/config_examples/${ecasoundFilterFileName} ${ecasoundFilterFilePath}`);
    execSyncPrint(`chown -R ${installLocationUser} ${configFileDir}`);
}

function prepareDependencies() {
    const dependencies = Object.keys(require("./package.json").dependencies);
    if (dependencies.some(name => !fs.existsSync(`${installLocation}/node_modules/${name}/package.json`))) {
        if (!fs.existsSync("/usr/bin/npm")) execSyncPrint("apt-get install -y npm");
        execSyncPrint("npm ci --omit=dev --ignore-scripts --no-audit --no-fund");
    }
}

function prepareSpotify(sources) {
    if (Number(process.versions.node.split(".")[0]) < 18) throw new Error("Spotify Soloist requires Node.js 18 or newer for SmartSoundSync");
    const units = new Set();
    for (const source of sources) {
        if (source.audioSourceType !== "Spotify") continue;
        if (!Array.isArray(source.audioSourceClients) || !source.audioSourceClients.length) {
            throw new Error("A Spotify source must have at least one audioSourceClient");
        }
        const { serviceName } = spotifyUnit(installLocation, source);
        if (units.has(serviceName)) throw new Error("Duplicate Spotify source name: " + source.audioSourceDisplayName);
        units.add(serviceName);
    }
    const dependencies = ["ca-certificates", "curl", "pipewire", "pipewire-bin", "wireplumber", "dbus-daemon", "avahi-daemon"];
    const missing = dependencies.filter(name => !packageIsInstalled(name));
    if (missing.length) execSyncPrint(`apt-get install -y --no-install-recommends ${missing.join(" ")}`);
    installSoloist({ update: process.argv.includes("--update-soloist") });
    ensureKey();
}

function getNtpConfigDetails() {
    return {
        ntpConfigPath: "/etc/ntpsec/ntp.conf",
        driftFilePath: "/var/lib/ntpsec/ntp.drift",
        serviceName: "ntpsec",
        packageName: "ntpsec"
    };
}

function buildNtpCommonConfigLines(driftFilePath) {
    return [
        `driftfile ${driftFilePath}`,
        "",
        "# Leap seconds definition provided by tzdata",
        "leapfile /usr/share/zoneinfo/leap-seconds.list",
        "",
        "# Enable this if you want statistics to be logged.",
        "statsdir /var/log/ntpstats/",
        "",
        "statistics loopstats peerstats clockstats",
        "filegen loopstats file loopstats type day enable",
        "filegen peerstats file peerstats type day enable",
        "filegen clockstats file clockstats type day enable",
        "",
        "# Access control configuration; see ntp.conf(5) for details.",
        "restrict -4 default kod notrap nomodify nopeer noquery limited",
        "restrict -6 default kod notrap nomodify nopeer noquery limited",
        "",
        "# Local users may interrogate the ntp server more closely.",
        "restrict 127.0.0.1",
        "restrict ::1",
        "",
        "# Needed for adding pool entries",
        "restrict source notrap nomodify noquery"
    ];
}

function getUpstreamControllerHostname(settings) {
    let upstreamControllerHostname = false;

    if (settings.controller && settings.controller.remoteControllerHostname) {
        upstreamControllerHostname = settings.controller.remoteControllerHostname;
    } else if (settings.sink && settings.sink.controllerHostname) {
        upstreamControllerHostname = settings.sink.controllerHostname;
    } else if (settings.remoteControllerHostname) {
        upstreamControllerHostname = settings.remoteControllerHostname;
    } else if (settings.sources && settings.sources.length) {
        let sourceControllerHostnameList = [];

        settings.sources.forEach(function (sourceSettings) {
            let sourceControllerHostname = sourceSettings.controllerHostname || sourceSettings.ControllerHostname;

            if (
                sourceControllerHostname &&
                !sourceControllerHostnameList.includes(sourceControllerHostname)
            ) {
                sourceControllerHostnameList.push(sourceControllerHostname);
            }
        });

        if (sourceControllerHostnameList.length === 1) {
            upstreamControllerHostname = sourceControllerHostnameList[0];
        }
    }

    if (upstreamControllerHostname === os.hostname()) {
        upstreamControllerHostname = false;
    }

    return upstreamControllerHostname;
}

function buildNtpClientConfig(settings, ntpServerHostname, driftFilePath) {
    let secondaryServerHostname = getUpstreamControllerHostname(settings);

    if (secondaryServerHostname === ntpServerHostname) {
        secondaryServerHostname = false;
    }

    let lines = [
        "# /etc/ntpsec/ntp.conf",
        ""
    ];

    lines = lines.concat(buildNtpCommonConfigLines(driftFilePath));

    lines = lines.concat([
        "",
        "# Prefer the local Smartsoundsync NTP server while on the home network.",
        `server ${ntpServerHostname} prefer iburst minpoll 1 maxpoll 3`,
    ]);

    if (secondaryServerHostname) {
        lines = lines.concat([
            "",
            "# Use the upstream room controller as a secondary local fallback when it is distinct.",
            `server ${secondaryServerHostname} iburst minpoll 2 maxpoll 4`
        ]);
    }

    lines = lines.concat([
        "",
        "# Fallback to public pool servers when the local NTP server is unavailable.",
        "pool 0.us.pool.ntp.org iburst",
        "pool 1.us.pool.ntp.org iburst",
        "pool 2.us.pool.ntp.org iburst",
        "pool 3.us.pool.ntp.org iburst"
    ]);

    return lines.join("\n").concat("\n");
}

function buildNtpServerConfig(driftFilePath) {
    let lines = [
        "# /etc/ntpsec/ntp.conf",
        ""
    ];

    lines = lines.concat(buildNtpCommonConfigLines(driftFilePath));

    lines = lines.concat([
        "",
        "# Sync the local NTP server from the public pool.",
        "pool 0.us.pool.ntp.org iburst",
        "pool 1.us.pool.ntp.org iburst",
        "pool 2.us.pool.ntp.org iburst",
        "pool 3.us.pool.ntp.org iburst",
        "",
        "# Require a reasonable number of good sources before considering the clock sane.",
        "tos minclock 4 minsane 3"
    ]);

    return lines.join("\n").concat("\n");
}

function getNtpStatusServiceSettings(settings) {
    let ntpStatusSettings = {
        ntpServerHostname: settings.ntpServerHostname || os.hostname(),
        ntpStatusPort: 5657
    };

    ntpStatusSettings.remoteNtpStatusHostname = getUpstreamControllerHostname(settings);

    return ntpStatusSettings;
}

function standardizeOnNtpsec() {
    if (!packageIsInstalled("ntpsec")) {
        execSyncPrint(`apt install ntpsec -y`);
    } else {
        console.log("ntpsec already installed");
    }

    stopDisableServiceIfExists("systemd-timesyncd");
    stopDisableServiceIfExists("chrony");
    stopDisableServiceIfExists("ntp");

    if (packageIsInstalled("ntp")) {
        try {
            execSyncPrint(`apt purge ntp -y`);
        } catch (error) {
            console.log("Error: could not purge ntp", error);
        }
    }

    if (packageIsInstalled("chrony")) {
        try {
            execSyncPrint(`apt purge chrony -y`);
        } catch (error) {
            console.log("Error: could not purge chrony", error);
        }
    }

    unmaskEnableServiceIfExists("ntpsec");
}

if (stopOnly) {
    stopExistingServices();
    execSyncPrint("systemctl daemon-reload");
} else {
    prepareDependencies();
    if (fs.existsSync("/usr/local/etc/smartsoundsyncconf.js")) {
        console.log("found old style config.  Converting to new style at", configFilePath);
        execSync(`mkdir -p /usr/local/etc/smartsoundsync/`);
        execSync(`mv /usr/local/etc/smartsoundsyncconf.js ${configFilePath}`);
    }

    // The bootstrap can verify a staged release without replacing a running install.
    if (prepareOnly && !fs.existsSync(configFilePath)) process.exit(0);
    if (fs.existsSync(configFilePath)) {
        console.log("config exists", configFilePath);
    } else {
        execSync(`mkdir -p ${configFileDir}`);
        execSync(`cp ${installLocation}/config_examples/standardconf.js ${configFilePath}`);
        execSyncPrint(`chown -R ${installLocationUser} ${configFileDir}`);
        console.log(`No config found. Created standard config file at ${configFilePath} and default ecasound configuration at ${ecasoundChainSetupFileDir}. Please ensure config is correct for your setup and re-run this script.`);

        makeEcasoundConfig();
        process.exit();
    }

    let settings = require(configFilePath);
    for (const source of settings.sources || []) {
        const clients = source.audioSourceClients;
        if (!source.audioSourceDisplayName && clients?.length) {
            source.audioSourceDisplayName = clients.length === 1 ? clients[0] : clients.map(c => c.slice(0, 3)).join("");
        }
    }
    if (settings.sources && settings.sources.some(source => source.audioSourceType === "Spotify")) {
        prepareSpotify(settings.sources);
    }
    if (prepareOnly) process.exit(0);

    let ntpConfigDetails = getNtpConfigDetails();

    let dependencies = [];

    let dependenciesshairport = [
        "build-essential",
        "xmltoman",
        "autoconf",
        "automake",
        "libtool",
        "libdaemon-dev",
        "libpopt-dev",
        "avahi-daemon",
        "libavahi-client-dev",
        "libconfig-dev",
        "libssl-dev"
    ];

    let dependenciessink = [
        "build-essential",
        "alsa-utils",
        "alsa-tools",
        "libasound2-plugins",
        "ecasound",
        "cmt",
        "swh-plugins",
        "ladspa-sdk",
        "libasound2-dev",
        "cmake"
    ];

    let dependenciesspdif = [
        "build-essential",
        "evtest",
        "libasound2-dev"
    ];

    if (settings.sink) {
        dependencies = dependencies.concat(dependenciessink);

        if (fs.existsSync(ecasoundChainSetupFilePath)) {
            console.log("config exists", ecasoundChainSetupFilePath);
        } else {
            console.log(`No ecasound config file found.  Created standard ecasound config file at ${ecasoundChainSetupFilePath}.  Please ensure config is correct for your setup and re-run this script.`);
            makeEcasoundConfig();
            process.exit();
        }
    }

    if (settings.sources) {
        settings.sources.forEach(function (value, index) {
            if (value.audioSourceType === "Airplay") {
                hasAirplay = true;
            }

            if (value.audioSourceType === "SPDIF") {
                hasSPDIF = true;
            }

            if (value.hasOwnProperty("HifiberryDacDSP") && value.HifiberryDacDSP === true) {
                hasHifiberryDacDSP = true;
            }
        });
    }

    if (hasAirplay) {
        dependencies = dependencies.concat(dependenciesshairport);
    }

    if (hasSPDIF) {
        dependencies = dependencies.concat(dependenciesspdif);
    }

    dependencies.forEach(function (value, index) {
        try {
            execSync(`dpkg -s ${value}`);
        } catch (error) {
            execSyncPrint(`apt install ${value} -y`);
        }
    });

    standardizeOnNtpsec();

    let ntpConfigTemplate;

    if (settings.ntpServerHostname && settings.ntpServerHostname !== os.hostname()) {
        console.log("getting ntp client config");
        ntpConfigTemplate = buildNtpClientConfig(
            settings,
            settings.ntpServerHostname,
            ntpConfigDetails.driftFilePath
        );
    } else {
        console.log("getting ntp server config");
        ntpConfigTemplate = buildNtpServerConfig(ntpConfigDetails.driftFilePath);
    }

    let ntpConfigPath = ntpConfigDetails.ntpConfigPath;
    let currentNtpConfig = "";

    if (fs.existsSync(ntpConfigPath)) {
        currentNtpConfig = fs.readFileSync(ntpConfigPath, "utf8");
    }

    const ntpConfigChanged = currentNtpConfig !== ntpConfigTemplate;

    if (ntpConfigChanged) {
        console.log(`ntp config different. Writing new config to ${ntpConfigPath}`);
        fs.writeFileSync(ntpConfigPath, ntpConfigTemplate, "utf8");
    } else {
        console.log("no changes to ntp config.");
    }

    if (ntpConfigChanged) {
        execSyncPrint(`systemctl restart ${ntpConfigDetails.serviceName}`);
    } else if (!serviceIsActive(ntpConfigDetails.serviceName)) {
        console.log(`${ntpConfigDetails.serviceName} is not active. Starting it without forcing a restart.`);
        execSyncPrint(`systemctl start ${ntpConfigDetails.serviceName}`);
    } else {
        console.log(`${ntpConfigDetails.serviceName} already active and config unchanged. Skipping restart.`);
    }

    if (settings.sink) {
        if (fs.existsSync(`${installLocation}/pcm`)) {
            console.log("pcm exists, skipping");
        } else {
            execSyncPrint(`gcc pcmblock.c -o /usr/local/bin/pcm -lasound`);
        }

        if (fs.existsSync(`/usr/local/lib/ladspa/RTlowshelf.so`)) {
            console.log("rtaylor filters exist, skipping");
        } else {
            const rtPluginsSourceDir = `${installLocation}/third_party/rt-plugins-0.0.6`;
            const rtPluginsBuildDir = `/tmp/rt-plugins-0.0.6`;

            if (!fs.existsSync(rtPluginsSourceDir)) {
                throw new Error(`Missing required rt-plugins source at ${rtPluginsSourceDir}`);
            }

            execSyncPrint(`rm -rf ${rtPluginsBuildDir}`);
            execSyncPrint(`cp -a ${rtPluginsSourceDir} ${rtPluginsBuildDir}`);
            execSyncPrint(`mkdir -p ${rtPluginsBuildDir}/build`);
            execSyncPrint(`cd ${rtPluginsBuildDir}/build && cmake ..`);
            execSyncPrint(`cd ${rtPluginsBuildDir}/build && make`);
            execSyncPrint(`cd ${rtPluginsBuildDir}/build && make install`);
        }
    }

    if (hasAirplay) {
        if (fs.existsSync(`/usr/local/bin/shairport-sync`)) {
            console.log("shairport exists, skipping");
        } else {
            console.log("compiling shairport");

            try {
                execSync(`rm -r /tmp/shairport-sync`);
            } catch (error) {
            }

            execSyncPrint(`cd /tmp/ && wget -q https://github.com/mikeszila/shairport-sync/archive/master.zip -O ./shairport-sync.zip`);
            execSyncPrint(`cd /tmp/ && unzip -o shairport-sync.zip -d shairport-sync-new`);
            execSyncPrint(`cd /tmp/ && cp -v -a shairport-sync-new/shairport-sync-master/. shairport-sync`);
            execSyncPrint(`cd /tmp/ && rm -r shairport-sync-new`);
            execSyncPrint(`cd /tmp/ && rm shairport-sync.zip`);
            execSyncPrint(`cd /tmp/shairport-sync && autoreconf -i -f`);
            execSyncPrint(`cd /tmp/shairport-sync && ./configure --with-avahi --with-ssl=openssl --with-pipe`);
            execSyncPrint(`cd /tmp/shairport-sync && make`);
            execSyncPrint(`cp /tmp/shairport-sync/shairport-sync ${binLocation}/shairport-sync`);
        }
    }

    if (hasSPDIF) {
        if (fs.existsSync(`${installLocation}/pcmrecord`)) {
            console.log("pcmrecord exists, skipping");
        } else {
            execSyncPrint(`gcc pcmrecord.c -o /usr/local/bin/pcmrecord -lasound`);
        }
    }

    if (hasHifiberryDacDSP) {
        let hifiberryRepoListPath = "/etc/apt/sources.list.d/hifiberry.list";
        let hifiberryRepoConfigured = false;

        if (fs.existsSync(hifiberryRepoListPath)) {
            let hifiberryRepoList = fs.readFileSync(hifiberryRepoListPath, "utf8");

            if (hifiberryRepoList.includes("debianrepo.hifiberry.com")) {
                hifiberryRepoConfigured = true;
            }
        }

        if (hifiberryRepoConfigured) {
            console.log("HiFiBerry repository already configured, skipping");
        } else {
            execSyncPrint(`curl -Ls https://tinyurl.com/hbosrepo | bash`);
            execSyncPrint(`apt update`);
        }

        try {
            execSync(`dpkg -s hifiberry-dsp >/dev/null 2>&1`);
            console.log("hifiberry-dsp already installed, skipping");
        } catch (error) {
            execSyncPrint(`apt install hifiberry-dsp -y`);
        }

        let sigmatcpDefaultsPath = "/etc/default/sigmatcpserver";
        let sigmatcpDefaults = "";

        if (fs.existsSync(sigmatcpDefaultsPath)) {
            sigmatcpDefaults = fs.readFileSync(sigmatcpDefaultsPath, "utf8");
        }

        if (sigmatcpDefaults.includes('EXTRA_OPTIONS="--alsa"')) {
            console.log("sigmatcpserver ALSA option already configured, skipping");
        } else {
            if (sigmatcpDefaults.match(/^#EXTRA_OPTIONS=.*$/m)) {
                sigmatcpDefaults = sigmatcpDefaults.replace(/^#EXTRA_OPTIONS=.*$/m, 'EXTRA_OPTIONS="--alsa"');
            } else if (sigmatcpDefaults.match(/^EXTRA_OPTIONS=.*$/m)) {
                sigmatcpDefaults = sigmatcpDefaults.replace(/^EXTRA_OPTIONS=.*$/m, 'EXTRA_OPTIONS="--alsa"');
            } else {
                if (sigmatcpDefaults.length > 0 && !sigmatcpDefaults.endsWith("\n")) {
                    sigmatcpDefaults = sigmatcpDefaults.concat("\n");
                }

                sigmatcpDefaults = sigmatcpDefaults.concat('EXTRA_OPTIONS="--alsa"\n');
            }

            fs.writeFileSync(sigmatcpDefaultsPath, sigmatcpDefaults, "utf8");
        }

        execSyncPrint(`systemctl enable sigmatcpserver`);
        execSyncPrint(`systemctl restart sigmatcpserver`);

        try {
            execSync(`which dsptoolkit >/dev/null 2>&1`);
        } catch (error) {
            throw new Error("hifiberry-dsp installed but dsptoolkit was not found in PATH");
        }

        let dspProfilePath = `${installLocation}/dacdspprofile.xml`;

        if (!fs.existsSync(dspProfilePath)) {
            throw new Error(`Missing required DSP profile at ${dspProfilePath}`);
        }

        let dspchecksum = String(execSync("dsptoolkit get-checksum")).trim();

        if (dspchecksum.includes("7B03B17AD5B6B1A0E0DACB29BF31F024")) {
            console.log("correct dsp profile installed, skipping");
        } else {
            execSyncPrint(`dsptoolkit install-profile "${dspProfilePath}"`);
            execSyncPrint("dsptoolkit write-reg 0xF106 0x0003");
            execSyncPrint("dsptoolkit write-reg 0xF146 0x0004");
            execSyncPrint("dsptoolkit write-reg 0xF195 0x0000");
            execSyncPrint("dsptoolkit write-reg 0xF194 0x0033");
            execSyncPrint("dsptoolkit write-reg 0xF21C 0x6C40");
        }
    }

    stopExistingServices();

    let serviceName = "";
    let serviceTemplate = "";
    let servicesToStart = [];
    let execArguments = "";
    let priority = 1;

    let ntpStatusSettings = getNtpStatusServiceSettings(settings);

    execArguments = "";

    serviceTemplate = `[Unit]
Description=Audio local smartsoundsync
After=network-online.target sound.target
Requires=network-online.target
Wants=avahi-daemon.service

[Service]
Type=simple
WorkingDirectory=${installLocation}
ExecStart=/usr/bin/node ${installLocation}/smartsoundsync.js ${execArguments} 
TimeoutStopSec=5

Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
    serviceName = `smartsoundsynccommon.service`;

    writeServiceFile(serviceName, serviceTemplate);
    servicesToStart.push(serviceName);

    execArguments = `"${execArgumentsParse(ntpStatusSettings)}"`;

    serviceTemplate = `[Unit]
Description=Audio local NTP status
After=network-online.target
Requires=network-online.target

[Service]
Type=simple
WorkingDirectory=${installLocation}
ExecStart=/usr/bin/node ${installLocation}/ntp.js ${execArguments}
TimeoutStopSec=5

Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
    serviceName = `smartsoundsyncntp.service`;

    writeServiceFile(serviceName, serviceTemplate);
    servicesToStart.push(serviceName);

    if (settings.controller) {
        execArguments = "";

        if (settings.controller.length) {
            console.log("control array no code for this yet");
        } else {
            execArguments = `"${execArgumentsParse(settings.controller)}"`;
        }

        serviceTemplate = `[Unit]
Description=Audio local control
After=network-online.target sound.target
Requires=network-online.target
Wants=avahi-daemon.service

[Service]
Type=simple
WorkingDirectory=${installLocation}
ExecStart=/usr/bin/node ${installLocation}/control.js ${execArguments} 
TimeoutStopSec=5

Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
        serviceName = `smartsoundsynccontrol.service`;

        writeServiceFile(serviceName, serviceTemplate);
        servicesToStart.push(serviceName);
    }

    if (settings.sink) {
        execArguments = "";

        if (settings.sink.length) {
            console.log("sink array no code for this yet");
        } else {
            execArguments = `"${execArgumentsParse(settings.sink)}"`;
        }

        serviceTemplate = `[Unit]
Description=Audio sink
After=network-online.target sound.target
Requires=network-online.target
Wants=avahi-daemon.service

[Service]
Type=simple
WorkingDirectory=${installLocation}

ExecStart=/usr/bin/node ${installLocation}/udpplay.js ${execArguments}
TimeoutStopSec=5

Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
        serviceName = `smartsoundsyncsink.service`;

        writeServiceFile(serviceName, serviceTemplate);

        if (!hasHifiberryDacDSP) {
            servicesToStart.push(serviceName);
        }
    }

    if (settings.sources) {
        settings.sources.forEach(function (value, index) {
            let sourceSettings = value;

            if (sourceSettings.audioSourceType === "SPDIF") {
                serviceTemplate = `[Unit]
Description=${sourceSettings.audioSourceDisplayName} SPDIF to UDP
After=network-online.target sound.target
Requires=network-online.target
Wants=avahi-daemon.service

[Service]
Type=simple
WorkingDirectory=${installLocation}
ExecStart=/usr/bin/node ${installLocation}/spdiftoudp.js "${execArgumentsParse(sourceSettings)}" 
TimeoutStopSec=5

Restart=always

[Install]
WantedBy=multi-user.target
`;
                serviceName = `smartsoundsyncspdif${sourceSettings.audioSourceDisplayName}.service`;

                writeServiceFile(serviceName, serviceTemplate);
                servicesToStart.push(serviceName);
            }

            if (sourceSettings.audioSourceType === "Spotify") {
                const unit = spotifyUnit(installLocation, sourceSettings);
                writeServiceFile(unit.serviceName, unit.serviceTemplate);
                servicesToStart.push(unit.serviceName);
            }

            if (sourceSettings.audioSourceType === "Airplay") {
                sourceSettings.setupPriority = priority;
                priority = priority + 1;

                serviceTemplate = `[Unit]
Description=${sourceSettings.audioSourceDisplayName} Pipe shairport to UDP
After=network-online.target sound.target
Requires=network-online.target
Wants=avahi-daemon.service

[Service]
Type=simple
WorkingDirectory=${installLocation}
ExecStart=/usr/bin/node ${installLocation}/pipeshairporttoudp.js "${execArgumentsParse(sourceSettings)}"  
TimeoutStopSec=5

Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
                serviceName = `smartsoundsyncairplay${sourceSettings.audioSourceDisplayName}.service`;

                writeServiceFile(serviceName, serviceTemplate);
                servicesToStart.push(serviceName);
            }
        });
    }

    execSyncPrint(`systemctl daemon-reload`);

    servicesToStart.forEach(function (value, index) {
        serviceStart(value);
    });
}

execSyncPrint(`chown -R ${installLocationUser} ${installLocation}`);
execSyncPrint(`chown -R ${installLocationUser} ${configFileDir}`);
