const { Gio, GLib, GObject, St, Clutter } = imports.gi;

const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;
const ExtensionUtils = imports.misc.extensionUtils;

const Me = ExtensionUtils.getCurrentExtension();
const { ProcfsSampler, readTextFile, clamp } = Me.imports.sampler;

const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.system-monitor-beautiful';
const REFRESH_INTERVAL_OPTIONS = [1, 2, 3, 5, 10];
const CPU_ALERT_THRESHOLD_KEY = 'cpu-alert-threshold';
const MEMORY_ALERT_THRESHOLD_KEY = 'memory-alert-threshold';
const SHOW_PROCESS_RANKING_KEY = 'show-process-ranking';
const PROCESS_RANKING_LIMIT_KEY = 'process-ranking-limit';
const PROCESS_RANKING_MIN = 1;
const PROCESS_RANKING_MAX = 10;

function formatPercent(value) {
    if (value === null || Number.isNaN(value))
        return '--';

    return `${Math.round(value)}%`;
}

function formatBytes(value) {
    if (value === null || value === undefined || Number.isNaN(value))
        return '--';

    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let index = 0;
    let scaled = value;

    while (scaled >= 1024 && index < units.length - 1) {
        scaled /= 1024;
        index += 1;
    }

    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 1;
    return `${scaled.toFixed(digits)} ${units[index]}`;
}

function formatRate(value, compact = false) {
    if (value === null || value === undefined || Number.isNaN(value) || value < 0)
        return compact ? '--' : '-- B/s';

    const units = compact
        ? ['B', 'K', 'M', 'G', 'T']
        : ['B/s', 'KiB/s', 'MiB/s', 'GiB/s', 'TiB/s'];

    let index = 0;
    let scaled = value;

    while (scaled >= 1024 && index < units.length - 1) {
        scaled /= 1024;
        index += 1;
    }

    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 1;
    return `${scaled.toFixed(digits)}${compact ? units[index] : ` ${units[index]}`}`;
}

function formatProcessIdentity(process) {
    const label = process?.name || 'unknown';
    const pidLabel = formatPidLabel(process);
    return `${label} (${pidLabel})`;
}

function formatPidLabel(process) {
    if (process?.pids && process.pids.length > 0) {
        const sortedPids = process.pids;
        const preview = sortedPids.slice(0, 3).join(',');
        return sortedPids.length > 3
            ? `${preview} +${sortedPids.length - 3}`
            : preview;
    }

    return `${process?.pid ?? '--'}`;
}

function toggleStyleClass(actor, className, enabled) {
    if (!actor)
        return;

    if (enabled)
        actor.add_style_class_name(className);
    else
        actor.remove_style_class_name(className);
}

const RankingSwitch = GObject.registerClass(
class RankingSwitch extends PopupMenu.PopupSwitchMenuItem {
    activate() {
        // 和原生空格键行为一致，保留无障碍状态，不触发父菜单关闭。
        this.toggle();
    }
});

const SystemMonitorIndicator = GObject.registerClass(
class SystemMonitorIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'System Monitor Beautiful', false);

        this._settings = ExtensionUtils.getSettings(SETTINGS_SCHEMA);
        this._sampler = new ProcfsSampler();
        this._timeoutId = 0;
        this._settingsChangedSignals = [];
        this._refreshItems = new Map();
        this._processCpuItems = [];
        this._processMemoryItems = [];
        this._processNetworkItems = [];

        this._buildPanel();
        this._buildMenu();

        this._settingsChangedSignals.push(
            this._settings.connect('changed::refresh-interval', () => {
                this._syncRefreshMenu();
                this._restartTimer();
            })
        );
        this._settingsChangedSignals.push(
            this._settings.connect(`changed::${CPU_ALERT_THRESHOLD_KEY}`, () => {
                this._update();
            })
        );
        this._settingsChangedSignals.push(
            this._settings.connect(`changed::${MEMORY_ALERT_THRESHOLD_KEY}`, () => {
                this._update();
            })
        );
        this._settingsChangedSignals.push(
            this._settings.connect(`changed::${SHOW_PROCESS_RANKING_KEY}`, () => {
                this._syncProcessRankingControls();
                if (this._getShowProcessRanking())
                    this._requestRanking();
                else
                    this._stopRanking();
            })
        );
        this._settingsChangedSignals.push(
            this._settings.connect(`changed::${PROCESS_RANKING_LIMIT_KEY}`, () => {
                this._rebuildProcessRankingMenu();
                this._syncProcessRankingControls();
                this._update();
            })
        );

        this._syncRefreshMenu();
        this._syncProcessRankingControls();
        this._restartTimer();
    }

    _buildPanel() {
        this.add_style_class_name('system-monitor-indicator');

        this._panelBox = new St.BoxLayout({
            style_class: 'system-monitor-box',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._cpuLabel = new St.Label({
            text: 'CPU --',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'system-monitor-chip chip-cpu',
        });
        this._memoryLabel = new St.Label({
            text: 'MEM --',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'system-monitor-chip chip-memory',
        });
        this._networkLabel = new St.Label({
            text: '↓-- ↑--',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'system-monitor-chip chip-network',
        });

        this._panelBox.add_child(this._cpuLabel);
        this._panelBox.add_child(this._memoryLabel);
        this._panelBox.add_child(this._networkLabel);
        this.add_child(this._panelBox);
    }

    _buildMenu() {
        this._overviewItem = new PopupMenu.PopupMenuItem('系统状态', { reactive: false, can_focus: false });
        this._overviewItem.label.add_style_class_name('system-monitor-menu-title');
        this.menu.addMenuItem(this._overviewItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._cpuDetailItem = new PopupMenu.PopupMenuItem('CPU: --', { reactive: false, can_focus: false });
        this._memoryDetailItem = new PopupMenu.PopupMenuItem('内存: --', { reactive: false, can_focus: false });
        this._networkDetailItem = new PopupMenu.PopupMenuItem('网络: --', { reactive: false, can_focus: false });

        this.menu.addMenuItem(this._cpuDetailItem);
        this.menu.addMenuItem(this._memoryDetailItem);
        this.menu.addMenuItem(this._networkDetailItem);
        this._swapItem = this._createMenuLabelItem('交换空间：--');
        this._systemItem = this._createMenuLabelItem('系统负载：--');
        this.menu.addMenuItem(this._swapItem);
        this.menu.addMenuItem(this._systemItem);
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._updateDetails(this._lastSample);
            if (open && this._processRankingSubMenu.menu.isOpen)
                this._showRanking();
        });
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._processRankingSwitch = new RankingSwitch('显示进程排行', this._getShowProcessRanking());
        this._processRankingSwitch.connect('toggled', (_item, state) => {
            if (this._settings.get_boolean(SHOW_PROCESS_RANKING_KEY) !== state)
                this._settings.set_boolean(SHOW_PROCESS_RANKING_KEY, state);
        });
        this.menu.addMenuItem(this._processRankingSwitch);

        this._processRankingSubMenu = new PopupMenu.PopupSubMenuMenuItem('进程排行');
        this.menu.addMenuItem(this._processRankingSubMenu);
        this._processRankingSubMenu.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._showRanking();
        });
        this._rebuildProcessRankingMenu();

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._refreshSubMenu = new PopupMenu.PopupSubMenuMenuItem('刷新间隔');
        this.menu.addMenuItem(this._refreshSubMenu);

        for (const interval of REFRESH_INTERVAL_OPTIONS) {
            const item = new PopupMenu.PopupMenuItem(`${interval} 秒`);
            item.connect('activate', () => {
                this._settings.set_int('refresh-interval', interval);
            });
            this._refreshSubMenu.menu.addMenuItem(item);
            this._refreshItems.set(interval, item);
        }
        this.menu.addAction('监控偏好设置…', () => ExtensionUtils.openPrefs());
    }

    _updateSystemDetails() {
        const load = readTextFile('/proc/loadavg')?.trim().split(/\s+/).slice(0, 3).join(' / ');
        const minutes = Math.floor(parseFloat(readTextFile('/proc/uptime')) / 60);
        const uptime = Number.isFinite(minutes)
            ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : '--';
        this._systemItem.label.text = `运行 ${uptime} · 负载（1/5/15 分钟）${load || '--'}`;
    }

    _syncRefreshMenu() {
        const current = this._getRefreshInterval();
        for (const [interval, item] of this._refreshItems.entries()) {
            item.setOrnament(interval === current
                ? PopupMenu.Ornament.DOT
                : PopupMenu.Ornament.NONE);
        }
        this._refreshSubMenu.label.text = `刷新间隔：${current} 秒`;
    }

    _createMenuLabelItem(text) {
        return new PopupMenu.PopupMenuItem(text, { reactive: false, can_focus: false });
    }

    _rebuildProcessRankingMenu() {
        for (const item of [
            ...(this._processMenuItems ?? []),
        ]) {
            item.destroy();
        }

        this._processMenuItems = [];
        this._processCpuItems = [];
        this._processMemoryItems = [];
        this._processNetworkItems = [];

        const limit = this._getProcessRankingLimit();
        this._processRankingSubMenu.label.text = `进程排行（前 ${limit}）`;

        const cpuTitle = this._createMenuLabelItem('CPU Top');
        cpuTitle.label.add_style_class_name('system-monitor-menu-title');
        this._processRankingSubMenu.menu.addMenuItem(cpuTitle);
        this._processMenuItems.push(cpuTitle);

        for (let index = 0; index < limit; index += 1) {
            const item = this._createMenuLabelItem('--');
            this._processRankingSubMenu.menu.addMenuItem(item);
            this._processCpuItems.push(item);
            this._processMenuItems.push(item);
        }

        const memorySeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._processRankingSubMenu.menu.addMenuItem(memorySeparator);
        this._processMenuItems.push(memorySeparator);

        const memoryTitle = this._createMenuLabelItem('内存 Top');
        memoryTitle.label.add_style_class_name('system-monitor-menu-title');
        this._processRankingSubMenu.menu.addMenuItem(memoryTitle);
        this._processMenuItems.push(memoryTitle);

        for (let index = 0; index < limit; index += 1) {
            const item = this._createMenuLabelItem('--');
            this._processRankingSubMenu.menu.addMenuItem(item);
            this._processMemoryItems.push(item);
            this._processMenuItems.push(item);
        }

        const networkSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._processRankingSubMenu.menu.addMenuItem(networkSeparator);
        this._processMenuItems.push(networkSeparator);

        const networkTitle = this._createMenuLabelItem('网络 Top');
        networkTitle.label.add_style_class_name('system-monitor-menu-title');
        this._processRankingSubMenu.menu.addMenuItem(networkTitle);
        this._processMenuItems.push(networkTitle);

        for (let index = 0; index < limit; index += 1) {
            const item = this._createMenuLabelItem('--');
            this._processRankingSubMenu.menu.addMenuItem(item);
            this._processNetworkItems.push(item);
            this._processMenuItems.push(item);
        }
    }

    _syncProcessRankingControls() {
        const enabled = this._getShowProcessRanking();
        this._processRankingSwitch.setToggleState(enabled);
        if (!enabled)
            this._processRankingSubMenu.menu.close();

        if (this._processRankingSubMenu.actor)
            this._processRankingSubMenu.actor.visible = enabled;
        else
            this._processRankingSubMenu.visible = enabled;
    }

    _getRefreshInterval() {
        const configured = this._settings.get_int('refresh-interval');
        return clamp(configured || 1, 1, 60);
    }

    _getCpuAlertThreshold() {
        return clamp(this._settings.get_int(CPU_ALERT_THRESHOLD_KEY) || 80, 1, 100);
    }

    _getMemoryAlertThreshold() {
        return clamp(this._settings.get_int(MEMORY_ALERT_THRESHOLD_KEY) || 90, 1, 100);
    }

    _getShowProcessRanking() {
        return this._settings.get_boolean(SHOW_PROCESS_RANKING_KEY);
    }

    _getProcessRankingLimit() {
        const configured = this._settings.get_int(PROCESS_RANKING_LIMIT_KEY);
        return clamp(configured || 3, PROCESS_RANKING_MIN, PROCESS_RANKING_MAX);
    }

    _updateRankingSection(items, ranking, formatter, emptyText) {
        for (let index = 0; index < items.length; index += 1) {
            const item = items[index];
            const process = ranking[index];
            const text = process ? formatter(process, index) : (index === 0 ? emptyText : '');
            if (item.label.text !== text)
                item.label.text = text;
        }
    }

    _updateProcessRankingMenu(processRanking) {
        this._updateRankingSection(
            this._processCpuItems,
            processRanking.cpu,
            process => `${formatProcessIdentity(process)} · ${formatPercent(process.cpuUsage)}`,
            processRanking.cpuReady ? '暂无 CPU 变化' : `采样中，约 ${this._getRefreshInterval()} 秒内更新…`
        );
        this._updateRankingSection(
            this._processMemoryItems,
            processRanking.memory,
            process => `${formatProcessIdentity(process)} · ${formatBytes(process.memoryBytes)}`,
            '暂无内存数据'
        );
        this._updateRankingSection(
            this._processNetworkItems,
            processRanking.network,
            process => `${formatProcessIdentity(process)} · ↓${formatRate(process.downloadRate)} ↑${formatRate(process.uploadRate)}`,
            processRanking.networkReady ? '暂无网络变化' : `采样中，约 ${this._getRefreshInterval()} 秒内更新…`
        );
    }

    _restartTimer() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }

        this._update();

        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            this._getRefreshInterval(),
            () => {
                this._update();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _update() {
        const sample = this._sampler.sample();
        const cpuAlert = sample.cpuUsage !== null && sample.cpuUsage >= this._getCpuAlertThreshold();
        const memoryAlert = sample.memoryUsage !== null && sample.memoryUsage >= this._getMemoryAlertThreshold();

        this._cpuLabel.text = `CPU ${formatPercent(sample.cpuUsage)}`;
        this._memoryLabel.text = `MEM ${formatPercent(sample.memoryUsage)}`;
        this._networkLabel.text = `↓${formatRate(sample.downloadRate, true)} ↑${formatRate(sample.uploadRate, true)}`;

        toggleStyleClass(this._cpuLabel, 'chip-cpu-alert', cpuAlert);
        toggleStyleClass(this._memoryLabel, 'chip-memory-alert', memoryAlert);

        this._lastSample = sample;
        if (this.menu.isOpen)
            this._updateDetails(sample);
        if (this._getShowProcessRanking())
            this._requestRanking();
    }

    _updateDetails(sample) {
        this._updateSystemDetails();
        this._overviewItem.label.text = sample.activeInterface
            ? `接口 ${sample.activeInterface} · 每 ${this._getRefreshInterval()} 秒刷新`
            : `无活动网络接口 · 每 ${this._getRefreshInterval()} 秒刷新`;
        this._cpuDetailItem.label.text = `CPU：${formatPercent(sample.cpuUsage)}`;
        this._memoryDetailItem.label.text = sample.memoryUsed !== null && sample.memoryTotal !== null
            ? `内存：${formatBytes(sample.memoryUsed)} / ${formatBytes(sample.memoryTotal)} (${formatPercent(sample.memoryUsage)})`
            : '内存：--';
        this._networkDetailItem.label.text = sample.activeInterface
            ? `网络：${sample.activeInterface} · ↓${formatRate(sample.downloadRate)} · ↑${formatRate(sample.uploadRate)}`
            : '网络：未检测到活动接口';

        this._swapItem.label.text = sample.swapTotal === 0 ? '交换空间：未启用'
            : `交换空间：${formatBytes(sample.swapUsed)} / ${formatBytes(sample.swapTotal)}`;
    }

    _showRanking() {
        if (!this.menu.isOpen || !this._processRankingSubMenu.menu.isOpen)
            return;

        const expired = this._ranking && GLib.get_monotonic_time() - this._rankingTime >
            (this._getRefreshInterval() + 1) * 1_000_000;
        if (this._rankingError || expired) {
            const message = expired ? '数据已过期，等待刷新…' : '采样失败，下次刷新时重试';
            for (const items of [this._processCpuItems, this._processMemoryItems, this._processNetworkItems])
                this._updateRankingSection(items, [], null, message);
            return;
        }
        this._updateProcessRankingMenu(this._ranking ?? { cpu: [], memory: [], network: [] });
    }

    _stopRanking() {
        this._ranking = null;
        this._rankingError = false;
        if (this._worker) {
            this._worker.get_stdin_pipe().close(null);
            this._worker = null;
            this._output = null;
        }
        this._pending = false;
    }

    _requestRanking() {
        if (this._pending)
            return;

        try {
            if (!this._worker) {
                this._worker = Gio.Subprocess.new(
                    [`${Me.path}/ranking`],
                    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
                this._output = new Gio.DataInputStream({ base_stream: this._worker.get_stdout_pipe() });
            }
            const worker = this._worker;
            this._pending = true;
            // 最多一个未完成的短请求，管道不会积压。
            worker.get_stdin_pipe().write_all(`${this._getProcessRankingLimit()}\n`, null);
            this._output.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
                if (this._worker !== worker)
                    return;
                this._pending = false;
                try {
                    const [line] = stream.read_line_finish_utf8(result);
                    if (line === null)
                        throw new Error('进程采样服务已退出');
                    this._ranking = JSON.parse(line);
                    this._rankingTime = GLib.get_monotonic_time();
                    this._rankingError = false;
                    this._showRanking();
                } catch (error) {
                    this._rankingFailed(error);
                }
            });
        } catch (error) {
            this._rankingFailed(error);
        }
    }

    _rankingFailed(error) {
        this._stopRanking();
        logError(error);
        this._rankingError = true;
        this._showRanking();
    }

    destroy() {
        this._stopRanking();
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }

        for (const signalId of this._settingsChangedSignals)
            this._settings.disconnect(signalId);
        this._settingsChangedSignals = [];

        super.destroy();
    }
});

class Extension {
    constructor() {
        this._indicator = null;
    }

    enable() {
        if (this._indicator)
            return;

        this._indicator = new SystemMonitorIndicator();
        Main.panel.addToStatusArea('system-monitor-beautiful', this._indicator, 0, 'right');
    }

    disable() {
        if (!this._indicator)
            return;

        this._indicator.destroy();
        this._indicator = null;
    }
}

function init() {
    return new Extension();
}