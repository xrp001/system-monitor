# System Monitor Beautiful

面向 **Ubuntu 22.04.5 LTS / GNOME Shell 42** 的轻量级顶栏系统监视扩展。

## 已实现功能

- 顶栏显示 **CPU 使用率**
- 顶栏显示 **内存使用率**
- 下拉菜单显示交换空间、运行时长、1/5/15 分钟负载，可直接打开偏好设置
- 顶栏显示 **网络下载 / 上传速率**
- 自动选择默认路由网卡，找不到时回退到最活跃网卡
- 通过扩展菜单设置 **刷新间隔（1 / 2 / 3 / 5 / 10 秒）**
- 下拉菜单支持开关显示 **CPU / 内存 / 网络 Top N 进程（含进程名与 PID）**
- 偏好设置支持调整 **Top N 数量（1~10）**
- 基于 `/proc/stat`、`/proc/meminfo`、`/proc/net/dev` 采样，低开销且精度适合常驻显示
  - 启用进程排行后，每个刷新周期都会扫描 `/proc/<pid>/stat` 并读取内核 TCP 计数器统计 TCP 连接流量

## 项目结构

- `metadata.json`：扩展元数据
- `extension.js`：顶栏 UI 与菜单逻辑
- `sampler.js`：顶栏系统采样
- `ranking.c`：按需启动的本地进程排行采集器
- `prefs.js`：GNOME 扩展首选项界面（刷新间隔、告警阈值、进程排行设置）
- `stylesheet.css`：样式
- `schemas/`：GSettings schema
- `install.sh`：一键安装脚本
- `uninstall.sh`：一键卸载脚本

## 安装方法

从源码安装需要 `cc` 和 Linux 开发头文件（Ubuntu 可安装 `build-essential`）。

### 方法一：一键安装脚本（推荐）

> **注意**：请以**普通用户**身份运行此脚本，**不要使用 root 或 sudo**。
> 脚本会在需要安装系统 Schema 时自动请求 sudo 权限。

```bash
./install.sh
```

安装完成后，按 **Alt+F2**，输入 `r`，然后按 **Enter** 重启 GNOME Shell。

## 卸载方法

### 一键卸载（推荐）

```bash
./uninstall.sh
```

卸载后按 **Alt+F2**，输入 `r`，然后按 **Enter** 重启 GNOME Shell。

### 手动卸载

```bash
gnome-extensions disable system-monitor-beautiful@$USER
rm -rf ~/.local/share/gnome-shell/extensions/system-monitor-beautiful@$USER
```

### 方法二：手动安装

> `$USER` 会自动替换为当前用户名，无需手动修改。

1. 生成扩展元数据（将 `user` 替换为你的用户名）：

   ```bash
   sed "s/@user/@$(whoami)/g" metadata.json > "/tmp/metadata.json"
   ```

2. 将项目复制到 GNOME 扩展目录：

   ```bash
   mkdir -p ~/.local/share/gnome-shell/extensions/system-monitor-beautiful@$USER
   cc -O2 ranking.c -o ~/.local/share/gnome-shell/extensions/system-monitor-beautiful@$USER/ranking
   cp extension.js sampler.js prefs.js stylesheet.css "/tmp/metadata.json" ~/.local/share/gnome-shell/extensions/system-monitor-beautiful@$USER/
   cp -r schemas ~/.local/share/gnome-shell/extensions/system-monitor-beautiful@$USER/
   ```

3. 编译 schema：

   ```bash
   glib-compile-schemas ~/.local/share/gnome-shell/extensions/system-monitor-beautiful@$USER/schemas/
   ```

4. 安装 schema 到系统目录（需要 sudo 权限）：

   ```bash
   sudo cp schemas/org.gnome.shell.extensions.system-monitor-beautiful.gschema.xml /usr/share/glib-2.0/schemas/
   sudo glib-compile-schemas /usr/share/glib-2.0/schemas/
   ```

5. 启用扩展：

   ```bash
   gnome-extensions enable system-monitor-beautiful@$USER
   ```

5. 重启 GNOME Shell：
   - **X11 会话**：按 **Alt+F2**，输入 `r`，然后按 **Enter**
   - **Wayland 会话**：注销并重新登录

## 验证安装

```bash
gnome-extensions info system-monitor-beautiful@$USER
```

应显示状态为 **ENABLED**。

## 建议验证项

- CPU 高负载时，顶栏 CPU 百分比能够在 1~2 个刷新周期内明显上升
- 大文件拷贝/下载时，网络上下行速率能持续变化，停传一个完整周期后应归零（无其他流量时）
- 打开多个应用后，内存百分比与 `free -h` / 系统监视器趋势一致
- 将刷新间隔切换到 1/5/10 秒后，设置能持久化生效
- 首次启用后，CPU 和网络排行需要两次采样；此后重新展开直接显示最近一轮结果

## 进程排行功能说明

- 菜单内新增了 **“显示进程排行”** 开关，默认关闭
- 打开后可展开三组排行：**CPU Top / 内存 Top / 网络 Top**
- 每项展示格式为：`进程名 (PID)`
- `N` 可在扩展首选项中设置，范围为 **1~10**
- 网络排行当前基于 Linux `INET_DIAG` 和 `/proc/<pid>/fd`，主要覆盖 **TCP 连接**；对无 TCP 连接或权限不可见的进程可能无法统计

## 统计口径与验证

- 顶栏 CPU 按整机计，进程按单核 100% 计。内存使用量为总量减可用量；同名进程 RSS 求和含共享页，不能当作独占内存。
- 网卡显示最近一个采样周期的字节差除以实际秒数，网卡切换或计数器回退时等待新基线。优先使用可用的低度量值 IPv4 默认路由。
- 进程网络只计算前后两次都能观测且能唯一归属的 TCP 连接增量。不含 UDP、采样间隔内消失的连接、跨进程共享或无权限的连接；不能用作总流量计费。网卡和进程速率并非同一口径。

```bash
cc -O2 -Wall -Wextra -Werror ranking.c -o /tmp/monitor-ranking-$$
python3 tests/accuracy.py /tmp/monitor-ranking-$$
gjs tests/sampler.js
rm /tmp/monitor-ranking-$$
```

## 开销评估

启用排行后，独立的原生采集器按设置的刷新间隔持续采集三组排行。收起菜单只缓存最新结果，不渲染排行；重新展开时显示最近一次有效结果。关闭排行开关或禁用扩展时，退出采集器并清空缓存。开销随进程数、连接数和采样频率变化。

## 常见问题

### 安装后在扩展管理中看不到？

1. 确保 `metadata.json` 文件末尾有换行符
2. 运行 `gnome-extensions enable system-monitor-beautiful@$USER` 启用扩展
3. 重启 GNOME Shell（X11: Alt+F2 → r → Enter）

### 可以使用 root 用户安装吗？

**不可以。** 请以**普通用户**身份运行安装脚本。GNOME Shell 扩展必须安装在用户的本地目录（`~/.local/share/gnome-shell/extensions/`）下。
如果使用 `sudo ./install.sh`，扩展会被安装到 root 用户的目录下，当前用户无法看到和使用该扩展。

如不慎使用 root 安装，请删除 `/root/.local/share/gnome-shell/extensions/system-monitor-beautiful@<你的用户名>` 后以普通用户重新安装。

### 顶栏没有显示监控数据？

1. 确认扩展状态为 ENABLED：`gnome-extensions info system-monitor-beautiful@$USER`
2. 检查日志：`journalctl /usr/bin/gnome-shell -f`

## 重启 GNOME Shell 的方法

### X11 会话

| 方法 | 操作 | 说明 |
|------|------|------|
| **Alt+F2 快捷方式** | 按 `Alt+F2` → 输入 `r` → 按 `Enter` | 最常用，不关闭已打开的应用程序 |
| **kill 命令** | `killall -3 gnome-shell` | 发送 SIGQUIT 信号，效果等同于 Alt+F2 → r |
| **D-Bus 调用** | `dbus-send --session --dest=org.gnome.Shell --type=method_call /org/gnome/Shell org.gnome.Shell.Eval string:'global.restart()'` | 通过 D-Bus 调用 GNOME Shell 的 restart 方法 |

### Wayland 会话

Wayland 下**无法不注销重启 GNOME Shell**，因为显示服务器和会话是绑定的。

| 方法 | 操作 | 说明 |
|------|------|------|
| **注销并重新登录** | 点击右上角系统菜单 → 注销 → 重新登录 | 唯一方式，会关闭所有应用程序 |
| **命令行注销** | `gnome-session-quit --logout --no-prompt` | 直接注销，无确认 |

### 如何判断当前会话类型

```bash
echo $XDG_SESSION_TYPE
```

- 输出 `x11` → X11 会话
- 输出 `wayland` → Wayland 会话
