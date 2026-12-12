// 用固定内核计数器验证口径，避免真实负载变化掩盖错误。
const { GLib } = imports.gi;
const files = {
    '/proc/stat': 'cpu  100 50 0 850 0 0 0 0 30 20',
    '/proc/meminfo': 'MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 100 kB',
    '/proc/net/route': 'Iface\neth0 00000000 0 0003 0 0 100 00000000',
};
let time = 1000000;
const source = imports.byteArray.toString(GLib.file_get_contents('sampler.js')[1]);
const Sampler = Function('readTextFile', 'GLib', source.slice(source.indexOf('function clamp')) + '\nreturn ProcfsSampler;')(
    path => files[path], {get_monotonic_time: () => time});
const sampler = new Sampler();
function take(bytes) {
    time += 5000000;
    files['/proc/net/dev'] = `header\nheader\neth0: ${bytes} 0 0 0 0 0 0 0 ${2*bytes} 0 0 0 0 0 0 0\neth1: 99 0 0 0 0 0 0 0 99 0 0 0 0 0 0 0`;
    return sampler.sample();
}
const first = take(10);
if (first.cpuUsage !== null || first.memoryUsage !== 60 || first.swapUsed !== 102400)
    throw Error('首次采样或内存换算错误');
files['/proc/stat'] = 'cpu  120 50 0 930 0 0 0 0 50 20';
const next = take(510);
if (next.cpuUsage !== 20 || next.downloadRate !== 100 || next.uploadRate !== 200)
    throw Error('guest 重复计算或流量单位错误');
if (take(510).downloadRate !== 0 || take(1).uploadRate !== null)
    throw Error('停传残留或计数器回退');
files['/proc/net/route'] += '\neth1 00000000 0 0003 0 0 50 00000000';
const switched = take(4);
if (switched.activeInterface !== 'eth1' || switched.downloadRate !== null)
    throw Error('网卡切换沿用旧速率');
print('顶栏采样口径通过');
