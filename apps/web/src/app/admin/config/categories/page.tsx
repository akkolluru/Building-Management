import type { CategoryRow } from '@repo/shared';
import type { Metadata } from 'next';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';
import { CategoriesConfigClient } from './categories-config-client';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Categories | Admin Console',
};

export default async function AdminCategoriesConfigPage() {
  await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();
  const { data: categories, error } = await supabase
    .from('categories')
    .select('*')
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true })
    .returns<CategoryRow[]>();

  if (error) {
    throw new Error(`Failed loading categories: ${error.message}`);
  }

  return <CategoriesConfigClient initialCategories={categories ?? []} />;
}
