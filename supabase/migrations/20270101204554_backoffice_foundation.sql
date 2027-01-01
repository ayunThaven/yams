BEGIN;

CREATE TABLE public.backoffice_users (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'operator')),
  totp_secret_encrypted text NOT NULL,
  totp_enabled boolean NOT NULL DEFAULT false,
  last_totp_step bigint CHECK (last_totp_step >= 0),
  session_version integer NOT NULL DEFAULT 1 CHECK (session_version > 0),
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (totp_enabled = (last_totp_step IS NOT NULL))
);

CREATE TABLE public.backoffice_invitations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  email text NOT NULL CHECK (email = lower(email)),
  role text NOT NULL CHECK (role IN ('admin', 'operator')),
  token_hash text NOT NULL UNIQUE,
  invited_by uuid REFERENCES public.backoffice_users(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.backoffice_access_links (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  user_id uuid REFERENCES public.backoffice_users(id),
  invitation_id uuid REFERENCES public.backoffice_invitations(id),
  created_by uuid REFERENCES public.backoffice_users(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (num_nonnulls(user_id, invitation_id) = 1)
);

CREATE TABLE public.backoffice_devices (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  user_id uuid REFERENCES public.backoffice_users(id),
  invitation_id uuid REFERENCES public.backoffice_invitations(id),
  token_hash text NOT NULL UNIQUE,
  label text,
  session_epoch integer NOT NULL DEFAULT 0 CHECK (session_epoch >= 0),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(user_id, invitation_id) >= 1)
);

CREATE TABLE public.backoffice_recovery_codes (
  user_id uuid NOT NULL REFERENCES public.backoffice_users(id),
  code_hash text NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (user_id, code_hash)
);

-- A new password challenge on this device replaces the previous one.
CREATE TABLE public.backoffice_challenges (
  device_id uuid PRIMARY KEY REFERENCES public.backoffice_devices(id),
  id uuid NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES public.backoffice_users(id),
  session_version integer NOT NULL,
  session_epoch integer NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE TABLE public.backoffice_audit_logs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  actor_id uuid REFERENCES public.backoffice_users(id),
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION public.bootstrap_backoffice(p_email text, p_invitation_hash text, p_link_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_id uuid;
  v_expires timestamptz := now() + interval '30 minutes';
BEGIN
  PERFORM pg_advisory_xact_lock(128450078, 1);
  IF EXISTS (SELECT 1 FROM public.backoffice_users)
    OR EXISTS (SELECT 1 FROM public.backoffice_invitations WHERE invited_by IS NULL AND expires_at > now())
  THEN RETURN false; END IF;
  INSERT INTO public.backoffice_invitations(email, role, token_hash, expires_at)
  VALUES (p_email, 'admin', p_invitation_hash, v_expires) RETURNING id INTO v_id;
  INSERT INTO public.backoffice_access_links(invitation_id, token_hash, expires_at)
  VALUES (v_id, p_link_hash, v_expires);
  RETURN true;
END;
$$;

CREATE FUNCTION public.consume_backoffice_access_link(
  p_link_hash text, p_device_hash text, p_label text, p_device_expires_at timestamptz, p_invitation_hash text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link public.backoffice_access_links%ROWTYPE;
  v_id uuid;
BEGIN
  SELECT * INTO v_link FROM public.backoffice_access_links WHERE token_hash = p_link_hash FOR UPDATE;
  IF NOT FOUND OR v_link.used_at IS NOT NULL OR v_link.expires_at <= now() OR p_device_expires_at <= now()
  THEN RETURN NULL; END IF;
  IF v_link.invitation_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.backoffice_invitations WHERE id = v_link.invitation_id
      AND token_hash = p_invitation_hash AND used_at IS NULL AND expires_at > now()
    ) THEN RETURN NULL; END IF;
  ELSIF p_invitation_hash IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public.backoffice_users WHERE id = v_link.user_id AND disabled_at IS NULL AND totp_enabled
  ) THEN RETURN NULL;
  END IF;
  INSERT INTO public.backoffice_devices(user_id, invitation_id, token_hash, label, expires_at)
  VALUES (v_link.user_id, v_link.invitation_id, p_device_hash, left(coalesce(p_label, 'Appareil'), 250),
    least(p_device_expires_at, now() + interval '30 days')) RETURNING id INTO v_id;
  UPDATE public.backoffice_access_links SET used_at = now() WHERE id = v_link.id;
  INSERT INTO public.backoffice_audit_logs(actor_id, action, target_type, target_id)
    VALUES (v_link.user_id, 'device.registered', 'device', v_id::text);
  RETURN jsonb_build_object('device_id', v_id, 'user_id', v_link.user_id, 'invitation_id', v_link.invitation_id);
END;
$$;

CREATE FUNCTION public.begin_backoffice_activation(
  p_device_id uuid, p_invitation_id uuid, p_password_hash text, p_totp_secret_encrypted text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_invitation public.backoffice_invitations%ROWTYPE;
  v_device public.backoffice_devices%ROWTYPE;
  v_user public.backoffice_users%ROWTYPE;
BEGIN
  SELECT * INTO v_invitation FROM public.backoffice_invitations WHERE id = p_invitation_id FOR UPDATE;
  IF NOT FOUND OR v_invitation.used_at IS NOT NULL OR v_invitation.expires_at <= now() THEN RETURN NULL; END IF;
  SELECT * INTO v_device FROM public.backoffice_devices WHERE id = p_device_id AND invitation_id = v_invitation.id
    AND revoked_at IS NULL AND expires_at > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_device.user_id IS NULL THEN
    INSERT INTO public.backoffice_users(email, password_hash, role, totp_secret_encrypted)
      VALUES (v_invitation.email, p_password_hash, v_invitation.role, p_totp_secret_encrypted)
      ON CONFLICT (email) DO NOTHING RETURNING * INTO v_user;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE public.backoffice_devices SET user_id = v_user.id WHERE id = p_device_id;
  ELSE
    SELECT * INTO v_user FROM public.backoffice_users WHERE id = v_device.user_id AND email = v_invitation.email
      AND NOT totp_enabled AND disabled_at IS NULL;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  RETURN jsonb_build_object('id', v_user.id, 'invitation_id', v_invitation.id, 'totp_secret_encrypted', v_user.totp_secret_encrypted);
END;
$$;

CREATE FUNCTION public.consume_backoffice_recovery_code(p_user_id uuid, p_code_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.backoffice_recovery_codes SET used_at = now()
    WHERE user_id = p_user_id AND code_hash = p_code_hash AND used_at IS NULL
    AND EXISTS (SELECT 1 FROM public.backoffice_users WHERE id = p_user_id AND disabled_at IS NULL AND totp_enabled);
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.complete_backoffice_activation(
  p_user_id uuid, p_invitation_id uuid, p_recovery_hashes text[], p_device_id uuid, p_totp_step bigint
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_invitation public.backoffice_invitations%ROWTYPE;
  v_user public.backoffice_users%ROWTYPE;
  v_device public.backoffice_devices%ROWTYPE;
BEGIN
  IF cardinality(p_recovery_hashes) IS DISTINCT FROM 8 OR p_totp_step IS NULL OR p_totp_step < 0
  THEN RAISE EXCEPTION 'Invalid activation data'; END IF;
  SELECT * INTO v_invitation FROM public.backoffice_invitations WHERE id = p_invitation_id FOR UPDATE;
  IF NOT FOUND OR v_invitation.used_at IS NOT NULL OR v_invitation.expires_at <= now() THEN RETURN NULL; END IF;
  SELECT * INTO v_user FROM public.backoffice_users WHERE id = p_user_id AND email = v_invitation.email
    AND role = v_invitation.role AND NOT totp_enabled AND disabled_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_device FROM public.backoffice_devices WHERE id = p_device_id AND user_id = p_user_id
    AND invitation_id = p_invitation_id AND revoked_at IS NULL AND expires_at > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO public.backoffice_recovery_codes(user_id, code_hash)
    SELECT p_user_id, code_hash FROM unnest(p_recovery_hashes) AS code_hash;
  UPDATE public.backoffice_users SET totp_enabled = true, last_totp_step = p_totp_step WHERE id = p_user_id;
  UPDATE public.backoffice_invitations SET used_at = now() WHERE id = p_invitation_id;
  UPDATE public.backoffice_devices SET last_used_at = now() WHERE id = p_device_id;
  INSERT INTO public.backoffice_audit_logs(actor_id, action, target_type, target_id)
    VALUES (p_user_id, 'admin.activated', 'device', p_device_id::text);
  RETURN jsonb_build_object('id', v_user.id, 'email', v_user.email, 'role', v_user.role,
    'session_version', v_user.session_version, 'session_epoch', v_device.session_epoch);
END;
$$;

CREATE FUNCTION public.complete_backoffice_login(
  p_challenge_id uuid, p_device_id uuid, p_totp_step bigint, p_recovery_hash text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_challenge public.backoffice_challenges%ROWTYPE;
  v_user public.backoffice_users%ROWTYPE;
  v_device public.backoffice_devices%ROWTYPE;
BEGIN
  SELECT * INTO v_challenge FROM public.backoffice_challenges
    WHERE device_id = p_device_id AND id = p_challenge_id FOR UPDATE;
  IF NOT FOUND OR v_challenge.used_at IS NOT NULL OR v_challenge.expires_at <= now()
  THEN RETURN NULL; END IF;
  SELECT * INTO v_user FROM public.backoffice_users WHERE id = v_challenge.user_id AND totp_enabled
    AND disabled_at IS NULL AND session_version = v_challenge.session_version FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_device FROM public.backoffice_devices WHERE id = p_device_id AND user_id = v_user.id
    AND session_epoch = v_challenge.session_epoch AND revoked_at IS NULL AND expires_at > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF num_nonnulls(p_totp_step, p_recovery_hash) <> 1 THEN RETURN NULL; END IF;
  IF p_totp_step IS NOT NULL THEN
    IF p_totp_step <= v_user.last_totp_step THEN RETURN NULL; END IF;
  ELSIF NOT public.consume_backoffice_recovery_code(v_user.id, p_recovery_hash) THEN
    RETURN NULL;
  END IF;

  IF p_totp_step IS NOT NULL THEN
    UPDATE public.backoffice_users SET last_totp_step = p_totp_step WHERE id = v_user.id;
  END IF;
  UPDATE public.backoffice_challenges SET used_at = now() WHERE device_id = p_device_id;
  UPDATE public.backoffice_devices SET last_used_at = now() WHERE id = p_device_id;
  INSERT INTO public.backoffice_audit_logs(actor_id, action, target_type, target_id)
    VALUES (v_user.id, CASE WHEN p_recovery_hash IS NULL THEN 'login.succeeded' ELSE 'login.recovered' END,
      'device', p_device_id::text);
  RETURN jsonb_build_object('id', v_user.id, 'email', v_user.email, 'role', v_user.role,
    'session_version', v_user.session_version, 'session_epoch', v_device.session_epoch);
END;
$$;

DO $$
DECLARE v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['users','invitations','access_links','devices','recovery_codes','challenges','audit_logs']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', 'backoffice_' || v_name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role', 'backoffice_' || v_name);
  END LOOP;
END;
$$;

GRANT SELECT, INSERT, UPDATE(totp_enabled, last_totp_step, role, session_version, disabled_at)
  ON public.backoffice_users TO service_role;
GRANT SELECT, INSERT, UPDATE(used_at) ON public.backoffice_invitations, public.backoffice_access_links TO service_role;
GRANT SELECT, INSERT, UPDATE(user_id, last_used_at, revoked_at, session_epoch) ON public.backoffice_devices TO service_role;
GRANT SELECT, INSERT, UPDATE(used_at) ON public.backoffice_recovery_codes TO service_role;
GRANT SELECT, INSERT, UPDATE(id, device_id, user_id, session_version, session_epoch, expires_at, used_at)
  ON public.backoffice_challenges TO service_role;
GRANT INSERT ON public.backoffice_audit_logs TO service_role;

REVOKE ALL ON FUNCTION public.bootstrap_backoffice(text,text,text),
  public.consume_backoffice_access_link(text,text,text,timestamptz,text),
  public.begin_backoffice_activation(uuid,uuid,text,text),
  public.complete_backoffice_activation(uuid,uuid,text[],uuid,bigint),
  public.consume_backoffice_recovery_code(uuid,text),
  public.complete_backoffice_login(uuid,uuid,bigint,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bootstrap_backoffice(text,text,text),
  public.consume_backoffice_access_link(text,text,text,timestamptz,text),
  public.begin_backoffice_activation(uuid,uuid,text,text),
  public.complete_backoffice_activation(uuid,uuid,text[],uuid,bigint),
  public.consume_backoffice_recovery_code(uuid,text),
  public.complete_backoffice_login(uuid,uuid,bigint,text) TO service_role;

COMMIT;
