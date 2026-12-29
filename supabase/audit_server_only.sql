-- Metadata only. Check the exposed schema list in Data API settings as well.
BEGIN READ ONLY;
SELECT current_user, current_setting('server_version_num'), current_setting('pgrst.db_schemas',true);
SELECT r.rolname, r.rolbypassrls, r.rolsuper, has_schema_privilege(r.oid,'public','CREATE') AS can_create,
  ARRAY(SELECT parent.rolname FROM pg_roles parent WHERE parent.oid<>r.oid AND pg_has_role(r.oid,parent.oid,'MEMBER')) AS memberships
FROM pg_roles r WHERE rolname IN ('anon','authenticated','service_role');
SELECT defaclrole::regrole,defaclnamespace::regnamespace,defaclobjtype,defaclacl
FROM pg_default_acl WHERE defaclnamespace IN (0,'public'::regnamespace);
SELECT c.oid::regclass, c.relkind, c.relowner::regrole, c.relrowsecurity, c.reloptions,
  r.rolname, c.relacl,
  CASE WHEN c.relkind='S' THEN has_sequence_privilege(r.oid,c.oid,'USAGE,SELECT,UPDATE')
    ELSE has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
      OR (current_setting('server_version_num')::int >= 170000 AND has_table_privilege(r.oid,c.oid,'MAINTAIN'))
  END AS effective_access
FROM pg_class c CROSS JOIN pg_roles r WHERE c.relnamespace='public'::regnamespace
  AND c.relkind IN ('r','p','v','m','S','f') AND r.rolname IN ('anon','authenticated','service_role');
SELECT p.oid::regprocedure, p.proowner::regrole, p.prokind, p.prosecdef, p.proconfig,
  has_function_privilege('anon',p.oid,'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated_exec,
  has_function_privilege('service_role',p.oid,'EXECUTE') AS server_exec
FROM pg_proc p WHERE pronamespace='public'::regnamespace;
SELECT tgrelid::regclass,tgname,tgfoid::regprocedure FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
WHERE NOT t.tgisinternal AND c.relnamespace='public'::regnamespace;
SELECT schemaname,tablename,policyname,roles,cmd FROM pg_policies WHERE schemaname IN ('public','storage');
SELECT pubname,schemaname,tablename FROM pg_publication_tables WHERE schemaname='public';
SELECT extname,extnamespace::regnamespace FROM pg_extension;
SELECT to_regclass('supabase_migrations.schema_migrations') AS migration_history;
COMMIT;
