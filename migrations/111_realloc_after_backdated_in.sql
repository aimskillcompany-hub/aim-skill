-- 111: прихід «заднім числом» перерозподіляє пізніші відвантаження по порядку (FIFO).
--
-- Проблема: тригер trg_stock_alloc для IN-руху викликав allocate_out(new.id), а та для IN одразу виходить.
-- Тож відвантаження, що чекали на товар (cost_missing_qty > 0), не перераховувались, а коли їх згодом
-- перераховували поодинці — партію «забирав» той, кого перерахували першим, а не найраніший за датою.
-- Приклад (грудень 2026): прихідна МТІ 40864498 від 18.12 (2 шт.) пішла у ВН-0107 від 23.12,
-- а ВН-0101 від 19.12 лишилась без собівартості.
--
-- Тепер: новий / змінений прихід товару → усі відкриті (не в закритому періоді) відвантаження цього товару
-- з дати партії (або з найранішого «без собівартості») перерозподіляються в хронологічному порядку
-- (дата видаткової, порядок у дні, час створення). Ручні прив'язки (shipment_links) і закриті партії
-- allocate_out враховує як і раніше. Собівартість закритих періодів не змінюється.

create or replace function realloc_product_after(p_product uuid, p_company uuid, p_from date)
returns integer language plpgsql security invoker set search_path = public as $$
declare v_ids uuid[]; v_from date; r record; n integer := 0;
begin
  if p_product is null or p_company is null then return 0; end if;
  -- з дати партії, або раніше — якщо є відвантаження без собівартості (їх може покрити партія того ж замовлення)
  select least(coalesce(p_from, 'infinity'::date), coalesce(min(m.date), 'infinity'::date)) into v_from
    from stock_movements m
   where m.product_id = p_product and m.company_id = p_company and m.type = 'out' and coalesce(m.cost_missing_qty, 0) > 0;
  if v_from is null or v_from = 'infinity'::date then return 0; end if;

  select array_agg(x.id order by x.odate, x.day_order nulls first, x.created_at, x.id) into v_ids
    from (select m.id, m.created_at, d.day_order,
                 coalesce(case when m.document_id is not null then doc_print_date(m.document_id) end, m.date) odate
            from stock_movements m left join documents d on d.id = m.document_id
           where m.product_id = p_product and m.company_id = p_company and m.type = 'out'
             and not period_is_closed(m.company_id, m.date)) x
   where x.odate >= v_from;
  if v_ids is null then return 0; end if;

  perform keep_cost_as_estimate(v_ids);
  delete from stock_allocations where out_movement_id = any(v_ids);
  for r in select unnest(v_ids) as id loop
    perform allocate_out(r.id, true);
    n := n + 1;
  end loop;
  return n;
end $$;
grant execute on function realloc_product_after(uuid, uuid, date) to authenticated;

create or replace function trg_stock_alloc() returns trigger
language plpgsql security invoker set search_path = public as $$
declare v_bdate date;
begin
  if coalesce(current_setting('aim.skip_alloc', true), '') = 'on' then return null; end if;
  if new.type = 'out' then
    perform allocate_out(new.id, true);
  else
    -- прихід: дата партії = дата оприбуткування документа, інакше дата руху; при зміні — найраніша з двох
    select coalesce(d.warehouse_date, new.date) into v_bdate from (select 1) z left join documents d on d.id = new.document_id;
    if tg_op = 'UPDATE' then v_bdate := least(v_bdate, old.date); end if;
    perform realloc_product_after(new.product_id, new.company_id, v_bdate);
    if tg_op = 'UPDATE' and old.product_id is distinct from new.product_id then
      perform realloc_product_after(old.product_id, old.company_id, old.date);
    end if;
  end if;
  return null;
end $$;
-- тригери trg_stock_alloc_ins / trg_stock_alloc_upd лишаються (071), змінюється лише функція
