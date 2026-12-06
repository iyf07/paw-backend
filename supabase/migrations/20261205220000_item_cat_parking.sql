-- a parking category for plan items (additive: the check only gains a value)
alter table public.items drop constraint items_cat_check;
alter table public.items add constraint items_cat_check
  check (cat in ('outdoors', 'food', 'coffee', 'sights', 'shopping', 'drinks', 'fun', 'stay', 'transit', 'parking'));
