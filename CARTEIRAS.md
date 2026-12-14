# Carteiras e devolução

A Phantom recebe pelo endereço público Solana. O SQLite guarda esse endereço, as chaves operacionais, a identificação de cada carteira e o histórico de transferências. O abastecimento sai de uma carteira operacional própria. A Phantom autoriza manualmente o depósito inicial nessa carteira.

Antes do primeiro envio, o bot valida a rede. Na saída, espera as operações em andamento, devolve os tokens do mint configurado quando transferíveis, fecha as contas elegíveis e devolve o SOL disponível. A taxa vem da mensagem de transação. O SQLite guarda a transação assinada antes do envio para que a recuperação possa consultar ou reenviar a mesma assinatura. Uma transação finalizada com erro ou um ativo pendente não conta como devolvido.

## Carteiras criadas

- Master Phantom, destino dos retornos — `AdRGkXKzT4XKtwj2e7njg26PuNNgmkQDEk2bMtEtw4Aj`
- Carteira de abastecimento, destino do depósito inicial — `891cihuEyx1Hedi7mNbYuuAB4HPYJKHQSckbh1D2oPUh`
- 40 carteiras operacionais e uma de abastecimento em `bot.db`. O banco contém as chaves operacionais em Base58 sem criptografia. Proteja o próprio banco e qualquer cópia ou arquivo SQLite associado como protegeria as chaves.
- O saldo das duas carteiras públicas era zero na leitura finalizada. Nenhuma transação real foi enviada. O contrato do token, `MINT`, ainda precisa ser configurado para operar e recolher HUSH.

## Comandos

| Comando | Ação |
| --- | --- |
| `npm run wallets -- list` | Exibe os endereços públicos e as funções |
| `npm run wallets -- export ENDEREÇO` | Mostra a chave individual só em um terminal local para importação na Phantom |
| `npm run fund` | Consulta os saldos e estima o abastecimento sem transferir |
| `npm run fund -- --live` | Completa os saldos operacionais até o alvo e preserva a reserva inicial |
| `npm run dry` | Executa o fluxo de negociação sem enviar transações |
| `npm run bot` | Opera com transações reais e tenta a devolução ao encerrar |
| `npm run sweep` | Lista o destino e o total de carteiras sem transferir |
| `npm run sweep -- --live` | Recolhe os saldos e reconcilia as assinaturas pendentes |

A cotação inicial retornou 1,4 SOL de capital para as 40 carteiras, 0,00004 SOL de taxa de abastecimento e 0,05 SOL de reserva, totalizando 1,45004 SOL antes de custos de negociação e devolução. Rode a cotação novamente se os saldos mudarem. A taxa de rede existe mesmo com taxa de prioridade zero. Um endereço vazio pode precisar receber o mínimo de saldo exigido pela rede para ser criado. Tokens com taxa própria ou que não sejam do mint configurado aparecem como pendência. A reserva de abastecimento fica disponível para resolver pendências e é recolhida por último.

## Checklist verificado

- [x] A master validou como endereço público Solana e ficou registrada no SQLite.
- [x] As 41 carteiras operacionais e suas chaves ficaram registradas em `bot.db`.
- [x] A leitura de rede confirmou saldo zero para a master e para o abastecimento. A cotação de abastecimento consultou a rede, sem transmitir.
- [x] Os testes simularam taxa cotada, destino, assinatura, retorno de token, remoção da conta antiga, resposta de envio perdida, falha finalizada e importação idempotente.
- [ ] Configurar `MINT` com o endereço do contrato do HUSH.
- [ ] Validar a devolução com fundos em ambiente de testes ou com uma transferência pequena autorizada pelo Gabriel. O saldo real permanece sem movimentação.
