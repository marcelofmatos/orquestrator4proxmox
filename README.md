# orquestrator4proxmox

Painel web para **operadores N1** provisionarem e gerenciarem **VMs de cliente** num
**Proxmox VE**, de forma rápida e objetiva — sem dar a eles acesso ao Proxmox nativo.
Autenticação via **LLDAP**. Backend Node/Fastify + frontend React, numa única imagem Docker.

- **Lista apenas VMs de cliente** (por tag), escondendo VMs de gestão/infra.
- **Cria** VMs por **clone de template**, com ajustes (recursos, rede, cloud-init).
- **Ciclo de vida**: start / shutdown / stop / reboot / delete (com confirmação).
- **Console** da VM via **noVNC embutido** (o token do Proxmox nunca vai ao browser).
- **Contabilização simplificada** (total, ligadas/desligadas, vCPU/RAM alocados).

## Recursos

| Área | Detalhe |
|---|---|
| Visibilidade | Só VMs com a tag `cliente` (configurável); tags ocultas (`mgmt`,`infra`) nunca aparecem. A regra é **revalidada no servidor em toda rota** (404 para VMs não-cliente). |
| Criação | Clone de template Proxmox + tag `cliente` + `cores`/`memory`/disco/rede (DHCP ou IP fixo) + cloud-init (usuário, senha ou chave SSH). |
| Auth | LLDAP (bind + busca), sessão JWT em cookie `httpOnly`, restrição opcional por grupo. |
| Console | Proxy WebSocket do backend para o `vncwebsocket` do Proxmox; o browser recebe só um ticket VNC de curta duração. |

## Arquitetura

```mermaid
flowchart LR
    op((Operador N1))
    traefik["Proxy TLS / Traefik"]
    subgraph app ["Container orquestrator4proxmox"]
        spa["Frontend React SPA"]
        api["Backend Fastify<br/>auth · proxmox · vms · console"]
    end
    lldap["LLDAP :3890"]
    pve["Proxmox VE API"]

    op -->|HTTPS| traefik
    traefik -->|HTTP :8080| spa
    spa -->|REST + cookie JWT| api
    spa -.->|WebSocket noVNC| api
    api -->|bind + search LDAP| lldap
    api -->|REST + token de servico| pve
    api -.->|WSS vncwebsocket| pve
```

O **token do Proxmox nunca vai ao browser**: fica só no backend. O frontend só fala com o
backend (REST + WebSocket). O backend alcança o LLDAP pela rede `ldap` e o Proxmox por HTTPS.

## Fluxo — login e criação de VM

```mermaid
sequenceDiagram
    autonumber
    participant SPA as Frontend
    participant API as Backend
    participant L as LLDAP
    participant P as Proxmox
    SPA->>API: POST /api/auth/login usuario e senha
    API->>L: bind admin e busca do usuario
    API->>L: bind do usuario com a senha
    alt credenciais validas e grupo permitido
        API-->>SPA: Set-Cookie JWT httpOnly
    else falha
        API-->>SPA: 401
    end
    SPA->>API: POST /api/vms template nome recursos
    API->>P: clone do template
    API->>P: aplica tag cliente e cloud-init
    opt iniciar apos criar
        API->>P: start
    end
    API-->>SPA: VM criada com tag cliente
```

## Variáveis de ambiente

| Variável | Obrigatória | Default | Descrição |
|---|---|---|---|
| `PROXMOX_URL` | sim | — | URL da API Proxmox (ex.: `https://proxmox.example.com:8006/`) |
| `PROXMOX_TOKEN_ID` | sim | — | ID do API token de serviço (`user@realm!nome`) |
| `PROXMOX_TOKEN_SECRET` | sim | — | Segredo do API token |
| `PROXMOX_TLS_INSECURE` | não | `false` | `true` só para cert self-signed (dev); em produção use cert válido |
| `PROXMOX_CLIENT_TAG` | não | `cliente` | Tag que marca (e revela) VMs de cliente |
| `PROXMOX_HIDDEN_TAGS` | não | `mgmt,infra` | Tags que ocultam VMs, mesmo com a tag cliente |
| `PROXMOX_TARGET_STORAGE` | não | `local-zfs` | Storage de destino do clone |
| `LDAP_URL` | não | `ldap://lldap_server:3890` | Endpoint LDAP |
| `LDAP_BASE_DN` | não | `dc=example,dc=com` | Base DN do diretório |
| `LDAP_BIND_DN` | não | `uid=admin,ou=people,dc=example,dc=com` | Conta de bind (admin do lldap) |
| `LDAP_BIND_PASSWORD` | sim | — | Senha da conta de bind |
| `LDAP_REQUIRED_GROUP` | não | (vazio) | Se setado, só membros deste grupo logam |
| `JWT_SECRET` | sim | — | Segredo dos tokens de sessão (`openssl rand -hex 32`) |
| `SESSION_TTL` | não | `8h` | Duração da sessão |
| `PORT` | não | `8080` | Porta interna do container |
| `QUEUE_PROFILE_FILE` | não | — | Caminho do perfil YAML do worker de fila (sem ele o worker não inicia) |

Veja [`backend/.env.example`](backend/.env.example).

## Worker de fila (opcional)

Consome uma fila HTTP externa e cria uma VM por pedido. É genérico: rotas, cabeçalhos, corpos e nomes de
campo ficam num **perfil YAML** (`QUEUE_PROFILE_FILE`). Sem perfil, ou com `enabled: false`, o painel funciona
como antes. Perfil inválido com `enabled: true` impede o boot (os erros de perfil nunca ecoam valores, e erro
de YAML mostra só arquivo e linha).

- **Fases:** cada item devolvido pelo `claim` cai em uma de duas fases.
  - `create` (`claim.accept_when` bate): o fluxo de clone descrito abaixo.
  - `ready` (`claim.ready_when` bate, e só se `accept_when` não bateu): o nome passa pela mesma validação
    do `create` (`name_pattern` e `reserved_names`, senão `invalid_name`/`reserved_name`). Depois o worker
    acha a VM do próprio job (exatamente uma VM com o nome, qemu, não template, com a marca `o4p-job` do
    mesmo id nas Notes) e lê, pelo guest agent, a marca `vm.ready_marker`. Se o conteúdo for o id do job,
    envia `report.ready` com `{{event.id}}` fixo por job (UUID v5 de `<jobId>:ambiente_ok`, para a fila
    deduplicar reenvios). Se esse report falhar, loga `report_failed` e adia (sem drenar). Marca ausente,
    ilegível ou com outro conteúdo = `ready_pending`: adia, sem report, e o lease vence. Erro do Proxmox ao
    procurar a VM também adia (`job_deferred`), sem report. Qualquer outro caso (nenhuma ou mais de uma VM
    com o nome, template, não qemu, ou marca de outro job) = `failed` com `vm_missing`.

  Por que a confirmação sai do o4p: a fila só aceita o aviso com um lease **vigente**, e quem tem lease é
  quem fez o claim. O Ansible, no fim do onboarding, só grava em `/etc/o4p/ready` o id do job, e o o4p faz o
  claim, vê a marca e confirma com o lease desse claim. Sem `ready_when` (default `{}`) a fase fica desligada.
- **Polling:** `claim` a cada `poll_interval_s`, um pedido por vez, backoff exponencial em erro. Depois de
  `created` ou de um `ready` confirmado o worker drena a fila sem esperar. Depois de `failed` espera
  `poll_interval_s`, para uma fila envenenada não girar quente.
- **Configuração da VM:** template e tag vêm só do perfil. O plano é fixo no perfil **ou** vem do pedido
  (`{{…}}`), sempre limitado a `vm.allowed_plans` (o plano fixo também é limitado pela lista, quando ela
  existe). O nome vem do pedido (`vm.name`), validado por `name_pattern` e `reserved_names`.
- **Nome nunca de outra máquina:** checa VMs e templates do cluster inteiro, os pares `{server, suffix}` de
  `unique_check.dns` e os `public_hosts`. No DNS, NXDOMAIN e NOERROR sem registro A/AAAA (negação compacta,
  como no Cloudflare) significam nome livre. Registro A/AAAA é conflito (`name_conflict`). Qualquer outra
  falha (timeout, SERVFAIL, REFUSED) **adia** o pedido, sem criar nada e sem reportar: o lease vence e o
  item volta. Erro transitório do Proxmox ao checar o nome também adia, mas erro do Proxmox durante a
  criação (clone, configuração, ligar a VM) reporta `failed` com `proxmox_failed`.
- **Idempotência:** a marca `<!-- o4p-job id=… -->` vai nas Notes **já no clone**. Mesmo job = retentativa
  (não clona de novo). Se a VM do job ainda estiver bloqueada (clone em andamento), o pedido é adiado. Se ela
  existe, a retentativa sempre reaplica tags, plano, Notes e disco antes de ligá-la (o clone pode ter passado
  de `vm.clone_timeout_s` ou o processo pode ter caído antes ou no meio da configuração). Reaplicar é inofensivo:
  o disco só cresce quando está menor que o plano. Outro
  job com o mesmo nome = conflito. A marca tem limite de 8 KiB (acima disso, `invalid_job`).
- **Contexto na VM:** `/etc/o4p/job.json` (0600, dentro de `/etc/o4p` com 0700), gravado pelo guest agent,
  para o Ansible usar no onboarding. O JSON tem limite de 60 KiB e não leva segredos. O `lease.until` gravado é
  o do momento do claim (uma renovação depois não o atualiza). Só valores escalares de `guest_context` entram,
  e dois caminhos com o mesmo último segmento (a chave no JSON) invalidam o perfil.
- **Logs:** JSON por etapa (`component: queue-worker`), sem segredos. Pedidos adiados aparecem como
  `job_deferred`. Na fase `ready`, `ready_pending` (com `reason`: `marker_unreadable` ou `marker_mismatch`)
  quando a marca ainda não confere, e `ready_notified` quando o `report.ready` foi aceito.
- **Rede:** o container precisa alcançar os DNS de `unique_check.dns`.
- **Wildcard:** não use `public_hosts` sob um domínio com DNS wildcard (ex.: `*.marcelomatos.dev` tem um CNAME
  wildcard), porque todo nome resolveria e daria conflito.
- **Fail-fast:** `QUEUE_PROFILE_FILE` apontando para um arquivo inexistente aborta o boot, assim como `vm.tag`
  igual a uma tag oculta. Perfil com `enabled` diferente de `true` só registra uma linha dizendo que o worker
  está desligado.
- **Checagem no Proxmox antes de iniciar:** o worker confere que `vm.template_id` é um template ofertável e que
  o plano fixo existe nele (com plano vindo do pedido, cada item de `vm.allowed_plans`). Com o Proxmox fora
  (inclusive falha ao ler a config do template), o painel sobe normalmente e o worker loga `worker de fila
  aguardando Proxmox: …` e tenta de novo com o backoff (`poll_interval_s` dobrando até `backoff_max_s`). Se o
  Proxmox responde e a checagem falha, o worker loga o erro uma vez e não inicia (o painel segue no ar);
  corrija o perfil e reinicie.
- **Desligamento:** em `SIGTERM`/`SIGINT` o worker termina o job em andamento (nunca corta um clone) e só
  então o servidor fecha.

Exemplo: [`docs/queue-profiles/neurama-hub.example.yaml`](docs/queue-profiles/neurama-hub.example.yaml)
(segredos só como `${env:QUEUE_URL}` e `${env:QUEUE_TOKEN}`).

### Chaves do perfil

| Chave | Default | Descrição |
|---|---|---|
| `enabled` | `false` | Liga o worker |
| `poll_interval_s` | `30` | Intervalo entre perguntas à fila |
| `backoff_max_s` | `600` | Teto do backoff em caso de erro |
| `http.url` | — | Endpoint da fila |
| `http.headers` | `{}` | Cabeçalhos de todas as requisições (autenticação, via `${env:NOME}`) |
| `http.timeout_s` | `30` | Timeout por requisição |
| `claim.method` / `claim.body` | `POST` / — | Requisição que pede e reserva um item |
| `claim.empty_when` | — | `caminho == valor`: quando verdadeiro, a fila está vazia |
| `claim.map` | — | `campo do Job: caminho na resposta`. `id` e `client` são obrigatórios |
| `claim.accept_when` | — | `caminho: valor` (todos precisam bater). Item que bate vai para a fase `create`. Item que não bate nem aqui nem em `ready_when` é recusado (`not_accepted`) |
| `claim.ready_when` | `{}` | Mesmo formato de `accept_when`. Item que bate vai para a fase `ready`. Vazio = fase desligada |
| `report.cloning` / `report.created` / `report.failed` / `report.renew` | — | Requisições opcionais, com `method`, `body` (templates `{{…}}`) e `url` (default `http.url`). `cloning` sai antes de pedir um clone novo (não na retentativa). Todo report tem `{{event.id}}`, um UUID novo por aviso (exceto `ready`, ver abaixo) |
| `report.ready` | — | Requisição da fase `ready`, no mesmo formato. Obrigatória quando `claim.ready_when` está definido. Aqui `{{event.id}}` é fixo por job (UUID v5 de `<jobId>:ambiente_ok`) |
| `vm.template_id` | — | Template a clonar |
| `vm.plan` | — | Plano do template: fixo (`padrao`) ou do pedido (`"{{job.attrs.result.plan}}"`) |
| `vm.allowed_plans` | `[]` | Planos aceitos. Obrigatório quando `vm.plan` tem `{{…}}`. Se preenchido, vale também para o plano fixo |
| `vm.tag` | `fila` | Tag extra na VM, somada à tag de cliente do o4p |
| `vm.name` | `{{job.client}}` | Template do nome da VM |
| `vm.name_pattern` | `^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$` | Formato aceito (rótulo DNS de até 32 caracteres) |
| `vm.reserved_names` | `[]` | Nomes proibidos |
| `vm.guest_agent_timeout_s` | `300` | Espera máxima pelo guest agent antes de gravar o contexto |
| `vm.clone_timeout_s` | `900` | Espera máxima pelo clone do template antes de configurar a VM |
| `vm.ready_marker` | `/etc/o4p/ready` | Caminho absoluto da marca que o Ansible grava com o id do job no fim do onboarding (lida na fase `ready`) |
| `vm.unique_check.dns` | `[]` | Pares `{server, suffix}`: resolve `<nome>.<suffix>` naquele servidor |
| `vm.unique_check.public_hosts` | `[]` | Templates de nomes públicos que não podem existir. Não usar sob DNS wildcard |
| `guest_context` | `[]` | Caminhos de `attrs` copiados para `/etc/o4p/job.json` |

### Arquitetura do worker

```mermaid
flowchart LR
    Q["Fila HTTP externa<br/>claim · report"]
    subgraph app ["Container orquestrator4proxmox"]
        prof["Perfil YAML<br/>QUEUE_PROFILE_FILE"]
        w["Worker de fila<br/>polling"]
        uniq["Checagem de unicidade"]
        vs["VmService / ProxmoxClient"]
        prof --> w
        w --> uniq
        w --> vs
    end
    dns["DNS internos e publico"]
    pve["API Proxmox"]
    vm["VM do job<br/>/etc/o4p/job.json<br/>/etc/o4p/ready"]
    ans["Ansible<br/>onboarding"]

    w -->|"HTTPS + token<br/>claim e reports"| Q
    uniq -->|"DNS"| dns
    vs -->|"HTTPS API token"| pve
    vs -->|"guest agent: grava job.json"| vm
    vs -->|"guest agent: le a marca ready"| vm
    ans -->|"grava o id do job em /etc/o4p/ready"| vm
```

### Fluxo do worker

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker
    participant Q as Fila HTTP
    participant D as DNS
    participant P as Proxmox
    participant V as VM
    loop a cada poll_interval_s
        W->>Q: claim
        Q-->>W: pedido ou fila vazia
    end
    W->>W: map, accept_when ou ready_when e valida o nome
    alt fase ready
        W->>P: acha a VM do job pelo nome e pela marca o4p-job
        alt nenhuma ou mais de uma VM, template, nao qemu ou marca de outro job
            W->>Q: report failed vm_missing
        else Proxmox sem resposta
            W->>W: adia, sem report, o lease vence
        else VM do job
            W->>V: le /etc/o4p/ready pelo guest agent
            alt conteudo igual ao id do job
                W->>Q: report ready com event.id fixo por job
            else marca ausente, ilegivel ou diferente
                W->>W: ready_pending, adia sem report
            end
        end
    else fase create
        W->>P: busca o nome no cluster
        W->>D: resolve o nome nos sufixos e hosts publicos
        alt falha de validacao, conflito, Proxmox ou contexto
            W->>Q: report failed
        else DNS ou Proxmox sem resposta, ou VM do job em clone
            W->>W: adia, sem report, o lease vence
        else nome livre ou retentativa do mesmo job
            opt nome livre
                W->>Q: report cloning
                W->>P: clone do template com Notes o4p-job
            end
            W->>P: tags, plano, Notes e disco
            W->>P: garante a VM ligada
            W->>V: grava /etc/o4p/job.json pelo guest agent
            W->>Q: report created
        end
    end
    alt created ou ready confirmado
        W->>Q: claim de novo, sem esperar
    else failed, adiado ou fila vazia
        W->>W: espera poll_interval_s
    end
```

## Uso (Docker)

```bash
docker run -d -p 8080:8080 --env-file .env \
  ghcr.io/marcelofmatos/orquestrator4proxmox:latest
```

A imagem serve a SPA e a API na mesma porta (`8080`). Para produção, coloque atrás de um
proxy TLS (Traefik/Caddy/Nginx) e ligue-a às redes do Proxmox/LDAP conforme seu ambiente.

## Desenvolvimento

```bash
# Backend (Fastify + TS)
cd backend && npm install && npm test        # 48 testes (Vitest)
npm run dev                                   # http://localhost:8080

# Frontend (React + Vite)
cd frontend && npm install && npm test
npm run dev                                   # http://localhost:5173 (proxy /api -> :8080)
```

Testes com **Vitest**; o backend cobre a fronteira de visibilidade por tag, a autenticação
LDAP (injection/bypass/disclosure), o cliente Proxmox e as rotas. `tsc --noEmit` limpo nos
dois pacotes.

## Imagem e versionamento

Imagens publicadas em **GHCR** (`ghcr.io/marcelofmatos/orquestrator4proxmox`) pelo workflow
**Release and build** (`.github/workflows/release-and-build.yml`), versionadas em SemVer
(`x.y.z`, `x.y`, `x`, `latest`). Para rollback, aponte a tag da imagem para uma versão anterior.

## Segurança

- Fronteira de isolamento revalidada no servidor em toda operação de VM (um operador nunca
  alcança VMs de gestão, nem por vmid direto ou por UPID de tarefa).
- Filtros LDAP com escaping (RFC 4515); senha vazia rejeitada (evita unauthenticated bind);
  erros internos não vazam ao cliente; autentica antes de autorizar.
- Entrada validada com `zod` (nome de VM, IP/CIDR do cloud-init) para evitar injeção.
- Container roda como usuário não-root.

## Licença

MIT.
