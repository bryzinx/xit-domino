# XIT DOMINÓ

Assistente estratégico de dominó com câmera e cálculo matemático.
Desenvolvido por **Bryan**.

**Site:** https://bryzinx.github.io/xit-domino/

- Sem cadastro e sem servidor: tudo roda no aparelho.
- Nenhuma imagem é enviada a servidores; a câmera é analisada localmente.
- Estatísticas e partida em andamento ficam salvas no navegador.

## Como usar no celular

1. Abra o site no Chrome (a câmera só funciona em HTTPS).
2. Toque em **COMEÇAR PARTIDA** e responda as 7 perguntas (ou escolha uma regra pronta).
3. Toque em **LIGAR CÂMERA** e permita o acesso. Apoie o celular num suporte,
   olhando a mesa de cima ou de frente, com boa luz e sem reflexo.
4. Em **Calibrar**, arraste para marcar **MINHA MÃO** e **MESA** e use
   "Calibrar peças automaticamente" com as peças visíveis. Salve.
5. Use **Usar peças reconhecidas** (ou adicione manualmente), escolha quem
   começa e toque em **INICIAR PARTIDA**.
6. O app sugere a melhor jogada. Jogadas vistas pela câmera são aplicadas
   sozinhas quando estáveis; tudo pode ser corrigido ou registrado
   manualmente, e há **Desfazer**.
7. Menu do Chrome → "Adicionar à tela inicial" para abrir como aplicativo.

## Limitações (honestas)

- A câmera só vê peças viradas para cima e visíveis. Peças escondidas de
  outros jogadores nunca são "adivinhadas": o app só conta quantas cada um tem.
- Peças encostadas umas nas outras podem não ser separadas: deixe um pequeno
  vão ou registre manualmente.
- Peças pequenas na imagem, reflexo e pouca luz derrubam a confiança: nesses
  casos o app pede confirmação em vez de inventar números.
- Um segundo aparelho não pode ser ligado ao vivo sem servidor. Alternativa:
  tire foto com o outro aparelho e use **Importar foto**. Câmera externa USB
  aparece em **Trocar câmera**.
- O motor estratégico estima as melhores chances; não garante vitória.
- A precisão do reconhecimento depende das suas peças e da sua luz: confira
  em uso e corrija pelo botão **Corrigir reconhecimento** quando precisar.

## Estrutura

Site estático, sem build:

```
index.html
xit-domino.css
xit-domino.js                 aplicativo principal (orquestrador)
xit-domino-engine.js          regras do jogo
xit-domino-strategy.js        melhor jogada (probabilidade)
xit-domino-stats.js           estatísticas locais
xit-domino-cheat-detector.js  monitor de irregularidades
xit-domino-camera.js          acesso à câmera
xit-domino-vision.js          detecção de peças e contagem de pontos
xit-domino-recognition.js     rastreio e estabilização das leituras
xit-domino-ui.js              componentes de interface
assets/                       ícone e manifesto
tests/                        testes automáticos (Node 18+)
```

## Testes

```bash
node tests/xit-domino-tests.mjs
```

## Publicar no GitHub Pages

1. Crie um repositório público chamado `xit-domino`.
2. Envie todos os arquivos desta pasta (mantendo a pasta `assets/`).
3. Em **Settings → Pages**: Source = "Deploy from a branch", Branch = `main`,
   pasta `/ (root)`. Salve.
4. Em 1 a 2 minutos o site abre em https://bryzinx.github.io/xit-domino/
