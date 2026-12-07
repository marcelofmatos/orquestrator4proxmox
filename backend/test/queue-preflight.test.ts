// test/queue-preflight.test.ts
import { describe, it, expect, vi } from 'vitest';
import { preflight } from '../src/queue/preflight.js';
import { profile, rawProfile } from './queue-fixtures.js';

const plans = { padrao: { cores: 4, memoryMB: 8192, homeGB: 80 }, extendido: { cores: 8, memoryMB: 16384, homeGB: 180 } };
const vms = (templates: Array<{ vmid: number; plans: object }> = [{ vmid: 998, plans }]) =>
  ({ listTemplates: vi.fn(async () => templates) }) as any;
const hidden = ['mgmt', 'infra'];

describe('preflight do worker (checagem antes de iniciar)', () => {
  it('perfil coerente com o Proxmox passa', async () => {
    await expect(preflight(profile(), vms(), hidden)).resolves.toBeUndefined();
  });

  it('template ausente ou não ofertável derruba', async () => {
    await expect(preflight(profile(), vms([{ vmid: 901, plans }]), hidden))
      .rejects.toThrow(/vm.template_id 998/);
  });

  it('plano fixo fora dos planos do template derruba', async () => {
    const p = profile({ vm: { ...(rawProfile().vm as object), plan: 'gigante' } });
    await expect(preflight(p, vms(), hidden)).rejects.toThrow(/vm.plan 'gigante'/);
  });

  it('plano do pedido ({{…}}) não é checado na partida', async () => {
    const p = profile({ vm: { ...(rawProfile().vm as object), plan: '{{job.attrs.result.plano}}', allowed_plans: ['x'] } });
    await expect(preflight(p, vms(), hidden)).resolves.toBeUndefined();
  });

  it('vm.tag entre as tags ocultas derruba (VM sumiria do painel)', async () => {
    const p = profile({ vm: { ...(rawProfile().vm as object), tag: 'mgmt' } });
    await expect(preflight(p, vms(), hidden)).rejects.toThrow(/vm.tag 'mgmt'/);
  });
});
