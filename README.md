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
