// GNOME 菜单通过标准输入请求前 N 名，每次返回一行 JSON。
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/inet_diag.h>
#include <linux/rtnetlink.h>
#include <linux/sock_diag.h>
#include <linux/tcp.h>
#include <locale.h>
#include <netinet/in.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <wchar.h>

typedef unsigned long long Count;
typedef struct { unsigned inode; Count cookie, rx, tx; unsigned owner; } Traffic;
typedef struct {
    unsigned pid;
    char name[64];
    Count start, ticks, rss, cpu, down, up;
} Process;
typedef struct { size_t first, end; Count value, down, up; } Group;

static void *grow(void *ptr, size_t n, size_t size) {
    void *next = reallocarray(ptr, n, size);
    if (!next) exit(1);
    return next;
}

static Traffic *flows;
static size_t flow_count, flow_capacity;

static int by_inode(const void *a, const void *b) {
    unsigned x = ((const Traffic *)a)->inode, y = ((const Traffic *)b)->inode;
    return (x > y) - (x < y);
}

// 只保存内核 TCP 收发计数和用于关联本地文件描述符的 inode。
static int read_tcp(int fd, int family) {
    struct { struct nlmsghdr header; struct inet_diag_req_v2 request; } query = {
        .header = {.nlmsg_len = sizeof(query), .nlmsg_type = SOCK_DIAG_BY_FAMILY,
                   .nlmsg_flags = NLM_F_REQUEST | NLM_F_DUMP},
        .request = {.sdiag_family = family, .sdiag_protocol = IPPROTO_TCP,
                    .idiag_ext = 1 << (INET_DIAG_INFO - 1), .idiag_states = ~0U},
    };
    if (send(fd, &query, sizeof(query), 0) < 0) return -1;
    for (;;) {
        _Alignas(struct nlmsghdr) char buf[32768];
        ssize_t len = recv(fd, buf, sizeof(buf), MSG_TRUNC);
        if (len <= 0 || (size_t)len > sizeof(buf)) return -1;
        for (struct nlmsghdr *h = (void *)buf; NLMSG_OK(h, len); h = NLMSG_NEXT(h, len)) {
            if (h->nlmsg_flags & NLM_F_DUMP_INTR) return -1;
            if (h->nlmsg_type == NLMSG_DONE) return 0;
            if (h->nlmsg_type == NLMSG_ERROR) {
                struct nlmsgerr *err = NLMSG_DATA(h);
                return family == AF_INET6 && err->error == -EAFNOSUPPORT ? 0 : -1;
            }
            struct inet_diag_msg *msg = NLMSG_DATA(h);
            if (h->nlmsg_len < NLMSG_LENGTH(sizeof(*msg)) || !msg->idiag_inode) continue;
            int left = NLMSG_PAYLOAD(h, sizeof(*msg));
            for (struct rtattr *a = (void *)(msg + 1); RTA_OK(a, left); a = RTA_NEXT(a, left)) {
                if (a->rta_type != INET_DIAG_INFO) continue;
                struct tcp_info info = {0};
                size_t n = RTA_PAYLOAD(a);
                memcpy(&info, RTA_DATA(a), n < sizeof(info) ? n : sizeof(info));
                if (n < offsetof(struct tcp_info, tcpi_bytes_sent) + sizeof(info.tcpi_bytes_sent)) return -1;
                if (flow_count == flow_capacity) {
                    flow_capacity = flow_capacity ? flow_capacity * 2 : 32;
                    flows = grow(flows, flow_capacity, sizeof(*flows));
                }
                Traffic *f = &flows[flow_count++];
                *f = (Traffic){.inode = msg->idiag_inode, .rx = info.tcpi_bytes_received, .tx = info.tcpi_bytes_sent};
                memcpy(&f->cookie, msg->id.idiag_cookie, sizeof(f->cookie));
            }
        }
    }
}

// 以连接为单位做差，断开的连接不会抵消其他连接；新连接先建立基线。
static size_t deltas(Traffic *previous, size_t count, Traffic *active) {
    size_t changed = 0;
    for (size_t i = 0; count && i < flow_count; ++i) {
        Traffic f = flows[i];
        Traffic *old = bsearch(&f, previous, count, sizeof(f), by_inode);
        if (!old || old->cookie != f.cookie || f.rx < old->rx || f.tx < old->tx) continue;
        f.rx -= old->rx;
        f.tx -= old->tx;
        if (f.rx || f.tx) active[changed++] = f;
    }
    return changed;
}

static void find_owners(unsigned pid, Traffic *active, size_t changed) {
    if (!changed) return;
    char path[64], target[64];
    snprintf(path, sizeof(path), "/proc/%u/fd", pid);
    DIR *dir = opendir(path);
    if (!dir) return;
    struct dirent *entry;
    while ((entry = readdir(dir))) {
        if (entry->d_type != DT_LNK) continue;
        ssize_t n = readlinkat(dirfd(dir), entry->d_name, target, sizeof(target)-1);
        if (n < 10 || memcmp(target, "socket:[", 8)) continue;
        target[n] = 0;
        Traffic key = {.inode = strtoul(target + 8, NULL, 10)};
        Traffic *flow = bsearch(&key, active, changed, sizeof(*active), by_inode);
        if (!flow) continue;
        // 同进程重复描述符只计一次；跨进程共享连接不猜测流量归属。
        flow->owner = flow->owner && flow->owner != pid ? ~0U : pid;
    }
    closedir(dir);
}

static int read_process(Process *p) {
    char path[64], buf[4096];
    snprintf(path, sizeof(path), "/proc/%u/stat", p->pid);
    int fd = open(path, O_RDONLY);
    if (fd < 0) return 0;
    ssize_t n = read(fd, buf, sizeof(buf)-1);
    close(fd);
    if (n <= 0) return 0;
    buf[n] = 0;
    char *start = strchr(buf, '('), *end = strrchr(buf, ')');
    if (!start || !end || end <= start || end + 4 >= buf+n) return 0;
    *end = 0;
    snprintf(p->name, sizeof(p->name), "%s", start+1);
    char *s = end+4;
    for (int field = 4; field <= 22; ++field) {
        Count v = strtoull(s, &end, 10);
        if (end == s) return 0;
        s = end;
        if (field == 14 || field == 15) p->ticks += v;
        if (field == 22) p->start = v;
    }
    // stat 第 24 列可能滞后；用 statm 的 resident 页数对齐 VmRSS。
    snprintf(path, sizeof(path), "/proc/%u/statm", p->pid);
    fd = open(path, O_RDONLY);
    if (fd < 0) return 0;
    n = read(fd, buf, sizeof(buf)-1);
    close(fd);
    if (n <= 0) return 0;
    buf[n] = 0;
    strtoull(buf, &s, 10);
    p->rss = strtoull(s, &end, 10) * sysconf(_SC_PAGESIZE);
    if (end == s) return 0;
    return 1;
}

static int by_pid(const void *a, const void *b) {
    const Process *x = a, *y = b;
    return (int)x->pid - (int)y->pid;
}

static int by_name(const void *a, const void *b) {
    int cmp = strcmp(((Process *)a)->name, ((Process *)b)->name);
    return cmp ? cmp : by_pid(a, b);
}

static void print_name(const char *name) {
    putchar('"');
    mbstate_t state = {0};
    while (*name) {
        wchar_t ch;
        size_t n = mbrtowc(&ch, name, MB_CUR_MAX, &state);
        if (n == (size_t)-1 || n == (size_t)-2) {
            fputs("\\ufffd", stdout);
            state = (mbstate_t){0};
            ++name;
            continue;
        }
        if (ch < 32 || ch == '"' || ch == '\\') printf("\\u%04x", (unsigned)ch);
        else fwrite(name, 1, n, stdout);
        name += n;
    }
    putchar('"');
}

enum Metric { CPU, MEMORY, NETWORK };
static Count value(const Process *p, enum Metric metric) {
    return metric == CPU ? p->cpu : metric == MEMORY ? p->rss : p->down + p->up;
}

static void ranking(Process *p, size_t n, enum Metric metric, int limit, double scale) {
    Group top[10];
    int count = 0;
    for (size_t i = 0; i < n;) {
        Group g = {.first = i};
        do {
            g.value += value(&p[i], metric);
            g.down += p[i].down;
            g.up += p[i].up;
            ++i;
        } while (i < n && !strcmp(p[g.first].name, p[i].name));
        g.end = i;
        if (!g.value && metric != MEMORY) continue;
        int pos = 0;
        while (pos < count && top[pos].value >= g.value) ++pos;
        if (pos == limit) continue;
        if (count < limit) ++count;
        memmove(top+pos+1, top+pos, (count-pos-1)*sizeof(Group));
        top[pos] = g;
    }
    putchar('[');
    for (int j = 0; j < count; ++j) {
        Group g = top[j];
        printf("%s{\"name\":", j ? "," : "");
        print_name(p[g.first].name);
        printf(",\"pids\":[");
        int printed = 0;
        for (size_t k = g.first; k < g.end; ++k)
            if (metric == MEMORY || value(&p[k], metric)) printf("%s%u", printed++ ? "," : "", p[k].pid);
        if (metric == CPU) printf("],\"cpuUsage\":%.9g}", g.value*scale);
        if (metric == MEMORY) printf("],\"memoryBytes\":%llu}", g.value);
        if (metric == NETWORK) printf("],\"downloadRate\":%.9g,\"uploadRate\":%.9g}", g.down*scale, g.up*scale);
    }
    putchar(']');
}

int main(void) {
    setlocale(LC_CTYPE, "C.UTF-8");
    int fd = socket(AF_NETLINK, SOCK_RAW, NETLINK_SOCK_DIAG);
    if (fd < 0) return 1;
    Process *prev = NULL;
    size_t previous_count = 0;
    Traffic *last_flows = NULL;
    size_t last_count = 0;
    long hz = sysconf(_SC_CLK_TCK);
    if (hz <= 0) return 1;
    double last_time = 0;
    int limit;
    while (scanf("%d", &limit) == 1 && limit >= 1 && limit <= 10) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        double now = ts.tv_sec + ts.tv_nsec / 1e9;
        flow_count = 0;
        if (read_tcp(fd, AF_INET) || read_tcp(fd, AF_INET6)) return 1;
        if (flow_count) qsort(flows, flow_count, sizeof(*flows), by_inode);
        Traffic *active = grow(NULL, flow_count + 1, sizeof(*active));
        size_t changed = deltas(last_flows, last_count, active);
        free(last_flows);
        last_flows = flows;
        last_count = flow_count;
        flows = NULL;
        flow_capacity = 0;
        DIR *dir = opendir("/proc");
        if (!dir) return 1;
        size_t n = 0, capacity = previous_count + 32;
        Process *rows = grow(NULL, capacity, sizeof(*rows));
        struct dirent *entry;
        while ((entry = readdir(dir))) {
            Process p = {.pid = strtoul(entry->d_name, NULL, 10)};
            if (!p.pid || !read_process(&p)) continue;
            find_owners(p.pid, active, changed);
            Process *old = previous_count ? bsearch(&p, prev, previous_count, sizeof(p), by_pid) : NULL;
            if (old && old->start == p.start && p.ticks > old->ticks)
                p.cpu = p.ticks - old->ticks;
            if (n == capacity) rows = grow(rows, capacity *= 2, sizeof(*rows));
            rows[n++] = p;
        }
        closedir(dir);
        for (size_t i = 0; i < changed; ++i) {
            if (!active[i].owner || active[i].owner == ~0U) continue;
            for (size_t j = 0; j < n; ++j) {
                if (rows[j].pid != active[i].owner) continue;
                rows[j].down += active[i].rx;
                rows[j].up += active[i].tx;
                break;
            }
        }
        free(active);
        free(prev);
        qsort(rows, n, sizeof(*rows), by_name);
        printf("{\"cpuReady\":%s,\"networkReady\":%s,\"cpu\":", last_time && now > last_time ? "true" : "false", last_time ? "true" : "false");
        ranking(rows, n, CPU, limit, now > last_time ? 100.0/hz/(now-last_time) : 0);
        printf(",\"memory\":");
        ranking(rows, n, MEMORY, limit, 1);
        printf(",\"network\":");
        ranking(rows, n, NETWORK, limit, now > last_time ? 1/(now-last_time) : 0);
        qsort(rows, n, sizeof(*rows), by_pid);
        prev = rows;
        previous_count = n;
        last_time = now;
        puts("}");
        fflush(stdout);
    }
    free(prev);
    free(last_flows);
    close(fd);
}
