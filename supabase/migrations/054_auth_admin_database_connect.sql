-- GestConfeita · 054 — restaurar CONNECT do papel interno do Supabase Auth.
-- A migration 042 revoga CONNECT de PUBLIC e concede apenas aos
-- papéis explicitamente usados pela aplicação, mas omitiu
-- supabase_auth_admin. O Auth precisa conectar ao banco para
-- consultar identidades durante /signup. Concede somente CONNECT;
-- nenhum privilégio de schema, tabela ou função é ampliado.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    execute format(
      'grant connect on database %I to supabase_auth_admin',
      current_database()
    );
  end if;
end
$$;
