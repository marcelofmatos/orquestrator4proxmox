import type { ProxmoxClient } from '../proxmox/client.js';
import type { ClusterVm, TaskStatus, ProxmoxTask } from '../proxmox/types.js';
import { AppError, NotFoundError, ProxmoxError } from '../errors.js';
import { filterVisible, isClientVisible, parseTags, type TagPolicy } from './visibility.js';
import { parsePlans, stripPlansBlock, type Plan } from './plans.js';
import { execInGuest } from './guest-exec.js';
import { normalizeHistory, type HistoryEntry } from './history.js';

/** Extrai a chave de disco (scsiN, virtioN, …) do serial de um filesystem do guest agent. */
function diskKeyFromSerial(serial: string): string | null {
  const m = /drive-((?:scsi|virtio|sata|ide)\d+)/.exec(serial);
  return m ? m[1] : null;
}

export interface CreateVmInput {
  templateId: number; name: string; plan?: string;
  cores?: number; memoryMB?: number; diskGB?: number;
  net?: { mode: 'dhcp' } | { mode: 'static'; ip: string; gateway?: string };
  ciuser?: string; cipassword?: string; sshkey?: string; start?: boolean;
  /** Tags somadas à tag de cliente (ex.: origem "fila"). */
  extraTags?: string[];
  /** Notes da VM (substitui a herdada do template). */
  description?: string;
}

export interface VmDisk {
  key: string;
  interface: 'scsi' | 'virtio' | 'sata' | 'ide';
  sizeGB: number;
  storage: string;
}

export interface StorageStatus {
  storage: string;
  totalGB: number;
  usedGB: number;
  availGB: number;
}

/** Uso real de um disco visto pelo guest agent (agregado dos filesystems daquele disco). */
export interface DiskUsage {
  key: string;        // scsi0, scsi1, …
  usedGB: number;     // soma do usado nos filesystems do disco
  fsTotalGB: number;  // soma do total (tamanho formatado) dos filesystems do disco
  usedPct: number;    // 0–100
  mounts: string[];   // pontos de montagem (/, /var, …)
}

/** Resultado de uma tentativa de expandir o filesystem de um disco. */
export interface GrowResult {
  grown: boolean;
  key: string;
  mountpoint?: string;
  beforeGB?: number;
  afterGB?: number;
  reason?: string;
}

export class VmService {
  constructor(
    private readonly px: ProxmoxClient,
    private readonly policy: TagPolicy,
    private readonly targetStorage: string,
    // disco de DADOS do residente (/home). Único disco que muda por plano; o
    // Proxmox só cresce, então só redimensiona quando o plano pede mais que o base.
    private readonly dataDisk = 'scsi2',
  ) {}

  private static readonly DISK_KEY = /^(scsi|virtio|sata|ide)(\d+)$/;

  /** Tamanho (GiB) e storage de uma entrada de disco (ex.: "local-zfs:vm-101-disk-0,size=32G"). */
  private parseDiskValue(value: string): { storage: string; sizeGB: number } | undefined {
    const m = /(?:^|,)size=(\d+(?:\.\d+)?)([KMGT])/i.exec(value);
    if (!m) return undefined;
    const mult: Record<string, number> = { K: 1 / (1024 * 1024), M: 1 / 1024, G: 1, T: 1024 };
    return { storage: value.split(':')[0], sizeGB: parseFloat(m[1]) * (mult[m[2].toUpperCase()] ?? 1) };
  }

  /** Tamanho (GiB) de um disco a partir da config da VM (ex.: "…,size=80G"). */
  private diskSizeGB(cfg: Record<string, unknown>, disk: string): number | undefined {
    const v = cfg[disk];
    return typeof v === 'string' ? this.parseDiskValue(v)?.sizeGB : undefined;
  }

  private resources(): Promise<ClusterVm[]> {
    return this.px.get<ClusterVm[]>('/cluster/resources?type=vm');
  }

  async listVisible(): Promise<ClusterVm[]> {
    return filterVisible(await this.resources(), this.policy);
  }

  /** Localiza uma VM cliente operável; 404 se não visível (fronteira). */
  private async findVisible(vmid: number): Promise<ClusterVm> {
    const vm = (await this.resources()).find((v) => v.vmid === vmid);
    if (!vm || !isClientVisible(vm, this.policy)) throw new NotFoundError('VM não encontrada');
    return vm;
  }

  async get(vmid: number) {
    const vm = await this.findVisible(vmid);
    const [config, status] = await Promise.all([
      this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vmid}/config`),
      this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vmid}/status/current`),
    ]);
    // a VM clonada herda a mesma Notes do template, incluindo o bloco de planos
    // (invisível no card do template) — esconde aqui também, senão vaza no detalhe.
    if (typeof config.description === 'string') config.description = stripPlansBlock(config.description);
    return { ...vm, config, status };
  }

  async lifecycle(vmid: number, action: 'start' | 'stop' | 'shutdown' | 'reboot') {
    const vm = await this.findVisible(vmid);
    return this.px.post<string>(`/nodes/${vm.node}/qemu/${vmid}/status/${action}`);
  }

  async remove(vmid: number) {
    const vm = await this.findVisible(vmid);
    if (vm.status === 'running') await this.px.post(`/nodes/${vm.node}/qemu/${vmid}/status/stop`);
    return this.px.del<string>(`/nodes/${vm.node}/qemu/${vmid}`);
  }

  /** Todas as VMs/templates do cluster com esse nome, sem filtro de visibilidade (unicidade, SPEC R4a). */
  async findByName(name: string): Promise<ClusterVm[]> {
    const wanted = name.toLowerCase();
    return (await this.resources()).filter((v) => (v.name ?? '').toLowerCase() === wanted);
  }

  async getDescription(vm: ClusterVm): Promise<string | undefined> {
    const cfg = await this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vm.vmid}/config`);
    return typeof cfg.description === 'string' ? cfg.description : undefined;
  }

  async ensureRunning(vm: ClusterVm): Promise<void> {
    if (vm.status !== 'running') await this.px.post(`/nodes/${vm.node}/qemu/${vm.vmid}/status/start`);
  }

  private async waitTask(node: string, upid: string, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const t = await this.px.get<TaskStatus>(`/nodes/${node}/tasks/${encodeURIComponent(upid)}/status`);
      if (t.status === 'stopped') {
        if (t.exitstatus && t.exitstatus !== 'OK') throw new ProxmoxError('tarefa falhou', t.exitstatus);
        return;
      }
      if (Date.now() > deadline) throw new ProxmoxError('timeout da tarefa', upid);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  /** Template ofertável + dimensionamento (plano e campos avulsos); valida antes de tocar a VM. */
  private async resolveSizing(input: CreateVmInput) {
    const tpl = (await this.resources()).find((v) => v.vmid === input.templateId);
    // mesma fronteira da listagem: template oculto (mgmt/infra) não pode ser clonado
    if (!tpl || !this.isOfferableTemplate(tpl)) throw new NotFoundError('template não encontrado');

    // config do template = fonte dos PLANOS (bloco no Notes) e do tamanho-base do
    // disco de dados. Sem banco: o estado dos planos vive no próprio Proxmox.
    const tplCfg = await this.px.get<Record<string, unknown>>(
      `/nodes/${tpl.node}/qemu/${input.templateId}/config`);
    const plans = parsePlans(typeof tplCfg.description === 'string' ? tplCfg.description : '');
    let plan: Plan | undefined;
    if (input.plan) {
      plan = plans[input.plan];
      if (!plan) throw new NotFoundError(`plano '${input.plan}' não definido no template`);
    }
    // campos avulsos (uso avançado) sobrepõem o plano; senão o plano manda.
    return {
      tplNode: tpl.node,
      cores: input.cores ?? plan?.cores,
      memoryMB: input.memoryMB ?? plan?.memoryMB,
      homeGB: input.diskGB ?? plan?.homeGB,
      baseGB: this.diskSizeGB(tplCfg, this.dataDisk) ?? 0,
    };
  }

  /** Tags, plano, Notes e disco de dados de uma VM já clonada. Idempotente (retentativa, SPEC R4a). */
  private async applyConfig(
    node: string, vmid: number, input: CreateVmInput, sizing: Awaited<ReturnType<VmService['resolveSizing']>>,
  ): Promise<void> {
    const { cores, memoryMB, homeGB } = sizing;
    const cfg: Record<string, string | number> = {
      tags: [this.policy.clientTag, ...(input.extraTags ?? [])].join(';'),
    };
    if (input.description !== undefined) cfg.description = input.description;
    // vCPU = total. Fixa sockets=1 para que "cores" seja o total de vCPU
    // (senão herda sockets do template, ex.: 2 → o valor informado dobra).
    if (cores) { cfg.cores = cores; cfg.sockets = 1; }
    if (memoryMB) cfg.memory = memoryMB;
    if (input.ciuser) cfg.ciuser = input.ciuser;
    if (input.cipassword) cfg.cipassword = input.cipassword;
    if (input.sshkey) cfg.sshkeys = encodeURIComponent(input.sshkey);
    if (input.net) {
      cfg.ipconfig0 = input.net.mode === 'dhcp'
        ? 'ip=dhcp'
        : `ip=${input.net.ip}${input.net.gateway ? `,gw=${input.net.gateway}` : ''}`;
    }
    await this.px.put(`/nodes/${node}/qemu/${vmid}/config`, cfg);

    // cresce o disco de dados (/home = scsi2) para o tamanho do plano. O Proxmox
    // só cresce; redimensiona apenas quando o alvo é maior que o base do template
    // (ex.: plano "padrao" = tamanho-base → nada a fazer) e que o disco atual
    // (retentativa: já redimensionado → nada a fazer).
    if (homeGB && homeGB > sizing.baseGB) {
      const vmCfg = await this.px.get<Record<string, unknown>>(`/nodes/${node}/qemu/${vmid}/config`);
      const current = this.diskSizeGB(vmCfg, this.dataDisk) ?? sizing.baseGB;
      if (homeGB > current) {
        await this.px.put(`/nodes/${node}/qemu/${vmid}/resize`, { disk: this.dataDisk, size: `${homeGB}G` });
      }
    }
  }

  /** Configura uma VM clonada cuja configuração pode não ter sido aplicada (clone longo, processo caiu). */
  async configureClone(node: string, vmid: number, input: CreateVmInput): Promise<void> {
    await this.applyConfig(node, vmid, input, await this.resolveSizing(input));
  }

  async create(input: CreateVmInput, opts: { cloneTimeoutMs?: number } = {}): Promise<{ vmid: number; node: string }> {
    const sizing = await this.resolveSizing(input);
    const node = sizing.tplNode;

    const newid = parseInt(await this.px.get<string>('/cluster/nextid'), 10);
    const upid = await this.px.post<string>(`/nodes/${node}/qemu/${input.templateId}/clone`, {
      newid, name: input.name, full: 1, storage: this.targetStorage,
      // a marca do job precisa existir desde o clone: retentativa reconhece a VM mesmo se o processo cair
      ...(input.description !== undefined ? { description: input.description } : {}),
    });
    await this.waitTask(node, upid, opts.cloneTimeoutMs);

    await this.applyConfig(node, newid, input, sizing);
    if (input.start) await this.px.post(`/nodes/${node}/qemu/${newid}/status/start`);
    return { vmid: newid, node };
  }

  /** Um template é ofertável se não carrega nenhuma tag oculta (mgmt/infra). */
  private isOfferableTemplate(vm: ClusterVm): boolean {
    return vm.template === 1 && !parseTags(vm.tags).some((t) => this.policy.hiddenTags.includes(t));
  }

  /**
   * Planos de um template ofertável; null se ausente ou não ofertável. Erro ao ler a config
   * propaga (diferente de listTemplates): quem chama distingue Proxmox instável de plano ausente.
   */
  async templatePlans(templateId: number): Promise<Record<string, Plan> | null> {
    const tpl = (await this.resources()).find((v) => v.vmid === templateId);
    if (!tpl || !this.isOfferableTemplate(tpl)) return null;
    const cfg = await this.px.get<Record<string, unknown>>(`/nodes/${tpl.node}/qemu/${templateId}/config`);
    return parsePlans(typeof cfg.description === 'string' ? cfg.description : '');
  }

  async listTemplates() {
    const templates = (await this.resources()).filter((v) => this.isOfferableTemplate(v));
    // a "nota" do Proxmox fica no campo `description` da config da VM
    return Promise.all(templates.map(async (v) => {
      const cfg = await this.px
        .get<Record<string, unknown>>(`/nodes/${v.node}/qemu/${v.vmid}/config`)
        .catch(() => ({} as Record<string, unknown>));
      const raw = typeof cfg?.description === 'string' ? cfg.description : '';
      return {
        vmid: v.vmid,
        name: v.name,
        node: v.node,
        tags: v.tags,
        // description SEM o bloco de planos (não vaza no card); planos vêm em `plans`.
        description: stripPlansBlock(raw),
        // planos disponíveis vêm do Notes do template (sem banco). {} = sem planos.
        plans: parsePlans(raw),
      };
    }));
  }

  async meta() {
    const res = await this.resources();
    const nodes = [...new Set(res.map((v) => v.node))];
    return { nodes, storages: [this.targetStorage] };
  }

  async taskStatus(upid: string) {
    // UPID:node:pid:pstart:starttime:dtype:vmid:user:...  — deriva node e vmid do próprio
    // UPID e exige que a VM seja visível (fronteira): sem isso um operador poderia consultar
    // tarefas de VMs de gestão passando um node/upid arbitrário.
    const parts = upid.split(':');
    const node = parts[1];
    const vmid = Number.parseInt(parts[6], 10);
    if (!node || !Number.isInteger(vmid)) throw new NotFoundError('tarefa não encontrada');
    await this.findVisible(vmid);
    return this.px.get(`/nodes/${node}/tasks/${encodeURIComponent(upid)}/status`);
  }

  /** Linha do tempo de ações da VM, lida do task log do nó (read-only). */
  async history(vmid: number, opts: { limit: number; start: number }): Promise<HistoryEntry[]> {
    const vm = await this.findVisible(vmid);
    const raw = await this.px.get<ProxmoxTask[]>(
      `/nodes/${vm.node}/tasks?vmid=${vmid}&limit=${opts.limit}&start=${opts.start}`,
    );
    return normalizeHistory(Array.isArray(raw) ? raw : []);
  }

  async dashboard() {
    const [vms, nodes] = await Promise.all([
      this.listVisible(),
      this.px.get<Array<{ maxcpu?: number; maxmem?: number }>>('/cluster/resources?type=node'),
    ]);
    const nodeList = Array.isArray(nodes) ? nodes : [];
    const running = vms.filter((v) => v.status === 'running').length;
    return {
      total: vms.length,
      running,
      stopped: vms.length - running,
      allocatedVcpu: vms.reduce((s, v) => s + (v.maxcpu ?? 0), 0),
      allocatedMemMB: Math.round(vms.reduce((s, v) => s + (v.maxmem ?? 0), 0) / (1024 * 1024)),
      totalVcpu: nodeList.reduce((s, n) => s + (n.maxcpu ?? 0), 0),
      totalMemMB: Math.round(nodeList.reduce((s, n) => s + (n.maxmem ?? 0), 0) / (1024 * 1024)),
    };
  }

  async findVisibleNode(vmid: number): Promise<string> {
    return (await this.findVisible(vmid)).node;
  }

  /** Lista os discos reais (exclui CD-ROM) anexados à VM. */
  async listDisks(vmid: number): Promise<VmDisk[]> {
    const vm = await this.findVisible(vmid);
    const cfg = await this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vmid}/config`);
    const disks: VmDisk[] = [];
    for (const [key, value] of Object.entries(cfg)) {
      const m = VmService.DISK_KEY.exec(key);
      if (!m || typeof value !== 'string') continue;
      if (value === 'none' || /(?:^|,)media=cdrom/.test(value)) continue;
      const parsed = this.parseDiskValue(value);
      if (!parsed) continue;
      disks.push({ key, interface: m[1] as VmDisk['interface'], ...parsed });
    }
    // a ordem das chaves na resposta do Proxmox não é garantida (hash Perl); ordena
    // por chave (numeric-aware) para uma listagem previsível: scsi0, scsi1, …, scsi10.
    disks.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
    return disks;
  }

  /** Cresce um disco existente. O Proxmox só permite crescer, nunca encolher. */
  async resizeDisk(vmid: number, diskKey: string, sizeGB: number): Promise<void> {
    const vm = await this.findVisible(vmid);
    const cfg = await this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vmid}/config`);
    const current = this.diskSizeGB(cfg, diskKey);
    if (current === undefined) throw new NotFoundError('disco não encontrado');
    if (sizeGB <= current) throw new AppError('o novo tamanho deve ser maior que o atual', 400);
    await this.px.put(`/nodes/${vm.node}/qemu/${vmid}/resize`, { disk: diskKey, size: `${sizeGB}G` });
  }

  /** Anexa um disco novo à VM no próximo slot scsiN livre. */
  async addDisk(vmid: number, sizeGB: number): Promise<VmDisk> {
    const vm = await this.findVisible(vmid);
    const cfg = await this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vmid}/config`);
    let slot = -1;
    for (let n = 0; n <= 30; n++) { if (cfg[`scsi${n}`] === undefined) { slot = n; break; } }
    if (slot < 0) throw new ProxmoxError('sem slot scsi livre nesta VM (máximo 31 discos)');
    const key = `scsi${slot}`;
    await this.px.put(`/nodes/${vm.node}/qemu/${vmid}/config`, { [key]: `${this.targetStorage}:${sizeGB}` });
    return { key, interface: 'scsi', sizeGB, storage: this.targetStorage };
  }

  private async storageStatusFor(node: string, storage: string): Promise<StorageStatus> {
    const status = await this.px.get<{ total: number; used: number; avail: number }>(
      `/nodes/${node}/storage/${storage}/status`);
    const toGB = (bytes: number) => bytes / 1024 ** 3;
    return { storage, totalGB: toGB(status.total), usedGB: toGB(status.used), availGB: toGB(status.avail) };
  }

  /** Status do storage por trás de um disco específico (modal de redimensionar). */
  async diskStorageStatus(vmid: number, diskKey: string): Promise<StorageStatus> {
    const vm = await this.findVisible(vmid);
    const cfg = await this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vmid}/config`);
    const v = cfg[diskKey];
    if (typeof v !== 'string') throw new NotFoundError('disco não encontrado');
    return this.storageStatusFor(vm.node, v.split(':')[0]);
  }

  /** Status do storage-alvo da VM (usado ao anexar um disco novo). */
  async storageStatus(vmid: number): Promise<StorageStatus> {
    const vm = await this.findVisible(vmid);
    return this.storageStatusFor(vm.node, this.targetStorage);
  }

  /**
   * Uso real por disco, via QEMU guest agent (get-fsinfo). Cada filesystem traz um serial
   * `…drive-scsiN` que mapeia ao disco; agrega os filesystems por disco. Retorna [] se o
   * agent não responder (VM parada/sem agent) ou disco recém-anexado ainda sem filesystem.
   */
  async disksUsage(vmid: number): Promise<DiskUsage[]> {
    const vm = await this.findVisible(vmid);
    let result: Array<Record<string, any>> = [];
    try {
      const info = await this.px.get<any>(`/nodes/${vm.node}/qemu/${vmid}/agent/get-fsinfo`);
      const arr = Array.isArray(info) ? info : info?.result;
      result = Array.isArray(arr) ? arr : [];
    } catch {
      return []; // agent indisponível
    }
    const agg = new Map<string, { used: number; total: number; mounts: string[] }>();
    for (const fs of result) {
      const used = Number(fs['used-bytes']);
      const total = Number(fs['total-bytes']);
      if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) continue;
      const keys = new Set<string>();
      for (const d of Array.isArray(fs.disk) ? fs.disk : []) {
        const key = diskKeyFromSerial(String(d?.serial ?? ''));
        if (key) keys.add(key);
      }
      if (keys.size !== 1) continue; // ignora FS que não mapeia a exatamente 1 disco (LVM/RAID)
      const key = [...keys][0];
      const cur = agg.get(key) ?? { used: 0, total: 0, mounts: [] };
      cur.used += used;
      cur.total += total;
      if (typeof fs.mountpoint === 'string') cur.mounts.push(fs.mountpoint);
      agg.set(key, cur);
    }
    const toGB = (b: number) => b / 1024 ** 3;
    return [...agg.entries()]
      .map(([key, v]) => ({
        key,
        usedGB: toGB(v.used),
        fsTotalGB: toGB(v.total),
        usedPct: v.total > 0 ? Math.min(100, (v.used / v.total) * 100) : 0,
        mounts: v.mounts,
      }))
      .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  }

  /**
   * Expande, dentro do guest (QEMU agent), o filesystem do disco `key`.
   * Só FS de disco inteiro (sdX/vdX sem partição). XFS via xfs_growfs; ext* via resize2fs.
   * device/mount vêm do get-fsinfo (fonte confiável), nunca de input do cliente.
   */
  async growFilesystem(vmid: number, key: string): Promise<GrowResult> {
    const vm = await this.findVisible(vmid);
    const config = await this.px.get<Record<string, unknown>>(`/nodes/${vm.node}/qemu/${vmid}/config`);
    if (typeof config[key] !== 'string') throw new NotFoundError('disco não encontrado');

    const readFs = async (): Promise<any[]> => {
      const info = await this.px.get<any>(`/nodes/${vm.node}/qemu/${vmid}/agent/get-fsinfo`);
      const arr = Array.isArray(info) ? info : info?.result;
      return Array.isArray(arr) ? arr : [];
    };

    let fsinfo: any[];
    try { fsinfo = await readFs(); }
    catch { return { grown: false, key, reason: 'agente indisponível' }; }

    const matched = fsinfo.filter((fs) =>
      (Array.isArray(fs.disk) ? fs.disk : []).some((d: any) => diskKeyFromSerial(String(d?.serial ?? '')) === key));
    if (matched.length === 0) return { grown: false, key, reason: 'nada a crescer' };
    if (matched.length > 1) return { grown: false, key, reason: 'particionado ou LVM — cresça por reboot' };

    const fs = matched[0];
    const name = String(fs.name ?? '');
    const dev = String(fs.disk?.[0]?.dev ?? '');
    const type = String(fs.type ?? '');
    const mountpoint = String(fs.mountpoint ?? '');
    const toGB = (b: number) => Number(b) / 1024 ** 3;
    const beforeGB = toGB(fs['total-bytes']);

    if (!/^(sd|vd)[a-z]+$/.test(name)) {
      return { grown: false, key, mountpoint, beforeGB, reason: 'particionado ou LVM — cresça por reboot' };
    }

    let growArgv: string[];
    if (type === 'xfs') growArgv = ['xfs_growfs', mountpoint];
    else if (/^ext[234]$/.test(type)) growArgv = ['resize2fs', dev];
    else return { grown: false, key, mountpoint, beforeGB, reason: `tipo ${type} não suportado` };

    try {
      await execInGuest(this.px, vm.node, vmid, ['/bin/sh', '-c', `echo 1 > /sys/block/${name}/device/rescan`]);
      const res = await execInGuest(this.px, vm.node, vmid, growArgv);
      if (res.exitcode !== 0) {
        const why = /command not found|not found/i.test(res.errData) ? 'ferramenta ausente' : (res.errData.trim() || `exit ${res.exitcode}`);
        return { grown: false, key, mountpoint, beforeGB, reason: why };
      }
    } catch {
      return { grown: false, key, mountpoint, beforeGB, reason: 'agente indisponível' };
    }

    let afterGB = beforeGB;
    try {
      const after = await readFs();
      const m2 = after.find((f) => (Array.isArray(f.disk) ? f.disk : []).some((d: any) => diskKeyFromSerial(String(d?.serial ?? '')) === key));
      if (m2) afterGB = toGB(m2['total-bytes']);
    } catch { /* mantém beforeGB */ }

    return { grown: true, key, mountpoint, beforeGB, afterGB };
  }
}
