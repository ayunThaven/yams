BEGIN;

CREATE TABLE public.announcements (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120 AND btrim(title) <> ''),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000 AND btrim(body) <> ''),
  type text NOT NULL CHECK (type IN ('UPDATE', 'MAINTENANCE', 'INFORMATION')),
  audience text NOT NULL CHECK (audience IN ('ALL', 'ACCOUNTS', 'GUESTS')),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  expires_at timestamptz,
  CHECK ((status = 'DRAFT') = (published_at IS NULL)),
  CHECK (published_at IS NULL OR (published_at >= created_at AND published_at <= updated_at)),
  CHECK (expires_at IS NULL OR (isfinite(expires_at) AND (published_at IS NULL OR expires_at > published_at)))
);

CREATE INDEX announcements_published_idx ON public.announcements (published_at DESC, id DESC) WHERE status = 'PUBLISHED';

CREATE TABLE public.announcement_reads (
  account_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  announcement_id uuid NOT NULL REFERENCES public.announcements(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, announcement_id)
);
CREATE INDEX announcement_reads_announcement_idx ON public.announcement_reads (announcement_id);

ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.announcement_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.announcements, public.announcement_reads FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT(title,body,type,audience,expires_at), DELETE,
  UPDATE(title,body,type,audience,status,updated_at,published_at,expires_at) ON public.announcements TO service_role;
-- PostgREST 12 builds a whole-row null check for the empty embedded resource.
GRANT SELECT, INSERT(account_id,announcement_id) ON public.announcement_reads TO service_role;

CREATE TRIGGER operation_guard BEFORE INSERT OR UPDATE OR DELETE ON public.announcements
  FOR EACH ROW EXECUTE FUNCTION public.guard_game_operation();
CREATE TRIGGER operation_guard BEFORE INSERT ON public.announcement_reads
  FOR EACH ROW EXECUTE FUNCTION public.guard_game_operation();

CREATE FUNCTION public.mutate_announcement(
  p_actor uuid, p_action text, p_id uuid, p_expected_at timestamptz, p_fields jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_before public.announcements%ROWTYPE;
  v_after public.announcements%ROWTYPE;
  v_changed timestamptz;
BEGIN
  PERFORM 1 FROM public.backoffice_users WHERE id = p_actor AND role = 'admin' AND disabled_at IS NULL AND totp_enabled FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Accès refusé.' USING ERRCODE = 'PT403'; END IF;
  IF p_action IS NULL OR p_action NOT IN ('create', 'edit', 'publish', 'archive', 'delete')
    OR (p_action IN ('create', 'edit')) IS DISTINCT FROM (jsonb_typeof(p_fields) IS NOT DISTINCT FROM 'object')
  THEN RAISE EXCEPTION 'Commande invalide.' USING ERRCODE = 'PT400'; END IF;

  IF p_action = 'create' THEN
    INSERT INTO public.announcements(title,body,type,audience,expires_at)
      VALUES (p_fields->>'title', p_fields->>'body', p_fields->>'type', p_fields->>'audience',
        (p_fields->>'expires_at')::timestamptz)
      RETURNING * INTO v_after;
  ELSE
    SELECT * INTO v_before FROM public.announcements WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Annonce introuvable.' USING ERRCODE = 'PT404'; END IF;
    IF v_before.updated_at IS DISTINCT FROM p_expected_at THEN
      RAISE EXCEPTION 'L’annonce a changé. Rechargez la liste.' USING ERRCODE = 'PT409';
    END IF;
    v_changed := greatest(clock_timestamp(), v_before.updated_at + interval '1 microsecond');

    IF p_action = 'edit' AND v_before.status IN ('DRAFT', 'PUBLISHED') THEN
      UPDATE public.announcements SET title = p_fields->>'title', body = p_fields->>'body', type = p_fields->>'type',
        audience = p_fields->>'audience', expires_at = (p_fields->>'expires_at')::timestamptz, updated_at = v_changed
        WHERE id = p_id RETURNING * INTO v_after;
    ELSIF p_action = 'publish' AND v_before.status = 'DRAFT' THEN
      IF v_before.expires_at <= v_changed THEN
        RAISE EXCEPTION 'Choisissez une expiration future avant de publier.' USING ERRCODE = 'PT409';
      END IF;
      UPDATE public.announcements SET status = 'PUBLISHED', published_at = v_changed, updated_at = v_changed
        WHERE id = p_id RETURNING * INTO v_after;
    ELSIF p_action = 'archive' AND v_before.status = 'PUBLISHED' THEN
      UPDATE public.announcements SET status = 'ARCHIVED', updated_at = v_changed WHERE id = p_id RETURNING * INTO v_after;
    ELSIF p_action = 'delete' AND v_before.status = 'DRAFT' THEN
      DELETE FROM public.announcements WHERE id = p_id;
    ELSE
      RAISE EXCEPTION 'Action incompatible avec le statut de l’annonce.' USING ERRCODE = 'PT409';
    END IF;
  END IF;

  INSERT INTO public.backoffice_audit_logs(actor_id, action, target_type, target_id, before_data, after_data)
  VALUES (p_actor, 'announcement.' || p_action, 'announcement', coalesce(v_after.id, v_before.id)::text,
    CASE WHEN v_before.id IS NOT NULL THEN to_jsonb(v_before) - 'body' - 'title' END,
    CASE WHEN v_after.id IS NOT NULL THEN to_jsonb(v_after) - 'body' - 'title' END);

  RETURN CASE WHEN v_after.id IS NOT NULL THEN to_jsonb(v_after) ELSE jsonb_build_object('id', v_before.id) END;
END $$;

CREATE FUNCTION public.read_announcement(p_account uuid, p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- One statement admits only an eligible announcement and preserves the first read.
  INSERT INTO public.announcement_reads(account_id, announcement_id)
  SELECT p_account, id FROM public.announcements WHERE id = p_id AND status = 'PUBLISHED'
    AND audience IN ('ALL','ACCOUNTS') AND published_at <= now() AND (expires_at IS NULL OR expires_at > now())
  ON CONFLICT (account_id, announcement_id) DO NOTHING;
  RETURN FOUND OR EXISTS (
    SELECT 1 FROM public.announcement_reads WHERE account_id = p_account AND announcement_id = p_id
  );
END $$;

REVOKE ALL ON FUNCTION public.mutate_announcement(uuid,text,uuid,timestamptz,jsonb), public.read_announcement(uuid,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mutate_announcement(uuid,text,uuid,timestamptz,jsonb), public.read_announcement(uuid,uuid)
  TO service_role;

COMMIT;
