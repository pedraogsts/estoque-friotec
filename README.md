# Controle de Estoque de Peças — Metalfrio / Friotec

App web para controle de estoque de peças, compartilhado entre computadores e celulares.

- **App:** https://pedraogsts.github.io/estoque-friotec/
- **Banco:** Supabase (PostgreSQL, Auth, Realtime e Row Level Security)
- **Tecnologia:** HTML, CSS e JavaScript puros, sem build

## Perfis

- **Administrador:** gerencia peças, pessoas, configurações, usuários e backup; edita e exclui qualquer registro.
- **Usuário:** registra entradas e saídas e edita/exclui apenas os próprios lançamentos.

As contas são criadas pelo administrador no painel do Supabase; não há cadastro público. A chave em `supabase-config.js` é a publishable key (pública), protegida por RLS.
