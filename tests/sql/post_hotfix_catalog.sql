WITH entries AS (
  SELECT 'relation' kind, c.relname::text key, jsonb_build_array(c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.reloptions,
    (SELECT jsonb_agg(x::text ORDER BY x::text) FROM unnest(c.relacl) x),
    CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, false) END) value
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','S','f')
  UNION ALL
  SELECT 'column', c.relname::text || '.' || a.attname, jsonb_build_array(a.attnum, format_type(a.atttypid,a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
    pg_get_expr(d.adbin,d.adrelid), a.attacl::text)
  FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
  WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','S','f') AND a.attnum>0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', c.relname::text || '.' || k.conname, jsonb_build_array(pg_get_constraintdef(k.oid),k.convalidated)
  FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace='public'::regnamespace
  UNION ALL
  SELECT 'index', c.relname, jsonb_build_array(pg_get_indexdef(c.oid),i.indisvalid)
  FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid WHERE c.relnamespace='public'::regnamespace
  UNION ALL
  SELECT 'trigger', c.relname::text || '.' || t.tgname, jsonb_build_array(pg_get_triggerdef(t.oid),t.tgenabled)
  FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal
  UNION ALL
  SELECT 'policy', tablename || '.' || policyname, to_jsonb(p) FROM pg_policies p WHERE schemaname='public'
  UNION ALL
  SELECT 'routine', p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')',
    jsonb_build_array(pg_get_userbyid(p.proowner), p.prokind, p.prosecdef, p.proconfig,
      (SELECT jsonb_agg(x::text ORDER BY x::text) FROM unnest(p.proacl) x),
      CASE WHEN p.prokind <> 'a' THEN replace(pg_get_functiondef(p.oid),chr(13),'') END)
  FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
  UNION ALL
  SELECT 'default', defaclobjtype::text || ':' || CASE WHEN defaclnamespace=0 THEN 'global' ELSE 'public' END,
    (SELECT jsonb_agg(x::text ORDER BY x::text) FROM unnest(defaclacl) x)
  FROM pg_default_acl WHERE defaclrole='postgres'::regrole AND defaclnamespace IN (0,'public'::regnamespace)
)
SELECT kind, md5(jsonb_agg(jsonb_build_array(key,value) ORDER BY key COLLATE "C")::text) AS fingerprint
FROM entries GROUP BY kind ORDER BY kind;
