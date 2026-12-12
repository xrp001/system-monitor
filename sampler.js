const { GLib } = imports.gi;
const ByteArray = imports.byteArray;

function readTextFile(path) {
    try {
        const [ok, contents] = GLib.file_get_contents(path);
        if (!ok)
            return null;

        return ByteArray.toString(contents);
    } catch (error) {
        log(`[system-monitor-beautiful] Failed to read ${path}: ${error.message}`);
        return null;
    }
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

var ProcfsSampler = class ProcfsSampler {
    constructor() {
        this._previousCpu = null;
        this._previousNetwork = null;
        this._activeInterface = null;
    }

    sample() {
        const timestampUs = GLib.get_monotonic_time();
        const cpuSnapshot = this._readCpuSnapshot();
        const memorySnapshot = this._readMemorySnapshot();
        const networkSnapshot = this._readNetworkSnapshot();
        const activeInterface = this._selectNetworkInterface(networkSnapshot);

        let cpuUsage = null;
        if (this._previousCpu && cpuSnapshot) {
            const totalDelta = cpuSnapshot.total - this._previousCpu.total;
            const idleDelta = cpuSnapshot.idle - this._previousCpu.idle;

            if (totalDelta > 0)
                cpuUsage = clamp(((totalDelta - idleDelta) / totalDelta) * 100, 0, 100);
        }

        let downloadRate = null;
        let uploadRate = null;

        if (this._previousNetwork && activeInterface && activeInterface === this._activeInterface) {
            const current = networkSnapshot[activeInterface];
            const previous = this._previousNetwork.interfaces[activeInterface];
            const elapsedSeconds = (timestampUs - this._previousNetwork.timestampUs) / 1_000_000;

            if (current && previous && elapsedSeconds > 0) {
                if (current.rxBytes >= previous.rxBytes)
                    downloadRate = (current.rxBytes - previous.rxBytes) / elapsedSeconds;
                if (current.txBytes >= previous.txBytes)
                    uploadRate = (current.txBytes - previous.txBytes) / elapsedSeconds;
            }
        }

        this._previousCpu = cpuSnapshot;
        this._previousNetwork = {
            timestampUs,
            interfaces: networkSnapshot,
        };
        this._activeInterface = activeInterface;

        return {
            cpuUsage,
            memoryTotal: memorySnapshot.totalBytes,
            memoryUsed: memorySnapshot.usedBytes,
            memoryUsage: memorySnapshot.usagePercent,
            swapTotal: memorySnapshot.swapTotal,
            swapUsed: memorySnapshot.swapUsed,
            downloadRate,
            uploadRate,
            activeInterface,
        };
    }

    _readCpuSnapshot() {
        const text = readTextFile('/proc/stat');
        if (!text)
            return null;

        const line = text.split('\n').find(currentLine => currentLine.startsWith('cpu '));
        if (!line)
            return null;

        const parts = line.trim().split(/\s+/).slice(1, 9).map(Number); // guest 已包含在 user/nice 中
        if (parts.length < 4 || parts.some(Number.isNaN))
            return null;

        const idle = (parts[3] || 0) + (parts[4] || 0);
        const total = parts.reduce((sum, value) => sum + value, 0);
        return { idle, total };
    }

    _readMemorySnapshot() {
        const text = readTextFile('/proc/meminfo');
        if (!text)
            return { totalBytes: null, usedBytes: null, usagePercent: null };

        const values = {};
        for (const line of text.split('\n')) {
            const match = line.match(/^(MemTotal|MemAvailable|MemFree|SwapTotal|SwapFree):\s+(\d+)\s+kB$/);
            if (!match)
                continue;

            values[match[1]] = Number(match[2]) * 1024;
        }

        const totalBytes = values.MemTotal ?? null;
        const availableBytes = values.MemAvailable ?? values.MemFree ?? null;

        if (!totalBytes || availableBytes === null)
            return { totalBytes, usedBytes: null, usagePercent: null };

        const usedBytes = Math.max(0, totalBytes - availableBytes);
        const usagePercent = clamp((usedBytes / totalBytes) * 100, 0, 100);

        const swapTotal = values.SwapTotal;
        const swapUsed = swapTotal !== undefined && values.SwapFree !== undefined
            ? Math.max(0, swapTotal - values.SwapFree) : null;
        return { totalBytes, usedBytes, usagePercent, swapTotal, swapUsed };
    }

    _readNetworkSnapshot() {
        const text = readTextFile('/proc/net/dev');
        if (!text)
            return {};

        const snapshots = {};
        for (const line of text.split('\n').slice(2)) {
            if (!line.includes(':'))
                continue;

            const [rawName, rawStats] = line.split(':', 2);
            const name = rawName.trim();
            const stats = rawStats.trim().split(/\s+/).map(Number);
            if (stats.length < 16 || stats.some(Number.isNaN))
                continue;

            snapshots[name] = {
                rxBytes: stats[0],
                txBytes: stats[8],
            };
        }

        return snapshots;
    }

    _selectNetworkInterface(networkSnapshot) {
        const defaultInterface = this._readDefaultRouteInterface();
        if (defaultInterface && networkSnapshot[defaultInterface])
            return defaultInterface;

        const candidates = Object.entries(networkSnapshot)
            .filter(([name]) => name !== 'lo')
            .sort((left, right) => {
                const leftTotal = left[1].rxBytes + left[1].txBytes;
                const rightTotal = right[1].rxBytes + right[1].txBytes;
                return rightTotal - leftTotal;
            });

        return candidates.length > 0 ? candidates[0][0] : null;
    }

    _readDefaultRouteInterface() {
        const text = readTextFile('/proc/net/route');
        if (!text)
            return null;

        let best = null;
        let metric = Infinity;
        const lines = text.split('\n').slice(1);
        for (const line of lines) {
            const parts = line.trim().split(/\s+/);
            if (parts.length < 8)
                continue;

            const iface = parts[0];
            const destination = parts[1];
            if (destination === '00000000' && parts[7] === '00000000' && iface !== 'lo' &&
                (parseInt(parts[3], 16) & 1) && Number(parts[6]) < metric) {
                best = iface;
                metric = Number(parts[6]);
            }
        }

        return best;
    }
};
