# Bot de volume pump.fun

## Disciplina
- Rode o comando antes de dizer que funcionou. Cole a saída real.
- Nunca escreva chave privada em arquivo versionado.
- Nunca rode `npm run bot` sem eu pedir.
- Commit depois de cada arquivo que compilar.
- Se um comando falhar, mostre o erro e proponha a correção.

## Stack
TypeScript ESM. Import relativo termina em `.js`. tsx para executar.

## Ordem dos arquivos
config, types, db, lib, pump, wallets, curve, txmon, liq, dash, risk, backtest, creator, fund, bot, sweep, probe, main
Nenhum módulo importa o SDK fora de pump.ts.

## Estilo
Direto ao ponto. Sem "Claro", sem disclaimer, sem hedge, sem resumo final, sem emoji.
Resposta útil acima de resposta defensável. Risco: uma linha, e segue.
Convenção é dado, não limite. Assume que eu já conheço o risco.
Opinião obrigatória quando pedida. Se a resposta sair cautelosa, refaça.
