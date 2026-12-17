# Monitor de passagens · Curitiba/São Paulo → Madrid/Barcelona

Roda sozinho no GitHub Actions (grátis em repositório público), confere **todos os dias** do período e manda uma notificação no celular (app **ntfy**) quando algum preço fica abaixo do alvo.

- **Ida:** qualquer dia de 25/09/2027 a 25/10/2027
- **Volta:** de 11 a 15 dias depois da ida
- **Curitiba:** 3x por dia (08:10, 14:10 e 20:10) · **São Paulo:** a cada 2 dias (08:40)
- Cada verificação usa o calendário do Google Flights (SerpApi): 1 busca cobre o período inteiro.
- Toda segunda de manhã chega um resumo com os dias mais baratos, mesmo sem alerta (assim você sabe que está funcionando).

Nenhuma chave fica no código: tudo vai nos **Secrets** do GitHub, que ninguém vê.

## 1. Criar o repositório e enviar os arquivos

1. Em https://github.com/new crie um repositório **público** chamado `monitor-passagens`, **sem** README.
2. Dê dois cliques em **`preparar.bat`** nesta pasta. Ele coloca o arquivo do agendamento no lugar certo (`.github/workflows/monitor.yml`) e envia tudo para o GitHub. Se o Git pedir login, entre com a sua conta.

## 2. Instalar o ntfy no celular

1. Instale o app **ntfy** (Play Store ou App Store). É grátis e não pede cadastro.
2. No app, toque em **+** (Inscrever-se em um tópico) e digite o nome do seu canal secreto (o mesmo que vai no Secret `NTFY_TOPIC`). Deixe o servidor padrão (`ntfy.sh`).
3. Teste sem o GitHub: abra no navegador `https://ntfy.sh/SEU_CANAL/publish?title=Teste&message=Funcionou` (troque `SEU_CANAL`). A notificação deve aparecer no celular.
4. Dica (Android): nas configurações do canal no app, ative **som/vibração** e deixe as notificações de prioridade máxima tocarem mesmo no modo silencioso, se quiser.

O nome do canal funciona como uma senha: quem souber o nome consegue ler as notificações. Por isso ele fica nos Secrets, e não no código.

**Prioridades:** promoção chega como **máxima** (🔥, toca e vibra), preço bom como **alta**, resumo e erros como normais. Tocar na notificação abre o Google Flights na data do alerta.

## 3. Cadastrar os Secrets

No repositório: **Settings → Secrets and variables → Actions → New repository secret**.

| Nome | Valor |
|---|---|
| `SERPAPI_KEY` | sua API key da SerpApi |
| `NTFY_TOPIC` | o nome do seu canal no ntfy |

Opcionais (mandam também por outros canais, se um dia funcionarem para você): `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_ID` + `WHATSAPP_TO` (API oficial da Meta), `CALLMEBOT_PHONE` + `CALLMEBOT_APIKEY`, `TELEGRAM_TOKEN` + `TELEGRAM_CHAT_ID`.

## 4. Testar

**Actions → Monitor de passagens → Run workflow**:

1. `teste-mensagem` → deve chegar uma notificação no celular (não gasta busca). Se der erro, o motivo aparece no log da execução.
2. `curitiba` → faz a primeira busca de verdade (2 buscas). O resultado aparece no resumo da execução e, se algo estiver abaixo do alvo, no celular.

Depois disso não precisa fazer mais nada: os horários rodam sozinhos. (O GitHub pode atrasar alguns minutos.)

## Mudar alvos, datas e limites

Tudo em `config.json` (dá para editar pelo próprio site do GitHub):

| Saindo de | Ida: bom / promoção | Volta: bom / promoção | Ida + volta: bom / promoção |
|---|---|---|---|
| Curitiba | R$ 2.400 / R$ 2.000 | R$ 2.300 / R$ 2.000 | R$ 4.300 / R$ 3.800 |
| São Paulo | R$ 1.800 / R$ 1.500 | R$ 1.800 / R$ 1.500 | R$ 3.300 / R$ 2.900 |

- Um dia só é avisado de novo se o preço cair mais **R$ 100** (`realertar_se_cair`).
- `limite_buscas_mes`: trava de segurança (240). Se chegar nele, o monitor para e avisa no celular.

## Quantas buscas gasta

O monitor tenta buscar Madrid e Barcelona juntas (1 busca para a ida e 1 para a volta). Se a SerpApi não aceitar, ele passa sozinho para o **modo econômico**: só Curitiba, 2x por dia, uma cidade por vez.

| | Normal (juntas) | Modo econômico (separadas) |
|---|---|---|
| Curitiba | 3x/dia · 6 buscas | 2x/dia (manhã e noite) · 8 buscas |
| São Paulo | a cada 2 dias · 2 buscas | desligado |
| **Mês (30 dias)** | **~210** | **~240** |

No modo econômico fica no limite do plano grátis: em meses de 31 dias o controle de ritmo pula 1 ou 2 execuções no fim do mês para não estourar.

Travas de segurança: no máximo `limite_buscas_mes` (240) por mês, um ritmo que não deixa gastar antes da hora e uma checagem do saldo real da SerpApi antes de cada execução. Rodando pelo botão "Run workflow" ele sempre busca (cuidado no modo econômico: sobra pouca margem).

## Arquivos

- `src/monitor.mjs` — busca, compara e decide os alertas
- `src/notify.mjs` — envio pelo ntfy (e, opcionalmente, WhatsApp/Telegram)
- `src/gflights.mjs` — monta os links do Google Flights
- `state/state.json` — histórico e o que já foi avisado (atualizado automaticamente a cada execução)
