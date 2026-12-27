# Caminho do SOL

Estado observado em 26/12/2026. A seta indica movimento de fundos.

    Depósito externo → master (também fornece o capital operacional)
                         ↓ abastecimento
                   carteiras operacionais
                         ↓ compra → token → venda
                   SOL nas operacionais
                         ↓ varredura
                   master (destino único)

A separação pretendida é depósito → float → operacionais → venda → varredura → destino.
Hoje fundingAddress aponta para requireMasterAddress. A carteira funding criada por
wallet-cli.ts pode pagar custos do recolhimento via wallets.ts. Ela não substitui
a master em runFunding. Não deposite nela com base apenas no nome.

Não existe segunda saída comercial implementada. Qualquer divisão autorizada
ocorreria na varredura, antes da assinatura. A prévia e o recibo devem identificar
cada destinatário, valor, custo de rede e assinatura. Os dois caminhos de saque
precisam reconciliar a soma com a redução do saldo de origem.

| Arquivo | Ação | Quem assina |
| --- | --- | --- |
| fund.ts, tg.ts | Pedem abastecimento ao engine | Delegam à master |
| engine.ts, funding.ts | Distribuem SOL | Master no fluxo atual |
| tg.ts, engine.ts, bot.ts | Pedem ordens | Delegam à operacional de cada ordem |
| pump.ts, lib.ts | Montam e encaminham compra e venda | Operacional |
| creator.ts | Solicita criação de token | Passa master a send. O mint gerado não é repassado como signatário |
| engine.ts | Sacar no Telegram, fechamento de contas e SOL | Operacional de origem |
| sweep.ts, bot.ts | Chamam sweepAll | Delegam a wallets.ts |
| wallets.ts | Devolve tokens, depósitos de contas e SOL | Origem e, quando distinto, pagador funding |
| transfers.ts | Assina, registra e transmite | Pagador e origem, uma vez se iguais |

## Reconciliação

wallet_transfers guarda a assinatura e os dados da transação. Verifique o estado
na rede antes de repetir um envio incerto. Não copie o banco para o chat.
A guarda por PID em db.ts cobre operações de carteira. Ela não protege o polling.

## Interfaces

tg.ts recebe texto e callbacks. O processo exige token, usuário e chat.
telegram-bot.ts usa um mercado simulado e pareamento independente.
A demo de terminal usa test/tg-demo.ts com banco temporário, chaves descartáveis,
cadeia simulada e transporte local. Sem polling, o terminal encaminha cada linha
para processUpdate e aguarda o fim do trabalho antes da próxima linha.

## Decisão de 27/12/2026 sobre terminal e serviço

| Opção | SQLite e lockWalletOperations | Telegram |
| --- | --- | --- |
| CLI híbrida com socket para comandos e acesso direto ao banco | Dois processos podem disputar a guarda e observar snapshots diferentes | Risco de um segundo consumidor se a CLI iniciar polling |
| Serviço único com CLI exclusivamente via socket local | Só o serviço abre bot.db e serializa operações | Um consumidor por token, inclusive entre interfaces |

Escolha: serviço único, com socket local para todas as consultas e comandos.
A CLI não importa db.ts nem tenta assumir a guarda por PID em caso de falha.
O serviço deve interromper o polling e sinalizar conflito em caso de 409, inclusive em outra máquina.

O protótipo local-control.ts implementa apenas status em Unix. Use
`node --import tsx local-control.ts serve` e, em outro terminal,
`node --import tsx local-control.ts status`. O socket fica em ~/.hush-control
com diretório 0700 do próprio usuário. O protótipo não abre banco, não consome
updates e não executa ordens. SIGTERM e SIGINT encerram o servidor.
Se o socket sobreviver a uma queda, recuse o início até verificar a instância.
Não remova o socket de um serviço ativo. Windows ainda requer IPC com ACL.

O código legado de tg.ts, wallet-cli.ts e dos scripts de carteira continua
independente. A migração exige centralizar as operações antes de ativar o
serviço real. O protótipo não impede um processo legado de acessar o banco.
