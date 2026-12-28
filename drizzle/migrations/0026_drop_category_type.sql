-- Categories no longer have a type. The baseline created category_type as
-- NOT NULL and no migration ever removed it, so category inserts fail on
-- databases that still have the column.
ALTER TABLE "categories" DROP COLUMN IF EXISTS "category_type";
