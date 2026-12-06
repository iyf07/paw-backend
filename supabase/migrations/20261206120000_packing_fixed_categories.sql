-- Packing categories are now a fixed short set (证件, 衣物, 洗漱, 医疗, 电子设备, 狗狗用品, 食物, 户外, 其他); map the existing free-text ones.
create or replace function pg_temp.pack_cat(c text) returns text language sql immutable as $$
  select case
    when c ~* '狗|宠|犬|dog|pet|puppy' then '狗狗用品'
    when c ~* '证|件|文件|票|doc|passport|paper|ticket' then '证件'
    when c ~* '药|医|健康|急救|health|medic|first.?aid|pharm' then '医疗'
    when c ~* '电|数码|充|设备|electr|tech|gadget|charg|device|camera' then '电子设备'
    when c ~* '洗|护肤|护理|个护|卫生|化妆|toilet|hygiene|bath|skin|care|beauty' then '洗漱'
    when c ~* '衣|服|鞋|袜|帽|穿|cloth|wear|shoe|apparel|outfit' then '衣物'
    when c ~* '食|吃|饮|餐|零食|水果|food|snack|drink|meal|water' then '食物'
    when c ~* '户外|露营|运动|徒步|装备|outdoor|camp|hike|sport|gear' then '户外'
    else '其他' end $$;

delete from public.family_packing a using public.family_packing b
  where a.id > b.id and a.family_id = b.family_id and a.label = b.label and pg_temp.pack_cat(a.category) = pg_temp.pack_cat(b.category);
update public.family_packing set category = pg_temp.pack_cat(category) where category <> pg_temp.pack_cat(category);

delete from public.trip_packing a using public.trip_packing b
  where a.id > b.id and a.trip_id = b.trip_id and a.family_id = b.family_id and a.label = b.label and pg_temp.pack_cat(a.category) = pg_temp.pack_cat(b.category);
update public.trip_packing set category = pg_temp.pack_cat(category) where category <> pg_temp.pack_cat(category);
