INSERT INTO public.users(id,username) VALUES
  ('00000000-0000-0000-0000-000000000051','Targeted'),
  ('00000000-0000-0000-0000-000000000052','Untargeted'),
  ('00000000-0000-0000-0000-000000000053','Password already changed');

INSERT INTO public.auth_local_users(id,email,password_hash,email_verified) VALUES
  ('00000000-0000-0000-0000-000000000051','targeted@example.invalid','!yams-password-reset-required',true),
  ('00000000-0000-0000-0000-000000000052','untargeted@example.invalid','fixture-original',true),
  ('00000000-0000-0000-0000-000000000053','changed@example.invalid','fixture-new',true);

INSERT INTO public.password_reset_tokens(token,user_id,expires_at,used) VALUES
  ('00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000051',now()+interval '1 hour',false),
  ('00000000-0000-0000-0000-000000000102','00000000-0000-0000-0000-000000000052',now()+interval '1 hour',false),
  ('00000000-0000-0000-0000-000000000103','00000000-0000-0000-0000-000000000053',now()+interval '1 hour',false),
  ('00000000-0000-0000-0000-000000000104','00000000-0000-0000-0000-000000000053',now()+interval '1 hour',false),
  ('00000000-0000-0000-0000-000000000105','00000000-0000-0000-0000-000000000053',now()-interval '1 hour',false),
  ('00000000-0000-0000-0000-000000000106','00000000-0000-0000-0000-000000000053',now()+interval '1 hour',true),
  ('00000000-0000-0000-0000-000000000107','00000000-0000-0000-0000-000000000053',NULL,false);
