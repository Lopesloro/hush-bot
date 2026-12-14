# Hush Bot

## Estado em 11/12/2026

Arquitetura proposta, aguardando aprovação do Gabriel para alteração do código. Este projeto é o repositório `/Users/lopes/hush-bot`. A checagem TypeScript passou e os quatro testes existentes passaram. Eles cobrem a curva, sem validar devolução ou transações em rede.

## Relatório e checklist

- [x] Confirmar o inventário local. O SQLite contém zero carteiras e zero transações registradas. O workspace não tem `.env` nem `wallets.json`, e o processo de diagnóstico não recebeu `MASTER_KEY` nem `MINT`.
- [x] Identificar a falha de origem. O financiamento e a operação usam as chaves de `wallets.json`. A devolução consulta apenas `bot.db`.
- [x] Identificar a falha na devolução. O script desconta a taxa base e ignora a taxa de prioridade configurada no envio. Também descarta erros e imprime uma mensagem de recolhimento mesmo após certas falhas.
- [ ] Configurar a Phantom como master de recebimento pelo endereço público Solana em `MASTER_ADDRESS`. Mostrar a rede e o destino no modo de revisão. Tratar a carteira de abastecimento como uma conta operacional separada, com depósito inicial autorizado na Phantom pelo Gabriel. Devolver também o saldo dessa conta ao encerrar. Recebimentos externos que já devam cair na master usam o endereço Phantom diretamente.
- [ ] Criar e persistir as carteiras operacionais no SQLite antes de qualquer financiamento. Importar as chaves legadas de `wallets.json`, quando existir, em uma transação idempotente, preservando o arquivo e os endereços. Gravar chave privada Base58 sem criptografia, endereço público, papel e data de criação. Fornecer uma listagem pública e uma exportação local individual sob comando explícito para eventual importação na Phantom. A senha do aplicativo Phantom e a frase de recuperação da master ficam sob controle do Gabriel.
- [ ] Na conclusão ou parada normal, aguardar operações pendentes e enviar o SOL disponível diretamente à master. Estimar a taxa da mensagem exata, usar taxa de prioridade zero como padrão e registrar assinatura, valor, taxa e status. Consultar o resultado da rede e o saldo remanescente. Em interrupção abrupta ou falha, permitir uma sessão de recuperação com nova leitura dos saldos e confirmação de assinaturas pendentes antes de reenviar.
- [ ] Entregar o saldo de HUSH remanescente como token para a conta associada da master, sem converter automaticamente em SOL. Verificar o programa do mint, o saldo recebido e a possibilidade de recuperar o depósito das contas de token que puderem ser fechadas. Informar separadamente taxas do mint, eventual depósito de criação de conta, saldo insuficiente e ativos fora do escopo.
- [ ] Testar com chaves descartáveis. Cobrir importação repetida, criação persistida, destino incorreto, taxa real, envio de SOL e do token, falha on-chain, repetição e interrupção. Usar simulação e, se disponível, rede de testes. Documentar o procedimento de conexão, recuperação e conferência das assinaturas.

## Decisões da proposta

Solana cobra taxa de rede para movimentar ativos. O desenho evita comissão própria e expõe a taxa e o valor líquido por transferência. Contas SPL podem exigir depósito para criação, e alguns mints cobram taxa de transferência. Uma chave privada legível neste SQLite permite que qualquer pessoa com acesso ao arquivo, ao WAL ou a uma cópia assine pela respectiva carteira operacional.

## Handoff

Arquitetura e diagnóstico registrados em 11/12/2026. Próxima etapa: implementação por Codex após aprovação explícita do Gabriel, seguida da validação conforme o fluxo de aprovação do cofre.
