"""Adjust only the ABC background indexer, never the interactive search service."""
import http.client
import sys
import time
from pathlib import Path

SLICE = Path("/sys/fs/cgroup/system.slice")
INDEX = SLICE / "abc-preindex.service"
WEB = SLICE / "abc-authentic.service"
INTERVAL = 5


def pressure(path, kind="full"):
    for line in path.read_text().splitlines():
        if line.startswith(kind + " "):
            return float(line.split()[1].split("=")[1])
    raise ValueError("Missing pressure metric")


def health_ms():
    started = time.monotonic()
    connection = http.client.HTTPConnection("127.0.0.1", 3002, timeout=0.8)
    try:
        connection.request("GET", "/api/health")
        if connection.getresponse().status != 200:
            return 1000
        return round(1000 * (time.monotonic() - started))
    except (OSError, http.client.HTTPException):
        return 1000
    finally:
        connection.close()


def counters():
    ticks = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    usage = dict(row.split() for row in (WEB / "cpu.stat").read_text().splitlines())
    return time.monotonic(), sum(ticks), ticks[3], int(usage["usage_usec"])


def sample(before, after):
    elapsed, total, idle, cpu = [b - a for a, b in zip(before, after)]
    if min(elapsed, total) <= 0 or min(idle, cpu) < 0:
        raise ValueError("Counters reset")
    avail = next(int(s.split()[1]) for s in Path("/proc/meminfo").read_text().splitlines()
                 if s.startswith("MemAvailable:"))
    return dict(idle=idle * 100 / total, web=cpu / (elapsed * 10000),
                ram=avail / 1024, memory=pressure(Path("/proc/pressure/memory")),
                io=pressure(Path("/proc/pressure/io")),
                wait=pressure(WEB / "cpu.pressure", "some"), ms=health_ms())


def desired(idle, web, ram, memory, io, wait, ms):
    if ms >= 700 or memory >= 5 or io >= 12 or ram < 100:
        return 0
    if ms >= 200 or idle < 12 or web >= 25 or wait >= 15 or memory >= 2 or io >= 5 or ram < 200:
        return 30
    if idle >= 35 and web < 8 and wait < 6 and ms < 80 and memory < 1 and io < 2 and ram >= 300:
        return 90
    return 60


class Policy:
    def __init__(self):
        self.limit = 60
        self.stable = 0
        self.pause_start = None

    def step(self, target, now):
        # Bound a pause even during a prolonged outage so in-flight I/O can drain.
        if target == 0:
            if self.pause_start is None:
                self.pause_start = now
            self.limit = 0 if now - self.pause_start < 15 else 5
            self.stable = 0
        else:
            self.pause_start = None
            if target <= self.limit:
                self.limit, self.stable = target, 0
            else:
                self.stable += 1
                if self.stable >= 3:
                    self.limit = min(target, 30 if self.limit < 30 else self.limit + 30)
                    self.stable = 0
                elif self.limit == 0:
                    self.limit = 5
        return self.limit


def apply(limit, directory=INDEX):
    quota = directory / "cpu.max"
    freeze = directory / "cgroup.freeze"
    current, period = quota.read_text().split()
    budget = str(int(period) * max(5, limit) // 100)
    if current != budget:
        quota.write_text(f"{budget} {period}\n")
    state = "1" if limit == 0 else "0"
    if freeze.read_text().strip() != state:
        freeze.write_text(state + "\n")


def reset():
    if INDEX.exists():
        try:
            (INDEX / "cgroup.freeze").write_text("0\n")
            apply(60)
        except FileNotFoundError:
            pass


def run():
    policy = Policy()
    before = previous = None
    while True:
        if not (INDEX / "cpu.max").exists():
            policy = Policy()
            before = previous = None
        else:
            try:
                after = counters()
                if before is not None:
                    stats = sample(before, after)
                    limit = policy.step(desired(**stats), after[0])
                    apply(limit)
                    if previous != limit:
                        print("quota=%d%% idle=%.1f web=%.1f health=%dms memPSI=%.2f ioPSI=%.2f" %
                              (limit, stats["idle"], stats["web"], stats["ms"],
                               stats["memory"], stats["io"]), flush=True)
                        previous = limit
                before = after
            except (FileNotFoundError, ValueError, KeyError):
                # A restarting web service must not compete with a boosted build.
                before = None
                policy = Policy()
                if INDEX.exists():
                    try:
                        apply(policy.step(30, time.monotonic()))
                    except FileNotFoundError:
                        pass
        time.sleep(INTERVAL)


if __name__ == "__main__":
    if sys.argv[1:] == ["--reset"]:
        reset()
    else:
        run()
