# HUSH — execução de ordens em curva

O HUSH oferece simulação local e controle por mensagens no Telegram.
O simulador permite conferir cotações e posições sem movimentar SOL.
O modo real usa carteiras locais e pode assinar transações.

## Requisitos

- Node.js 24 e npm.
- Terminal na pasta do projeto.
- Ferramentas de compilação e Python se o módulo SQLite precisar de build local.
- Para o chat de teste, use um bot exclusivo criado no BotFather.

## Instalação

```sh
npm ci
npm run typecheck
npm test
```

## Simulação local

```sh
npm run demo
npm run test:tg
```

Na demo, digite `/saldo`, `/abastecer`, `/comprar`, `/vender`, `/sacar`, `confirmar` e `sair`.
O segundo testa o controle por mensagens com Telegram e rede simulados.
Nenhum deles exige token do Telegram ou chave de carteira real.

## Parear o Telegram do simulador

Use uma instalação separada, sem banco de produção.
Crie um arquivo local privado chamado `.env.telegram`.
Defina somente `HUSH_TELEGRAM_TOKEN` com o token do bot de teste.
Mantenha o token fora do histórico do terminal e do Git.

```sh
npm run telegram:bot -- --pair
```

Abra o link privado e toque em Iniciar em até cinco minutos. Não compartilhe o link.
O simulador salva os IDs em `.env.telegram.operator`.
Use `/menu`, `/saldo`, `/comprar` e `/posicoes` no chat.
Para encerrar, pressione Ctrl+C no terminal.
Para retomar o chat pareado, execute `npm run telegram:bot`.
O processo precisa estar ativo para responder.
As posições simuladas reiniciam com o processo.

## Limites

O pareamento do simulador não configura o processo de ordens reais.
Não use o mesmo token em dois processos de polling.
O controle por mensagens aceita comandos de texto e botões.
Arquivos enviados ao chat não são importados.
Nunca envie chaves, banco de dados ou backups pelo Telegram.
Proteja o banco e seus arquivos auxiliares, que podem conter chaves.
Consulte ARQUITETURA.md para identificar origens, destinos e assinantes.

## Serviço real no Mac

O LaunchAgent com.hush.telegram inicia tg.ts com --live no login do usuário.
Confira o caminho do Node no plist ao trocar de versão. O Mac precisa estar
acordado, conectado e com a sessão iniciada. Consulte o PID e o último polling.

```sh
launchctl print gui/$(id -u)/com.hush.telegram
tail -10 tg.log
```

Use /menu no chat privado do operador. Comprar, Vender e Abastecer podem
executar imediatamente. Os botões de ordem expiram dois minutos após a
publicação da mensagem. Sacar exige confirmação. /parar interrompe o trabalho
em curso e não desfaz transações já enviadas. /status consulta as contas
associadas do token. A conferência após a venda inclui contas não associadas.

Para parar o serviço use `launchctl bootout gui/$(id -u)/com.hush.telegram`.
Para retomá-lo use `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.hush.telegram.plist`.
Não rode uma segunda instância com o mesmo token. O arquivo
.hush-telegram-status.json pertence apenas ao simulador.

## Testar pelo terminal sem movimentar SOL

Na pasta do projeto, `npm run verificar` executa a checagem de tipos, a suíte
geral e os cenários do Telegram para SPL clássico e Token-2022. Os testes usam
bancos temporários. `npm run demo` abre o terminal interativo com 3 SOL fictícios.
Para executar o ciclo inteiro de uma vez, use

```sh
printf '/dividir\nconfirmar\n/comprar\n/vender\n/sacar\nconfirmar\nsair\n' | npm run demo
```

A demo não usa o preço real. As taxas simuladas são fixas e não preveem o
resultado financeiro. Na rede real, `npm run diagnostico` consulta a mainnet e
monta instruções sem assinar ou enviar. Esse comando não abre outro polling.
Uma saída diferente de zero pode indicar falta de saldo para divisão, ausência de
token ou falha na consulta. O diagnóstico monta uma venda hipotética com a
cotação de compra e o estado atual da curva. Não verifica a execução on-chain.

## Dividir pelo Telegram

Use /dividir para ver a prévia. Confira a parcela, o total e a reserva. O botão
Confirmar da própria prévia autoriza a transferência por até dois minutos.
Apenas na demo offline é possível confirmar a divisão digitando confirmar.
Depositar SOL não dispara ordens. Abastecer continua enviando o valor fixo por
carteira imediatamente. Não use os dois comandos para o mesmo depósito.

A divisão mantém 0,05 SOL na master mais o resto do arredondamento, desconta as
taxas de distribuição e calcula créditos iguais, independentemente dos saldos
anteriores. A reserva operacional está incluída no crédito. O piso técnico não
garante uma compra viável. Custos, preço e liquidez podem mudar. Se a execução
parar, confira /saldo e use /dividir para conferir os lotes restantes.

Compras e vendas no Telegram usam comandos separados. Cada comando percorre
as carteiras em sequência. Na RPC pública, o bot espaça as leituras. A conferência completa pode levar vários minutos
numa venda. A tolerância configurada a variação de preço começa em 12% e pode
chegar a 22% na compra e 40% na venda total. A curva precisa estar ativa.

## Conferir a compra na RPC

Na pasta do projeto, rode `npm run simular:rpc` para uma carteira ou
`npm run simular:rpc -- 40` para percorrer as 40. Esse comando não inicia o
Telegram. Ele consulta a mainnet e usa simulateTransaction sem assinar. Cada
carteira passa por dois cenários independentes. O primeiro inclui um crédito
simulado da master e uma compra de 0,01 SOL. O segundo inclui também a venda
do token recebido. O provedor recebe endereços públicos e instruções.

A simulação exige saldo na master para o crédito fictício de uma carteira.
O estado da rede permanece intacto. A simulação não reproduz o impacto
acumulado no preço nem o intervalo de confirmação de ordens separadas.

Na compra e na venda reais, o bot registra a assinatura e espera o aceite da
RPC antes de enviar a ordem da carteira seguinte. Várias ordens podem estar
aguardando finalização ao mesmo tempo. A ordem de execução na rede pode variar.
O bot confere as assinaturas em lote e exclui falhas e pendências do total de
sucessos. Parar interrompe novos envios, sem cancelar ordens já transmitidas.

A meta é até dois segundos entre os inícios de envios aceitos. O relatório
indica o maior intervalo e quantos passaram da meta. O tempo do simulador é
a duração de dois cenários por carteira. Ele não mede confirmação real. Uma falha temporária de leitura permite até duas novas
tentativas. O transporte não repete um envio assinado automaticamente.
Só a rejeição explícita de preço no preflight permite recalcular a compra
com tolerância maior. Uma resposta incerta interrompe a fila. Use /status
e confira as assinaturas antes de iniciar nova compra. Um novo comando
/comprar começa do início e pode comprar de novo nas carteiras já atendidas.
