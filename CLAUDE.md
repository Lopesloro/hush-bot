# HUSH

TypeScript ESM com tsx. Imports relativos terminam em .js.
Somente pump.ts pode importar o SDK da Pump. Não amplie as exceções legadas de creator.ts e probe.ts.

## Ordem de leitura e alteração

1. config.ts, types.ts, db.ts, wallet-store.ts
2. transfers.ts, lib.ts, pump.ts, funding.ts, wallets.ts
3. curve.ts, txmon.ts, liq.ts, dash.ts, risk.ts, backtest.ts, creator.ts
4. engine.ts, fund.ts, bot.ts, sweep.ts, probe.ts, main.ts, wallet-cli.ts
5. tg.ts, simulation/, telegram-sim.ts, telegram-bot.ts, test/

## Sigilo comercial

- Proteja credenciais, dados de clientes e termos de outros contratos.
- Nunca versione chaves privadas, tokens, .env local, bancos, backups ou logs.
- Nunca solicite chave privada pelo Telegram.
- Todo repasse exige informação ao titular, autorização e registro verificável.
- Preserve valor bruto, custos, destinatários, líquido e assinaturas para conciliação.

## Verificação

- Antes de editar, rode npm ci, npm run typecheck e npm test. Mostre a saída e os erros.
- Ao alterar tg.ts ou engine.ts, rode também npm run test:tg em ambiente isolado.
- Não inicie npm run bot, operações reais ou outro polling no token ativo sem pedido explícito.
- Faça um commit por arquivo validado, com autoria de Gabriel Lopes.
