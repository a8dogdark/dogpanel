import { promises as fs } from 'node:fs';
import os from 'node:os';
import type { SystemInfo, SystemMetrics } from '@dogpanel/shared';
import { DOGPANEL_VERSION } from '@dogpanel/shared';
import type { Ctx } from '../context.js';
import { hasBinary } from '../exec.js';

interface CpuTimes {
  idle: number;
  total: number;
}

async function readCpuTimes(): Promise<CpuTimes | null> {
  const txt = await fs.readFile('/proc/stat', 'utf8').catch(() => null);
  if (!txt) return null;
  const line = txt.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const nums = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
  const total = nums.slice(0, 8).reduce((a, b) => a + b, 0);
  return { idle, total };
}

let lastCpu: CpuTimes | null = null;

async function cpuUsage(): Promise<number> {
  let prev = lastCpu;
  if (!prev) {
    prev = await readCpuTimes();
    await new Promise((r) => setTimeout(r, 250));
  }
  const cur = await readCpuTimes();
  lastCpu = cur;
  if (!prev || !cur || cur.total === prev.total) return 0;
  const usage = 1 - (cur.idle - prev.idle) / (cur.total - prev.total);
  return Math.round(Math.min(1, Math.max(0, usage)) * 1000) / 10;
}

async function memInfo(): Promise<SystemMetrics['memory']> {
  const txt = await fs.readFile('/proc/meminfo', 'utf8').catch(() => '');
  const kv: Record<string, number> = {};
  for (const l of txt.split('\n')) {
    const m = /^(\w+):\s+(\d+)/.exec(l);
    if (m && m[1] && m[2]) kv[m[1]] = Number(m[2]) * 1024;
  }
  const total = kv.MemTotal ?? os.totalmem();
  const available = kv.MemAvailable ?? os.freemem();
  return {
    total,
    available,
    used: total - available,
    swapTotal: kv.SwapTotal ?? 0,
    swapUsed: (kv.SwapTotal ?? 0) - (kv.SwapFree ?? 0),
  };
}

const REAL_FS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'jfs', 'reiserfs', 'bcachefs']);

async function disks(): Promise<SystemMetrics['disks']> {
  const txt = await fs.readFile('/proc/mounts', 'utf8').catch(() => '');
  const seen = new Set<string>();
  const out: SystemMetrics['disks'] = [];
  for (const line of txt.split('\n')) {
    const [dev, mount, type] = line.split(' ');
    if (!dev || !mount || !type || !REAL_FS.has(type) || seen.has(dev)) continue;
    if (mount.startsWith('/snap/') || mount.startsWith('/boot/efi')) continue;
    seen.add(dev);
    try {
      const st = await fs.statfs(mount.replace(/\\040/g, ' '));
      const total = st.blocks * st.bsize;
      const available = st.bavail * st.bsize;
      out.push({ mount, fs: type, total, available, used: total - st.bfree * st.bsize });
    } catch {
      /* punto de montaje inaccesible */
    }
  }
  return out;
}

async function network(): Promise<SystemMetrics['network']> {
  const txt = await fs.readFile('/proc/net/dev', 'utf8').catch(() => '');
  const interfaces: SystemMetrics['network']['interfaces'] = [];
  for (const line of txt.split('\n').slice(2)) {
    const m = /^\s*([^:]+):\s*(.*)$/.exec(line);
    if (!m || !m[1] || !m[2]) continue;
    const name = m[1].trim();
    if (name === 'lo') continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    interfaces.push({ name, rxBytes: f[0] ?? 0, txBytes: f[8] ?? 0 });
  }
  return {
    interfaces,
    rxBytes: interfaces.reduce((a, i) => a + i.rxBytes, 0),
    txBytes: interfaces.reduce((a, i) => a + i.txBytes, 0),
  };
}

export async function metrics(): Promise<SystemMetrics> {
  const cpus = os.cpus();
  const load = os.loadavg();
  return {
    ts: Date.now(),
    cpu: { usage: await cpuUsage(), cores: cpus.length, load: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0], model: cpus[0]?.model ?? 'desconocido' },
    memory: await memInfo(),
    disks: await disks(),
    network: await network(),
    uptime: os.uptime(),
  };
}

export async function detectFirewall(): Promise<SystemInfo['firewall']> {
  if (hasBinary('ufw')) return 'ufw';
  if (hasBinary('firewall-cmd')) return 'firewalld';
  if (hasBinary('nft')) return 'nftables';
  if (hasBinary('iptables')) return 'iptables';
  return 'none';
}

export async function info(ctx: Ctx): Promise<SystemInfo> {
  const ips: SystemInfo['ips'] = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      ips.push({ iface, address: a.address, family: a.family === 'IPv6' ? 'IPv6' : 'IPv4', internal: a.internal });
    }
  }
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    os: { id: ctx.platform.osId, name: ctx.platform.osName, version: ctx.platform.osVersion, prettyName: ctx.platform.prettyName },
    kernel: os.release(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? 'desconocido',
    cores: cpus.length,
    memoryTotal: os.totalmem(),
    ips,
    initSystem: ctx.platform.systemd ? 'systemd' : 'other',
    packageManager: ctx.platform.packageManager,
    firewall: await detectFirewall(),
    agentMode: ctx.config.mode,
    agentVersion: DOGPANEL_VERSION,
  };
}
