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
