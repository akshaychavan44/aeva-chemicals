begin;
alter table aeva_content drop constraint if exists aeva_content_key_check;
alter table aeva_content add constraint aeva_content_key_check
  check (key in ('whatwedo', 'home_products', 'page_aesop', 'page_aekomala', 'careers', 'sustainability'));
commit;
