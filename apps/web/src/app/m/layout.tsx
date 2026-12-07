import type { ReactNode } from 'react';
import { MemberShell } from '@/components/member-shell';
import { PwaRegister } from '@/components/pwa-register';
import { requireWebSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export default async function MemberLayout({ children }: Readonly<{ children: ReactNode }>) {
  const { profile } = await requireWebSession(['member', 'treasurer', 'admin']);

  return (
    <>
      <PwaRegister />
      <MemberShell profile={profile}>{children}</MemberShell>
    </>
  );
}
