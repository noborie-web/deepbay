-- 仕入先チェック(15分ごと)の1回あたりの実行時間を伸ばすため、pg_net の待ち時間を
-- 60秒から200秒にする。
--
-- 実測(2026-12-02): 1回40件・予算40秒で、実際に確認できるのは平均29件。
-- メルカリ・ヤフオク4,378件の一巡に約33〜37時間かかり、仕入先が買えなくなって
-- から取り下げるまでに最大その時間がかかっていた。VercelをProにして関数の上限が
-- 300秒になったので、1回100件・予算150秒に広げる(コード側は同じPR)。
--
-- 待ち時間が予算より短いと、Vercel側が動いているのに呼び出し側が切ってしまう。
-- 予算150秒+後始末に収まる200秒にする。
CREATE OR REPLACE FUNCTION public.kakehashi_call_supplier_quick_check()
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  secret text;
  request_id bigint;
BEGIN
  SELECT decrypted_secret INTO secret FROM vault.decrypted_secrets WHERE name = 'kakehashi_cron_secret' LIMIT 1;
  IF secret IS NULL THEN
    RAISE WARNING 'kakehashi_cron_secret is not set in vault';
    RETURN NULL;
  END IF;
  SELECT net.http_get(
    url := 'https://deepbay.vercel.app/api/cron/supplier-quick-check',
    headers := jsonb_build_object('Authorization', 'Bearer ' || secret),
    timeout_milliseconds := 200000
  ) INTO request_id;
  RETURN request_id;
END;
$function$;
