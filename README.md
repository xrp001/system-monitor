# System Monitor Beautiful

面向 Ubuntu 22.04.5 LTS / GNOME Shell 42 的顶栏监控扩展。顶栏显示 CPU、内存和网卡上下行速率。打开菜单可查看交换空间、运行时长、1/5/15 分钟负载并进入偏好设置。

## 使用进程排行

默认每秒刷新一次，菜单可选 1、2、3、5、10 秒。CPU 和内存达到阈值时高亮，默认阈值分别是 80% 和 90%。

**“显示进程排行”默认关闭。开启后，即使收起菜单，CPU、内存和 TCP 排行也会持续更新。** 开关本身不会关闭菜单。偏好设置可调整每组显示数量（默认 3，范围 1～10），同名进程合并显示并列出 PID 摘要。

- 首次启用或重新启动采集器时，第一轮能显示内存，CPU 和网络速率需要第二轮才能计算。
- 收起时只缓存最新结果，不渲染排行。重新展开直接显示有效缓存；结果超过刷新间隔加 1 秒时，展开会提示等待刷新。
- 想停止扫描进程，请关闭排行开关或禁用扩展。采集器会退出并清空缓存。开销取决于刷新频率、进程数和连接数。

## 从源码安装或更新

在项目根目录用当前桌面的普通用户操作。需要 `cc`、Linux 开发头文件（Ubuntu 可安装 `build-essential`）、`glib-compile-schemas` 和 `gnome-extensions`。更新前建议备份已有扩展目录。

### 使用脚本

```bash
./install.sh
```

不要用 `sudo` 启动脚本。脚本会编译原生程序、安装用户扩展并尝试启用。检测到 `sudo` 时还会尝试安装系统级 Schema。若只想写用户目录，使用下面的手动方式。

### 仅安装到用户目录

GNOME Shell 42 可直接读取扩展目录内编译好的 Schema。以下命令与脚本使用相同的用户专属 UUID，更新时不会直接覆写运行中的可执行文件。

```bash
(
    set -e
    user=$(id -un)
    dir="$HOME/.local/share/gnome-shell/extensions/system-monitor-beautiful@$user"
    mkdir -p "$dir/schemas"
    tmp=$(mktemp "$dir/.ranking.XXXXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cc -O2 -Wall -Wextra ranking.c -o "$tmp"
    chmod 755 "$tmp"
    mv "$tmp" "$dir/ranking"
    cp extension.js sampler.js prefs.js stylesheet.css "$dir/"
    sed "s/@user/@$user/g" metadata.json > "$dir/metadata.json"
    cp schemas/*.gschema.xml "$dir/schemas/"
    glib-compile-schemas --strict "$dir/schemas"
)
```

### 加载和检查

两种安装方式都需要让桌面重新加载代码。用 `echo "$XDG_SESSION_TYPE"` 查看会话类型：

- X11：按 `Alt+F2`，输入英文 `r`，再按回车。
- Wayland：保存工作后注销并重新登录。

```bash
uuid="system-monitor-beautiful@$(id -un)"
gnome-extensions enable "$uuid"
gnome-extensions info "$uuid"
```

状态应为 `ENABLED`。启用排行，等待两个刷新周期后收起再展开，确认直接显示结果。若显示采样失败，检查扩展目录中的 `ranking` 是否可执行，并查看 `journalctl -b _COMM=gnome-shell`。仅显示已启用不能证明新版采集器已运行。

### 卸载

以普通用户执行 `./uninstall.sh`，再按上述方式重新加载桌面。脚本尝试禁用扩展并删除当前用户的扩展目录，不清除偏好设置或系统级 Schema。

## 数据口径

- **CPU**：顶栏按整机计算，空闲时间包含 I/O 等待。进程按单核 100% 计算，多线程或同名进程合计可以超过 100%。
- **内存**：系统已用量为总量减 `MemAvailable`，缺失时回退到 `MemFree`。进程使用 `/proc/<pid>/statm` 的常驻页数；同名进程 RSS 相加可能重复计算共享页，不代表独占内存。
- **网卡**：优先选择度量值最低的可用 IPv4 默认路由。没有匹配项时，按非回环网卡的累计收发字节总量选择，不是按瞬时速率。网卡切换或计数器回退后需建立新基线。
- **进程网络**：通过 `INET_DIAG` 比较连续两次可见的 TCP 连接计数，再通过 `/proc/<pid>/fd` 查找当前归属。首次出现、两次采样间消失、多个可见进程共享或无法归属的连接不计入。该排行不含 UDP，不能与网卡总流量直接对账或用于计费。

## 开发与验证

`extension.js` 管理菜单、定时器和异步请求，`sampler.js` 读取系统指标，`ranking.c` 生成进程排行。`prefs.js` 和 `schemas/` 定义设置界面及配置，`stylesheet.css` 控制样式。

在 Linux 项目根目录运行下列命令，需要 GJS 和 Python 3。测试在临时目录编译，不会安装扩展。准确性测试使用本机回环 TCP、实际进程和内核读数。

```bash
(
    set -e
    root=$PWD
    tmp=$(mktemp -d)
    trap 'rm -f "$tmp/ranking" "$tmp/extension.js" "$tmp/sampler.js"; rmdir "$tmp"' EXIT
    cc -O2 -Wall -Wextra -Werror ranking.c -o "$tmp/ranking"
    python3 tests/accuracy.py "$tmp/ranking"
    gjs tests/sampler.js
    cp extension.js sampler.js "$tmp/"
    (cd "$tmp" && gjs -I . "$root/tests/continuous.js")
)
```
