import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { counterDeltas } from './pool-before-after-diagnostic-counters.ts';

export const unavailable = 'not available' as const;
type Unavailable = typeof unavailable;
type ReportFailure = (source:string,reason:string) => void;
type Docker = (...args:string[]) => Promise<string>;
const pressureKinds = ['cpu','io','memory'];

function numberField(text: string) {
  if (!/^\d+(\.\d+)?$/.test(text.trim())) throw new Error('Invalid numeric field');
  return Number(text);
}

export function parseCpuStat(text: string) {
  const fields = Object.fromEntries(text.trim().split('\n').map(line => line.trim().split(/\s+/)));
  if (!fields.usage_usec) throw new Error('Missing CPU usage counter');
  return Object.fromEntries(['usage_usec','nr_throttled','throttled_usec']
    .map(key => [key, fields[key] === undefined ? null : numberField(fields[key])]));
}

export function parsePressure(text: string) {
  return Object.fromEntries(text.trim().split('\n').map(line => {
    const [kind,...fields] = line.trim().split(/\s+/);
    if (kind !== 'some' && kind !== 'full') throw new Error('Invalid pressure row');
    return [kind,Object.fromEntries(fields.map(field => {
      const [key,value] = field.split('=');
      return [key,numberField(value ?? '')];
    }))];
  }));
}

export function parseSockstat(text: string) {
  return Object.fromEntries(text.trim().split('\n').map(line => {
    const [name,...fields] = line.trim().split(/\s+/);
    if (!name.endsWith(':') || fields.length === 0 || fields.length%2) throw new Error('Invalid sockstat row');
    return [name.slice(0,-1),Object.fromEntries(fields.flatMap((field,i) => i%2 ? [] : [[field,numberField(fields[i+1])]]))];
  }));
}

const diskFields = ['reads','reads_merged','sectors_read','read_ms','writes','writes_merged',
  'sectors_written','write_ms','in_flight','io_ms','weighted_io_ms','discards','discards_merged',
  'sectors_discarded','discard_ms','flushes','flush_ms'];
export function parseDiskDevice(text: string, device: string) {
  for (const line of text.trim().split('\n')) {
    const [major,minor,name,...stats] = line.trim().split(/\s+/);
    if (`${major}:${minor}` === device && stats.length >= 11) {
      return {device,name,counters:Object.fromEntries(diskFields.slice(0,stats.length)
        .map((key,i) => [key,numberField(stats[i])]))};
    }
  }
  throw new Error('No backing device in diskstats');
}

const unescapeMount = (value:string) => value.replace(/\\([0-7]{3})/g, (_,octal) => String.fromCharCode(parseInt(octal,8)));
export function parseMounts(mountinfo: string) {
  return mountinfo.trim().split('\n').flatMap(line => {
    const [left,right] = line.split(' - ');
    if (!right) return [];
    const [, ,device,root,mountpoint] = left.split(' ');
    return [{device,root:unescapeMount(root),mountpoint:unescapeMount(mountpoint),type:right.split(' ')[0]}];
  });
}

function under(path: string, parent: string) {
  return path === parent || path.startsWith(parent === '/' ? '/' : parent+'/');
}

export function backingDevice(path: string, mounts: ReturnType<typeof parseMounts>) {
  return mounts.filter(m => under(path,m.mountpoint)).sort((a,b) => b.mountpoint.length-a.mountpoint.length)[0]?.device;
}

export function containerCgroupPath(procCgroup: string, id: string, mounts: ReturnType<typeof parseMounts>) {
  const cgroup = procCgroup.trim().split('\n').find(line => line.startsWith('0::'))?.slice(3);
  // Avoid attributing unrelated local PIDs to a remote daemon or shared cgroup.
  if (!cgroup?.split('/').some(part => part === id || part === `docker-${id}.scope`)) return;
  const mount = mounts.filter(m => m.type === 'cgroup2' && under(cgroup,m.root))
    .sort((a,b) => b.root.length-a.root.length)[0];
  return mount && join(mount.mountpoint,relative(mount.root,cgroup));
}

const cpus = '/sys/devices/system/cpu';
const hwmon = '/sys/class/hwmon';
function matching(dir: string, pattern: RegExp) {
  try { return readdirSync(dir).filter(name => pattern.test(name)); }
  catch { return []; }
}
function sensors() {
  return matching(hwmon,/^hwmon\d+$/).flatMap(sensor => {
    const dir = join(hwmon,sensor);
    let name;
    try { name = readFileSync(join(dir,'name'),'utf8').trim(); } catch { return []; }
    if (name !== 'k10temp' && name !== 'coretemp') return [];
    return matching(dir,/^temp\d+_input$/).map(file => {
      let label = file;
      try { label = readFileSync(join(dir,file.replace('_input','_label')),'utf8').trim(); } catch { /* label optional */ }
      return {key:`${sensor}:${name}:${label}`,path:join(dir,file)};
    });
  });
}

type Placement = {id:string;pid:number;cpusetCpus:string;nanoCpus:number;memoryBytes:number};

export function linuxSampler(docker: Docker, fail: ReportFailure) {
  let mounts: ReturnType<typeof parseMounts> = [];
  try { mounts = parseMounts(readFileSync('/proc/self/mountinfo','utf8')); }
  catch { fail('host mountinfo','Cannot read /proc/self/mountinfo'); }
  const frequencies = matching(cpus,/^cpu\d+$/).map(cpu => ({key:cpu,path:join(cpus,cpu,'cpufreq/scaling_cur_freq')}));
  const temperatures = sensors();
  const containers = new Map<string,{placement:Placement;cgroup?:string}>();
  const lastCpu = new Map<string,{at:number;counters:ReturnType<typeof parseCpuStat>}>();
  let diskDevice: string | undefined;

  async function read<T>(source: string, path: string, parse: (raw:string)=>T): Promise<T|Unavailable> {
    try { return parse(await readFile(path,'utf8')); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      fail(source,code ? `Host read failed (${code})` : 'Invalid or unavailable host metric');
      return unavailable;
    }
  }
  async function initialize() {
    try {
      const info = JSON.parse(await docker('info','--format','{"dataRoot":{{json .DockerRootDir}},"ncpu":{{json .NCPU}}}'));
      const dataRoot = await realpath(info.dataRoot).catch(() => info.dataRoot);
      const device = backingDevice(dataRoot,mounts);
      if (device) {
        const disk = await read('host diskstats','/proc/diskstats',raw => parseDiskDevice(raw,device));
        if (disk !== unavailable) diskDevice = device;
      }
      if (!diskDevice) fail('host diskstats','Docker data root could not be resolved to a local block device');
      return {...info,diskDevice:diskDevice ?? unavailable};
    } catch {
      fail('Docker placement','Cannot read Docker info');
      return unavailable;
    }
  }
  async function discover(role: string, container: string) {
    try {
      const placement: Placement = JSON.parse(await docker('inspect','--format',
        '{"id":{{json .Id}},"pid":{{.State.Pid}},"cpusetCpus":{{json .HostConfig.CpusetCpus}},"nanoCpus":{{.HostConfig.NanoCpus}},"memoryBytes":{{.HostConfig.Memory}}}',container));
      const proc = placement.pid > 0 ? await read(`${role} proc cgroup`,`/proc/${placement.pid}/cgroup`,String) : unavailable;
      const cgroup = proc === unavailable ? undefined : containerCgroupPath(proc,placement.id,mounts);
      containers.set(role,{placement,cgroup});
      return containers.get(role)!;
    } catch {
      fail(`${role} placement`,'Cannot inspect container');
    }
  }

  async function sampleContainer(role: string, name: string, at: number) {
    const cached = containers.get(role);
    const target = cached?.placement.pid ? cached : await discover(role,name);
    if (!target) return unavailable;
    const {placement:{pid},cgroup} = target;
    const process = async () => {
      if (role !== 'generator') return undefined;
      if (!cgroup) return {fdCount:unavailable,sockstat:unavailable};
      const fdCount = readdir(`/proc/${pid}/fd`).then(fds => fds.length).catch(() => {
        fail('generator FD count','Cannot read /proc/<pid>/fd as the harness user');
        return unavailable;
      });
      const [fds,sockstat,sockstat6] = await Promise.all([fdCount,
        read('generator sockstat',`/proc/${pid}/net/sockstat`,parseSockstat),
        read('generator sockstat6',`/proc/${pid}/net/sockstat6`,parseSockstat)]);
      return {fdCount:fds,sockstat,sockstat6};
    };
    const cgroupSample = async () => {
      if (!cgroup) {
        fail(`${role} cgroup`,'Container does not have a readable local cgroup v2 path');
        return unavailable;
      }
      const [cpuStat,memoryCurrent,pressure] = await Promise.all([
        read(`${role} cpu.stat`,join(cgroup,'cpu.stat'),parseCpuStat),
        read(`${role} memory.current`,join(cgroup,'memory.current'),numberField),
        pressureAt(cgroup,kind => `${kind}.pressure`,role),
      ]);
      const previous = lastCpu.get(role);
      const cpuDeltas = cpuStat === unavailable ? unavailable : counterDeltas(cpuStat,previous?.counters);
      if (cpuStat !== unavailable) lastCpu.set(role,{at,counters:cpuStat});
      return {cpuStat,cpuDeltas,cpuElapsedMs:previous ? at-previous.at : null,memoryCurrent,pressure};
    };
    const [metrics,proc] = await Promise.all([cgroupSample(),process()]);
    return {cgroup:metrics,process:proc};
  }

  async function pressureAt(dir: string, filename: (kind:string)=>string, source: string) {
    return Object.fromEntries(await Promise.all(pressureKinds.map(async kind =>
      [kind,await read(`${source} ${kind} pressure`,join(dir,filename(kind)),parsePressure)])));
  }
  async function valuesByPath(files: {key:string;path:string}[], source: string, reason: string) {
    if (!files.length) {
      fail(source,reason);
      return unavailable;
    }
    const values = await Promise.all(files.map(async ({key,path}) => [key,await read(source,path,numberField)] as const));
    return values.every(([,value]) => value === unavailable) ? unavailable : Object.fromEntries(values);
  }
  return {
    initialize,
    discover,
    placement: () => Object.fromEntries(['app','db','generator'].map(role => [role,containers.get(role) ?? unavailable])),
    async sample(at: number, names: Record<string,string>) {
      const [containers,pressure,disk,frequencyKHz,temperatureMilliC] = await Promise.all([
        Promise.all(Object.entries(names).map(async ([role,name]) => [role,await sampleContainer(role,name,at)] as const)),
        pressureAt('/proc/pressure',kind => kind,'host'),
        diskDevice ? read('host diskstats','/proc/diskstats',raw => parseDiskDevice(raw,diskDevice!)) : unavailable,
        valuesByPath(frequencies,'host CPU frequency','No CPU frequency sysfs entries'),
        valuesByPath(temperatures,'host temperature','No k10temp or coretemp hwmon sensors'),
      ]);
      return {at,containers:Object.fromEntries(containers),host:{pressure,disk,frequencyKHz,temperatureMilliC}};
    },
  };
}
