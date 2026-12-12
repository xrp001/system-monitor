// 在 GJS 中运行真实采样路径，用最小菜单替身检查后台行为。
const {GLib, Gio} = imports.gi;
const Me = {path: GLib.get_current_dir()};
const source = imports.byteArray.toString(GLib.file_get_contents('extension.js')[1]);
const Indicator = Function('Me', 'GLib', 'Gio', 'formatPercent', 'formatRate', 'toggleStyleClass',
    'return class {' + source.slice(source.indexOf('    _update() {'), source.indexOf('    destroy() {')) + '}',
)(Me, GLib, Gio, String, String, () => {});
const ui = new Indicator();
let visibleUpdates = 0;
Object.assign(ui, {
    _sampler: new imports.sampler.ProcfsSampler(),
    _getShowProcessRanking: () => true, _getProcessRankingLimit: () => 10,
    _getRefreshInterval: () => 5, _getCpuAlertThreshold: () => 80, _getMemoryAlertThreshold: () => 90,
    _cpuLabel: {}, _memoryLabel: {}, _networkLabel: {}, menu: {isOpen: false},
    _processRankingSubMenu: {menu: {isOpen: false}},
    _updateProcessRankingMenu: data => {
        if (!data.cpuReady || !data.networkReady || !data.memory.length) throw Error('重新展开不应重新预热');
        visibleUpdates++;
    },
});
function tick() {
    ui._update();
    while (ui._pending) GLib.MainContext.default().iteration(true);
    if (ui._rankingError) throw Error('采样失败');
}
tick();
const worker = ui._worker;
GLib.usleep(200000);
tick();
if (!worker || worker !== ui._worker || visibleUpdates) throw Error('后台必须复用同一进程且不渲染');
for (let i = 0; i < 2; ++i) {
    ui.menu.isOpen = ui._processRankingSubMenu.menu.isOpen = true;
    ui._showRanking();
    ui.menu.isOpen = ui._processRankingSubMenu.menu.isOpen = false;
}
if (visibleUpdates !== 2) throw Error('展开未显示缓存');
ui._stopRanking();
worker.wait_check(null);
if (ui._worker || ui._ranking) throw Error('关闭后应清空排行');
print('后台采样、重复展开、停止释放通过');
