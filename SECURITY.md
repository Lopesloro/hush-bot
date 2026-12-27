# Triagem de dependências em 27/12/2026

Node 24.19.0, npm 11.17.0. Reproduza com `npm ci` e `npm audit --json`.
O audit terminou com código 1 antes e depois da atualização compatível do
pump-sdk de 4.3.1 para 4.3.2. Foram 7 altas, 7 moderadas, 0 baixas e 0 críticas.
O npm conta pacotes afetados, inclusive por herança. Express não consta na lista.
Os caminhos abaixo são de dependência. A presença de código vulnerável não
demonstra que uma mensagem ou resposta RPC consiga acioná-lo.

## Altas

| Pacote | Exposição no projeto | Tratamento |
| --- | --- | --- |
| bigint-buffer | [GHSA-3gc7-fjrx-p6mg](https://github.com/advisories/GHSA-3gc7-fjrx-p6mg), falha na conversão nativa toBigIntLE. Dados binários do RPC entram na leitura de contas. | Não aceitar blobs arbitrários. Revisar tamanhos e origem dos dados antes de decodificar. Sem versão corrigida indicada. |
| @solana/buffer-layout-utils | bigint.js usa toBigIntLE após extrair campos de largura definida. Não demonstramos entrada de tamanho arbitrário nesse caminho. | Preservar os limites do layout e testar contas inválidas em isolamento. |
| @solana/spl-token | wallets.ts usa unpackAccount e getMint, que dependem dos layouts anteriores. A leitura de conta externa exige cautela. | Evitar RPC não confiável. A proposta 0.1.8 é incompatível com a API atual. |
| toml | [Alertas do parser](https://github.com/advisories/GHSA-82x6-q7mm-w9cf) incluem consumo excessivo de recursos e [poluição de protótipo](https://github.com/advisories/GHSA-v5mp-jgw5-2x6j). Não há importação de TOML pelo chat. | Não carregar projetos e arquivos TOML de terceiros no processo. |
| @coral-xyz/anchor | dist/cjs/workspace.js lê Anchor.toml local ao acessar workspace. Não encontrei esse acesso no código da aplicação. | Manter diretório de execução privado e sem escrita por terceiros. |
| @pump-fun/agent-payments-sdk | Herda Anchor e SPL. Nenhum import direto da aplicação foi localizado. | Acompanhar versões transitivas do SDK. |
| @pump-fun/pump-sdk | pump.ts utiliza o SDK que traz Anchor, pagamentos e SPL. A leitura de contas é relevante. Uso do parser TOML não demonstrado. | O downgrade sugerido para 1.1.0 altera o contrato. Exigir regressão de compatibilidade antes de migrar. |

## Moderadas

- stream-json e uuid chegam por jayson. Os alertas cobrem processamento de JSON,
  poluição de protótipo e limites de escrita em buffer. Não há uso direto dessas
  APIs pela aplicação. Não tratar todo JSON recebido como exploração comprovada.
- jayson e @solana/web3.js herdam os alertas no cliente RPC. A migração sugerida
  para web3.js 3.2.1 exige revisão das APIs de conexão, assinatura e transações.
- @coral-xyz/borsh, @solana/spl-token-group e @solana/spl-token-metadata herdam
  alertas de web3.js. Atualizar o conjunto em branch isolada.

## Critérios de revisão

Não executar npm audit fix --force no ambiente do operador. Repetir a auditoria
a cada mudança do lockfile e conferir os caminhos com npm explain. Exigir
typecheck, testes e simulação antes de promover uma versão. Os 14 alertas
continuam abertos. Testes de negócio não comprovam correção de segurança.

O painel Express em dash.ts não exige autenticação. Mantenha-o restrito à
máquina local. Não publique o banco, logs, backups, tokens ou chaves em issues.
