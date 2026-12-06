import { redirect } from 'next/navigation';
import { getCurrentUserSession, getRoleHomePath } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<never> {
  const session = await getCurrentUserSession();
  if (session.status === 'anon') {
    redirect('/login');
  }

  redirect(getRoleHomePath(session.profile.role));
}
